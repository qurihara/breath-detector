# breath-detector

> ⚠️ **開発中 / Work in progress** — 現在は検出精度が十分でなく、鋭意改善中です。
> 結果は実験的なものとして扱ってください。

呼吸状態をマイク入力から測定する、依存ゼロの JavaScript ライブラリです。
ブラウザの Web Audio API でマイク音声の振幅エンベロープを解析し、**呼吸イベント**・
**呼吸フェーズ（吸気 / 呼気 / 静止）**・**呼吸数（回/分, BPM）** を推定します。

🔗 **デモ: https://qurihara.github.io/breath-detector/**

## 呼吸モニター（2026年11月の作り直し）

🔗 **呼吸モニター: https://qurihara.github.io/breath-detector/monitor/**

ヘッドセットのマイクを鼻の穴の直下に置き、呼吸の気流の雑音が途切れた時間を計測して、
設定した秒数（既定は10秒）を超えたら警報を鳴らすウェブアプリです。

- 判定の原理：周波数帯ごとの音量が、静かなときの音量（直近60秒の下位5%の値）より 6 dB 以上大きい状態を「呼吸音あり」とし、
  それが途切れてからの秒数を数えます。周波数帯は、呼吸で音量が最もよく上下する帯を自動で選びます。
- 「息止めと浅い呼吸の両方を知らせる」モード（既定では切ってあり、画面で選ぶ）では、浅い呼吸のときにも「呼吸が浅くなっています」という注意を出します。
  浅い呼吸の判定方法は2つから選べます。既定の「目標の呼吸と比べる」では、目標にしたい深さで20秒呼吸して登録しておき、
  呼吸音の強さ（1〜3 kHz）がそれより 12 dB 以上弱くなった時点を「浅い」と判定します。もう1つの方法では、直近20秒のうち「呼吸音あり」だった割合が60%を下回った時点を「浅い」と判定します。
  どちらの方法でも、過去3分のうち浅かった時間が基準の割合（既定は50%）を超えたときに注意を出し、深い呼吸を1回すると注意を消して数え直します。
- 警報と注意の音はどちらも鳥のさえずりで、その状態が続くあいだ少しずつ大きくなり、呼吸が戻ると少しずつ小さくなります。
- 音声の処理は AudioWorklet で行うので、タブを裏に回しても止まりません。
- 「検証用の録音」を使うと、約3分間の指示つきの録音（WAV）と正解の記録（JSON）を保存できます。

### 精度の評価

```bash
node eval/run_eval.mjs                       # 合成音の筋書きで旧方式と新方式を比べる
node eval/run_eval.mjs eval/data/xxx.wav     # 検証用の録音で比べる（同じ名前の .json が正解）
node eval/analyze_rec.mjs eval/data/xxx.wav  # 録音を区間ごと、周波数帯ごとに分析する
node eval/shallow_sweep.mjs eval/data/xxx.wav # 浅い呼吸の判定（割合の方法）の設定を比べる
node eval/target_sweep.mjs eval/data/*.wav     # 浅い呼吸の判定（目標と比べる方法）の設定を比べる
```

呼吸モニターのバージョンは monitor/version.js で管理します。バージョンを変えたら、ブラウザが古いファイルを使い続けないよう、
`node tools/stamp_version.mjs` を実行して、ファイルを読み込む箇所に「?v=バージョン」を書き込みます。

合成音は判定の論理を確かめるためのものです。実際の精度は、検証用の録音で確かめます。
録音は個人の呼吸音なので、eval/data/ に置き、リポジトリには入れません。
変更の履歴は CHANGELOG.md にあります。

以下は、2026年5月に作ったライブラリ（旧版）の説明です。

## 特徴

- 依存パッケージなし・ビルド不要の単一 ES モジュール
- マイクのみで動作（追加ハードウェア不要、全デバイス対応）
- リアルタイムのイベント（`breath` / `phase` / `data`）
- 呼吸数（BPM）と呼吸フェーズの推定

## 仕組み

1. `getUserMedia` でマイク音声を取得（呼吸音が消えないよう音声処理を無効化）。
2. `AnalyserNode` で時間領域データから RMS 振幅（呼吸エンベロープ）を毎フレーム算出。
3. 指数移動平均で平滑化し、呼吸の遅い波だけを抽出。
4. 適応しきい値（移動平均 ± 標準偏差）でピークを検出して 1 呼吸とみなす。
5. ピーク間隔の中央値から BPM を、エンベロープの傾きからフェーズを推定。

## 使い方

```html
<script type="module">
  import { BreathDetector } from './src/breath-detector.js';

  const detector = new BreathDetector();

  detector.on('breath', (e) => console.log('呼吸検出', e));      // {timestamp, amplitude, count}
  detector.on('phase',  (e) => console.log('フェーズ', e.phase)); // 'inhale'|'exhale'|'hold'|'idle'
  detector.on('data',   (e) => console.log(e.rate, e.phase));    // 毎フレーム

  document.querySelector('#start').onclick = () => detector.start(); // マイク許可が必要
</script>
```

## API

### `new BreathDetector(options)`

| オプション | 既定値 | 説明 |
| --- | --- | --- |
| `fftSize` | `2048` | AnalyserNode の FFT サイズ |
| `smoothing` | `0.92` | エンベロープ平滑化係数 (0–1, 大きいほど滑らか) |
| `sensitivity` | `1.0` | 検出感度 (大きいほど検出しやすい) |
| `minBreathInterval` | `1200` | 呼吸イベントの最小間隔 (ms) |
| `idleThreshold` | `0.004` | この振幅未満は静止 (idle) とみなす |
| `rateWindow` | `5` | BPM 算出に使う直近の呼吸間隔の数 |
| `deviceId` | `null` | 使用するマイクの deviceId（null で既定マイク） |

### メソッド / イベント

- `await start(existingStream?)` — マイクを取得し解析開始（許可ダイアログ）
- `stop()` — 停止しリソース解放
- `await listDevices()` — 利用可能なマイク一覧（`MediaDeviceInfo[]`）
- `await setDevice(deviceId)` — 使用マイクを切替（解析中なら自動で再起動）
- `getRate()` — 現在の推定呼吸数（BPM）
- `getState()` — `{ phase, rate, amplitude, breathCount, running }`
- `on(event, handler)` / `off(event, handler)`
- イベント: `start` / `stop` / `breath` / `phase` / `data`

> マイクを複数持つ環境では `listDevices()` で列挙し、`new BreathDetector({ deviceId })`
> または `setDevice(deviceId)` で選択できます。デバイス名(`label`)はマイク許可付与後に
> 取得できます。`listInputDevices()` も名前付きエクスポートとして利用可能です。

## ローカルで試す

マイク取得には HTTPS か `localhost` が必要です。

```bash
npm run demo   # python3 -m http.server 8080
# http://localhost:8080 を開く
```

## ライセンス

MIT
