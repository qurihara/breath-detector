// 呼吸の継続を判定する中核。音声には触れず、帯域ごとの音量 (dB) の列だけを受け取る。
// ブラウザと Node の評価用の道具の両方から読み込む。
//
// 判定の原理:
//   マイクを鼻の穴の直下に置くと、呼吸している間は気流の雑音が繰り返し出る。
//   静かなときの音量（ノイズフロア）を直近の音量の下位の百分位数で推定し、
//   それより marginDb 以上大きい状態を「呼吸音あり」とする。
//   「呼吸音あり」が途切れてからの時間が apneaSec を超えたら警報を出す。
//   shallowMode では、浅い呼吸も「呼吸が浅い」として知らせる。判定の方法は2つある。
//     shallowMethod = 'ratio'  : 直近 ratioWindowSec 秒のうち「呼吸音あり」だった割合が shallowRatio を下回ったとき
//     shallowMethod = 'target' : 呼吸音の強さ（直近 strengthWindowSec 秒の音量の上位10%の値が、静かなときの音量より
//                               何 dB 大きいか）が、登録した目標の強さより targetDropDb 以上小さくなったとき。
//                               目標を登録していないときは、強さが fixedStrengthDb を下回ったとき。

import { BANDS } from './features.js?v=0.5.1';

export const DEFAULT_OPTIONS = {
  apneaSec: 10,        // 呼吸音が途切れてから警報を出すまでの秒数
  warnSec: 6,          // 呼吸音が途切れてから注意を出すまでの秒数
  marginDb: 6,         // ノイズフロアより何 dB 大きければ「呼吸音あり」とするか
  releaseRatio: 0.5,   // 「呼吸音あり」を解除する閾値（marginDb に掛ける割合）
  minActiveSec: 0.15,  // この秒数以上続いた音だけを呼吸音として数える
  smoothSec: 0.08,     // 音量の平滑化の時定数
  floorWindowSec: 60,  // ノイズフロアを推定する窓の長さ
  floorPercentile: 0.05, // ノイズフロアに使う百分位数
  warmupSec: 8,        // 開始から判定を始めるまでの秒数
  band: 'auto',        // 'auto' または BANDS の id
  autoWindowSec: 30,   // 帯域を自動で選ぶときに見る窓の長さ
  autoHysteresisDb: 3, // 帯域を切り替えるのに必要な差
  shallowMode: false,  // true にすると、浅い呼吸も「呼吸不足」として知らせる
  ratioWindowSec: 30,  // 「呼吸音あり」の割合を求める窓の長さ
  shallowRatio: 0.6,   // 割合がこれを下回ったら「呼吸が浅い」とする（2026-11-27 に栗原さんが試して 60% に決めた）
  shallowMethod: 'target', // 'ratio' または 'target'
  // 呼吸音の強さの設定は、2026-11-27 の2回の録音で比べて決めた（eval/target_sweep.mjs）。
  strengthBand: 'b3',  // 呼吸音の強さを求める周波数帯（1〜3 kHz）。'judge' は判定に使っている周波数帯
  strengthWindowSec: 10, // 呼吸音の強さを求める窓の長さ
  strengthPercentile: 0.9, // 呼吸音の強さに使う百分位数
  targetStrength: null, // 登録した目標の強さ（周波数帯ごとの dB の配列）。null は未登録
  targetDropDb: 12,    // 目標の強さよりこれだけ小さくなったら「呼吸が浅い」とする（v0.4.5 で 10 から緩めた）
  fixedStrengthDb: 8,  // 目標を登録していないときの、強さの閾値（v0.4.5 で 9 から緩めた）
  strongBreathSec: 0.5, // 1〜3 kHz の音量が閾値をこの秒数以上続けて超えたら「強い呼吸」とし、注意をすぐ消す
  sustainWindowSec: 180, // 浅い呼吸の割合を数える時間（v0.5.0 から）
  sustainRatio: 0.5    // 過去 sustainWindowSec 秒のうち浅い呼吸の時間がこの割合を超えたら注意を出す
};

const HIST_STEP = 0.1; // 履歴を保存する間隔（秒）
const DIGITAL_SILENCE_DB = -100; // これより小さい音量は、マイクの入力が完全な無音のときにしか出ない

function percentile(sorted, p) {
  if (sorted.length === 0) return 0;
  const i = Math.min(sorted.length - 1, Math.max(0, Math.round(p * (sorted.length - 1))));
  return sorted[i];
}

export class BreathMonitor {
  constructor(options = {}) {
    this.options = { ...DEFAULT_OPTIONS, ...options };
    this.reset();
  }

  reset() {
    const nb = BANDS.length;
    this.t = 0;
    this.smoothed = new Float64Array(nb).fill(NaN);
    this.hist = BANDS.map(() => []);     // 帯域ごとの音量の履歴（HIST_STEP 秒ごと）
    this.nextHistT = 0;
    this.floor = new Float64Array(nb).fill(NaN);
    this.depth = new Float64Array(nb).fill(0);
    this.strength = new Float64Array(nb).fill(NaN); // 周波数帯ごとの呼吸音の強さ (dB)
    this.shallowOn = false;    // 目標と比べる方法での「呼吸が浅い」の状態
    this.strongRun = 0;        // 強さの周波数帯の音量が閾値を続けて超えている秒数
    this.lastStrongT = null;   // 最後に「強い呼吸」があった時刻
    this.instShallow = false;  // その時点の呼吸が浅いか
    this._resetShallowLog();
    this.nextStatT = 0;
    this.bandIndex = BANDS.findIndex((b) => b.id === 'all');
    this.active = false;       // 閾値を超えている（平滑化後の音量で判定）
    this.activeSince = null;   // 閾値を超え始めた時刻
    this.breathing = false;    // minActiveSec 以上続いた「呼吸音あり」
    this.lastBreathT = null;   // 最後に「呼吸音あり」だった時刻
    this.burstCount = 0;       // 「呼吸音あり」の区間の数
    this.activeLog = [];       // 直近 ratioWindowSec 秒の「呼吸音あり」の割合を出すための記録
    this._activeSum = 0;
    this._logDur = 0;
    this.status = 'warmup';
  }

  get band() { return BANDS[this.bandIndex]; }

  /**
   * 1 フレーム分の帯域ごとの音量 (dB) を与えて状態を進める。
   * @param {ArrayLike<number>} bandDb BANDS と同じ並びの音量
   * @param {number} dt このフレームの長さ（秒）
   * @param {boolean} suppress true のフレームは判定に使わない（呼吸音が途切れた時間にも数えない）。
   *   v0.3.0 では通知の音を鳴らしている間に使っていたが、ヘッドセットで使うので v0.4.0 からアプリは使っていない。
   */
  push(bandDb, dt, suppress = false) {
    const o = this.options;
    this.t += dt;
    // マイクが動き出す前などの完全な無音（数値がすべて 0）は、静かなときの音量の推定を狂わせるので使わない。
    let maxDb = -Infinity;
    for (let j = 0; j < bandDb.length; j++) maxDb = Math.max(maxDb, bandDb[j]);
    const digitalSilence = maxDb < DIGITAL_SILENCE_DB;
    if (suppress || digitalSilence) {
      // 通知の音を鳴らしている時間は、呼吸音が途切れた時間にも数えない（音が鳴るたびに警報が早まらないように）。
      // 完全な無音はマイクが働いていない状態なので、途切れた時間に数え、警報を出す。
      if (suppress && !digitalSilence && this.lastBreathT !== null) this.lastBreathT += dt;
      this.active = false;
      this.activeSince = null;
      this.breathing = false;
      this._updateStatus();
      return this.getState();
    }
    const a = Math.exp(-dt / o.smoothSec);
    for (let j = 0; j < bandDb.length; j++) {
      const v = bandDb[j];
      this.smoothed[j] = Number.isNaN(this.smoothed[j]) ? v : a * this.smoothed[j] + (1 - a) * v;
    }

    if (this.t >= this.nextHistT) {
      this.nextHistT += HIST_STEP;
      const maxLen = Math.round(Math.max(o.floorWindowSec, o.autoWindowSec) / HIST_STEP);
      for (let j = 0; j < bandDb.length; j++) {
        const h = this.hist[j];
        h.push(this.smoothed[j]);
        if (h.length > maxLen) h.shift();
      }
    }

    if (this.t >= this.nextStatT) {
      this.nextStatT += 0.5;
      this._updateStats();
    }

    const j = this.bandIndex;
    const level = this.smoothed[j];
    const floor = this.floor[j];
    const onTh = floor + o.marginDb;
    const offTh = floor + o.marginDb * o.releaseRatio;

    if (!Number.isNaN(floor)) {
      if (!this.active && level > onTh) {
        this.active = true;
        this.activeSince = this.t;
      } else if (this.active && level < offTh) {
        this.active = false;
        this.activeSince = null;
        this.breathing = false;
      }
    }
    if (this.active && this.t - this.activeSince >= o.minActiveSec) {
      if (!this.breathing) this.burstCount++;
      this.breathing = true;
    }
    if (this.breathing) this.lastBreathT = this.t;

    this._updateShallow(dt);

    const on = this.breathing ? dt : 0;
    this.activeLog.push([dt, on]);
    this._activeSum += on;
    this._logDur += dt;
    while (this._logDur > o.ratioWindowSec && this.activeLog.length > 1) {
      const [d, x] = this.activeLog.shift();
      this._activeSum -= x;
      this._logDur -= d;
    }

    this._updateStatus();
    return this.getState();
  }

  _updateStatus() {
    const o = this.options;
    const silence = this.silenceSec;
    if (this.t < o.warmupSec || Number.isNaN(this.floor[this.bandIndex])) this.status = 'warmup';
    else if (silence >= o.apneaSec) this.status = 'alarm';
    else if (silence >= o.warnSec) this.status = 'warn';
    else if (this.isShallow) this.status = 'shallow';
    else this.status = 'ok';
  }

  // 呼吸音が途切れてからの秒数。開始直後は開始からの秒数を使う。
  get silenceSec() {
    return this.lastBreathT === null ? this.t : this.t - this.lastBreathT;
  }

  get activeRatio() {
    return this._logDur ? this._activeSum / this._logDur : 0;
  }

  get strengthBandIndex() {
    const id = this.options.strengthBand;
    if (!id || id === 'judge') return this.bandIndex;
    const k = BANDS.findIndex((b) => b.id === id);
    return k >= 0 ? k : this.bandIndex;
  }

  // いま使っている周波数帯での呼吸音の強さと、浅い呼吸とする閾値
  get strengthInfo() {
    const o = this.options;
    const k = this.strengthBandIndex;
    const target = o.targetStrength ? o.targetStrength[k] : null;
    const threshold = Number.isFinite(target) ? target - o.targetDropDb : o.fixedStrengthDb;
    return { value: this.strength[k], target: Number.isFinite(target) ? target : null, threshold, band: BANDS[k] };
  }

  _resetShallowLog() {
    this.shallowLog = [];  // [フレームの長さ, そのうち浅かった長さ] の列
    this._shSum = 0;
    this._shDur = 0;
  }

  // 過去 sustainWindowSec 秒のうち、呼吸が浅かった時間の割合
  get shallowShare() {
    return this._shSum / this.options.sustainWindowSec;
  }

  // 「呼吸が浅い」の注意の状態を更新する（v0.5.0 から）。
  //   その時点の呼吸が浅いか：目標と比べる方法では、直近 strengthWindowSec 秒の強さが閾値を下回るか。
  //                           割合の方法では、直近 ratioWindowSec 秒の「呼吸音あり」の割合が shallowRatio を下回るか。
  //   注意を出すとき：過去 sustainWindowSec 秒のうち浅かった時間が、sustainWindowSec × sustainRatio を超えた
  //   注意を消すとき：目標と比べる方法では、強い呼吸を1回した（強さの周波数帯の音量が閾値を strongBreathSec 秒以上続けて超えた）。
  //                   割合の方法では、その時点の呼吸が浅くなくなった。
  //                   注意を消したら、浅かった時間を数え直す（過去の分が残っていると、すぐ注意が出直すため）。
  _updateShallow(dt) {
    const o = this.options;
    const s = this.strengthInfo;
    const k = this.strengthBandIndex;
    const inst = this.smoothed[k] - this.floor[k];
    let strongNow = false;
    if (Number.isFinite(inst) && inst >= s.threshold) {
      this.strongRun += dt;
      if (this.strongRun >= o.strongBreathSec) { this.lastStrongT = this.t; strongNow = true; }
    } else {
      this.strongRun = 0;
    }
    // 判定に使う窓が埋まるまで（開始から ratioWindowSec 秒）は、浅いとはしない
    const warm = this._logDur >= o.ratioWindowSec * 0.95;
    let shallowNow = false;
    if (warm) {
      shallowNow = o.shallowMethod === 'target'
        ? Number.isFinite(s.value) && s.value < s.threshold
        : this.activeRatio < o.shallowRatio;
    }
    this.instShallow = shallowNow;

    this.shallowLog.push([dt, shallowNow ? dt : 0]);
    this._shSum += shallowNow ? dt : 0;
    this._shDur += dt;
    while (this._shDur > o.sustainWindowSec && this.shallowLog.length > 1) {
      const [d, x] = this.shallowLog.shift();
      this._shDur -= d;
      this._shSum -= x;
    }

    if (!this.shallowOn) {
      if (this._shSum >= o.sustainWindowSec * o.sustainRatio) this.shallowOn = true;
    } else {
      const release = o.shallowMethod === 'target' ? strongNow : !shallowNow;
      if (release) { this.shallowOn = false; this._resetShallowLog(); }
    }
  }

  get isShallow() {
    return this.options.shallowMode && this.shallowOn;
  }

  /**
   * 直近 sec 秒の音量から、周波数帯ごとの呼吸音の強さを求めて、目標として登録する。
   * 返り値は周波数帯ごとの強さの配列（options.targetStrength にも入れる）。保存はアプリが行う。
   */
  captureTarget(sec = 20) {
    const n = Math.round(sec / HIST_STEP);
    const out = this.hist.map((h, j) => {
      if (h.length < n * 0.8 || Number.isNaN(this.floor[j])) return null;
      const x = h.slice(-n).sort((a, b) => a - b);
      return Number((percentile(x, this.options.strengthPercentile) - this.floor[j]).toFixed(1));
    });
    this.options.targetStrength = out;
    return out;
  }

  _updateStats() {
    const o = this.options;
    const nFloor = Math.round(o.floorWindowSec / HIST_STEP);
    const nAuto = Math.round(o.autoWindowSec / HIST_STEP);
    for (let j = 0; j < this.hist.length; j++) {
      const h = this.hist[j];
      if (h.length < 10) continue;
      const fl = h.slice(-nFloor).sort((x, y) => x - y);
      this.floor[j] = percentile(fl, o.floorPercentile);
      const au = h.slice(-nAuto).sort((x, y) => x - y);
      this.depth[j] = percentile(au, 0.9) - percentile(au, 0.1);
      const st = h.slice(-Math.round(o.strengthWindowSec / HIST_STEP)).sort((x, y) => x - y);
      this.strength[j] = percentile(st, o.strengthPercentile) - this.floor[j];
    }
    if (o.band === 'auto') {
      let best = this.bandIndex;
      for (let j = 0; j < this.depth.length; j++) {
        if (this.depth[j] > this.depth[best]) best = j;
      }
      if (best !== this.bandIndex && this.depth[best] - this.depth[this.bandIndex] >= o.autoHysteresisDb) {
        this.bandIndex = best;
      }
    } else {
      const k = BANDS.findIndex((b) => b.id === o.band);
      if (k >= 0) this.bandIndex = k;
    }
  }

  getState() {
    const j = this.bandIndex;
    return {
      t: this.t,
      status: this.status,
      silenceSec: this.silenceSec,
      breathing: this.breathing,
      level: this.smoothed[j],
      floor: this.floor[j],
      threshold: this.floor[j] + this.options.marginDb,
      depth: this.depth[j],
      band: BANDS[j],
      burstCount: this.burstCount,
      activeRatio: this.activeRatio,
      strength: this.strengthInfo,
      instShallow: this.instShallow,
      shallowShare: this.shallowShare
    };
  }
}
