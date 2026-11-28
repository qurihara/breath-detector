// 警報と注意の音を Web Audio でその場で合成する。音声ファイルは使わない。
//
// v0.4.0 から、音を区切らずに鳴らし続け、全体の音量を通知の強さ（0〜1）に合わせてなめらかに上げ下げする。
// ヘッドセットで使うので、通知の音をマイクが拾うことはほとんどなく、音のあいだ判定を止める必要はない。
// アプリは AlertSound.update() を毎フレーム呼ぶ。

const rand = (a, b) => a + Math.random() * (b - a);

// 部屋の残響に似た響きを付けるための畳み込み（減衰する雑音を応答として使う）
function makeReverb(ctx) {
  const len = Math.round(ctx.sampleRate * 1.4);
  const buf = ctx.createBuffer(2, len, ctx.sampleRate);
  for (let c = 0; c < 2; c++) {
    const d = buf.getChannelData(c);
    for (let i = 0; i < len; i++) d[i] = (Math.random() * 2 - 1) * Math.pow(1 - i / len, 3);
  }
  const conv = ctx.createConvolver();
  conv.buffer = buf;
  const wet = ctx.createGain();
  wet.gain.value = 0.35;
  conv.connect(wet);
  wet.connect(ctx.destination);
  return conv;
}

// 小鳥の「チュン」という1声。周波数を素早く滑らせ、細かく震わせる。
function chirp(ctx, dest, t, f0, f1, dur, amp) {
  const osc = ctx.createOscillator();
  const vib = ctx.createOscillator();
  const vibGain = ctx.createGain();
  const env = ctx.createGain();
  osc.frequency.setValueAtTime(f0, t);
  osc.frequency.exponentialRampToValueAtTime(f1, t + dur);
  vib.frequency.value = rand(35, 70);
  vibGain.gain.value = rand(80, 250);
  vib.connect(vibGain); vibGain.connect(osc.frequency);
  env.gain.setValueAtTime(0, t);
  env.gain.linearRampToValueAtTime(amp, t + 0.006);
  env.gain.exponentialRampToValueAtTime(0.001, t + dur);
  osc.connect(env); env.connect(dest);
  osc.start(t); vib.start(t);
  osc.stop(t + dur + 0.02); vib.stop(t + dur + 0.02);
}

// 1羽の鳥の1フレーズを dest に予約し、フレーズの長さ（秒）を返す。
function birdPhrase(ctx, dest, base, t0) {
  let t = t0;
  const n = Math.floor(rand(3, 7));
  for (let i = 0; i < n; i++) {
    if (Math.random() < 0.25) {
      for (let k = 0; k < 5; k++) { chirp(ctx, dest, t, base * 1.1, base * 1.25, 0.03, 0.7); t += 0.045; }
    } else {
      const f0 = base * rand(0.9, 1.1);
      chirp(ctx, dest, t, f0, Math.random() < 0.6 ? f0 * rand(1.25, 1.5) : f0 * rand(0.65, 0.8), rand(0.05, 0.11), 1);
      t += rand(0.09, 0.18);
    }
  }
  return t - t0;
}

function tone(ctx, freq, dur, gain, delay = 0) {
  const t0 = ctx.currentTime + 0.01 + delay;
  const osc = ctx.createOscillator();
  const g = ctx.createGain();
  osc.frequency.value = freq;
  g.gain.setValueAtTime(0, t0);
  g.gain.linearRampToValueAtTime(gain, t0 + 0.01);
  g.gain.setValueAtTime(gain, t0 + dur - 0.02);
  g.gain.linearRampToValueAtTime(0, t0 + dur);
  osc.connect(g); g.connect(ctx.destination);
  osc.start(t0); osc.stop(t0 + dur + 0.02);
  return delay + dur + 0.02;
}

/** 指示が変わったことを知らせる短い音（検証用の録音） */
export function playCue(ctx, freq) { return tone(ctx, freq, 0.12, 0.15); }

export const SOUND_THEMES = {
  nature: { name: '鳥のさえずり（警報）とせせらぎ（注意）' },
  beep: { name: '電子音（v0.2 までの音）' }
};

export class AlertSound {
  constructor(ctx) {
    this.ctx = ctx;
    this.reverb = null;
    this.bus = {};          // 警報と注意のそれぞれの音量のつまみ
    this.birds = [];        // 2羽の鳥の高さと左右の位置
    this.nextBird = [0, 0];
    this.nextDrop = 0;
    this.stream = null;     // せせらぎの音源
    this.streamIdleSince = null;
    this.nextBeep = { alarm: 0, shallow: 0 };
  }

  _bus(kind) {
    if (this.bus[kind]) return this.bus[kind];
    const ctx = this.ctx;
    if (!this.reverb) this.reverb = makeReverb(ctx);
    const g = ctx.createGain();
    g.gain.value = 0;
    g.connect(ctx.destination);
    g.connect(this.reverb);
    this.bus[kind] = g;
    return g;
  }

  _startStream() {
    const ctx = this.ctx;
    const dur = 8;
    const len = Math.round(ctx.sampleRate * dur);
    const buf = ctx.createBuffer(1, len, ctx.sampleRate);
    const d = buf.getChannelData(0);
    let b = 0;
    for (let i = 0; i < len; i++) { b = 0.97 * b + 0.03 * (Math.random() * 2 - 1); d[i] = b * 6 + (Math.random() * 2 - 1) * 0.15; }
    // 繰り返しのつなぎ目で音が途切れないよう、終わりの 0.5 秒を始まりに重ねて混ぜる
    const fade = Math.round(ctx.sampleRate * 0.5);
    for (let i = 0; i < fade; i++) { const w = i / fade; d[i] = d[i] * w + d[len - fade + i] * (1 - w); }
    const src = ctx.createBufferSource();
    src.buffer = buf; src.loop = true; src.loopEnd = dur - 0.5;
    const bp = ctx.createBiquadFilter();
    bp.type = 'bandpass'; bp.frequency.value = 900; bp.Q.value = 0.6;
    const wobble = ctx.createOscillator();
    const wobbleGain = ctx.createGain();
    wobble.frequency.value = 0.7; wobbleGain.gain.value = 300;
    wobble.connect(wobbleGain); wobbleGain.connect(bp.frequency);
    const g = ctx.createGain(); g.gain.value = 1;
    src.connect(bp); bp.connect(g); g.connect(this._bus('shallow'));
    src.start(); wobble.start();
    this.stream = { src, wobble };
  }

  _stopStream() {
    if (!this.stream) return;
    try { this.stream.src.stop(); this.stream.wobble.stop(); } catch (_) { /* すでに止まっている */ }
    this.stream = null;
  }

  _drop(t) {
    const ctx = this.ctx;
    const osc = ctx.createOscillator();
    const g = ctx.createGain();
    const f = rand(700, 1600);
    osc.frequency.setValueAtTime(f, t);
    osc.frequency.exponentialRampToValueAtTime(f * rand(1.6, 2.2), t + 0.035);
    g.gain.setValueAtTime(0, t);
    g.gain.linearRampToValueAtTime(rand(0.25, 0.6), t + 0.004);
    g.gain.exponentialRampToValueAtTime(0.001, t + 0.06);
    osc.connect(g); g.connect(this._bus('shallow'));
    osc.start(t); osc.stop(t + 0.08);
  }

  /**
   * 毎フレーム呼ぶ。levels は { alarm, shallow }（それぞれ 0〜1）、volume は 0〜1。
   */
  update(levels, volume, theme = 'nature') {
    const ctx = this.ctx;
    const now = ctx.currentTime;
    const nature = theme !== 'beep';
    const la = nature ? levels.alarm : 0;
    const ls = nature ? levels.shallow : 0;

    // 音量のつまみを、通知の強さに合わせてなめらかに動かす（時定数 0.3 秒）
    this._bus('alarm').gain.setTargetAtTime(0.4 * volume * la, now, 0.3);
    this._bus('shallow').gain.setTargetAtTime(0.25 * volume * ls, now, 0.3);

    // 鳥のさえずり：2羽がそれぞれ、フレーズのあいだに少し間を置いて鳴き続ける
    if (la > 0.005) {
      if (this.birds.length === 0) this.birds = [{ base: rand(2800, 3400) }, { base: rand(3600, 4300) }];
      this.birds.forEach((bird, i) => {
        if (now < this.nextBird[i]) return;
        const len = birdPhrase(ctx, this._bus('alarm'), bird.base, now + 0.02);
        this.nextBird[i] = now + len + rand(0.4, 1.4);
      });
    }

    // せせらぎ：強さが 0 より大きいあいだは流し続け、0 のまま 3 秒たったら音源を止める
    if (ls > 0.005) {
      this.streamIdleSince = null;
      if (!this.stream) this._startStream();
      if (now >= this.nextDrop) { this._drop(now + 0.02); this.nextDrop = now + rand(0.12, 0.45); }
    } else if (this.stream) {
      if (this.streamIdleSince === null) this.streamIdleSince = now;
      else if (now - this.streamIdleSince > 3) this._stopStream();
    }

    // 電子音：区切った音を、通知の強さに比例した音量で鳴らす
    if (!nature) {
      if (levels.alarm > 0.03 && now >= this.nextBeep.alarm) {
        tone(ctx, 880, 0.25, 0.6 * volume * levels.alarm);
        this.nextBeep.alarm = now + 0.8;
      } else if (levels.alarm <= 0.03 && levels.shallow > 0.03 && now >= this.nextBeep.shallow) {
        tone(ctx, 523, 0.18, 0.33 * volume * levels.shallow);
        tone(ctx, 392, 0.25, 0.33 * volume * levels.shallow, 0.22);
        this.nextBeep.shallow = now + 8;
      }
    }
  }

  stopAll() {
    this._stopStream();
    for (const k of Object.keys(this.bus)) this.bus[k].gain.setTargetAtTime(0, this.ctx.currentTime, 0.1);
  }
}
