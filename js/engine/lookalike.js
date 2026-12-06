// lookalike.js — "내 목소리와 닮은 목소리 찾기" (owned by the clone/AI engineer).
// FREE, fully offline, phone-friendly alternative to cloning: measure the speaker's voice
// (median F0, F0 range, speech rate, spectral centroid/tilt, HNR, MFCC stats) and search Supertonic style mixes
// (F1–F5/M1–M5 weights) + speed + small pitch/brightness for the closest match. Optional refinement renders the
// best few candidates offline and re-measures them with the SAME extractor (+ MFCC distance) before ranking.
// Result is a normal offline voice record (engine:'supertonic'): similar, NOT an exact copy.
//
// Why not a real Supertonic style vector from audio? Supertonic 3's open weights ship only the 10 preset styles and
// no reference encoder; custom styles came from Supertone's hosted "Voice Builder", which is gone (repo archived,
// page 404 as of 2026-12). So this feature matches within the space the open model offers.
//
// API:
//   analyzeVoice(pcm, sampleRate)                → features
//   findLookalikes({ ref, meta }, { synthesize?, refine?, count?, signal, onProgress? })
//        → { features, candidates:[{ voice, spec, similarity (0-100), distance, predicted, measured?, gender }], refined, ms }
//   createLookalike(ctx, { name, ref, meta })   ctx = { saveVoice?, synthesize? } → CustomVoice (engine:'supertonic')
//        meta.consent === true required; meta.pick (index into candidates) or meta.candidate to save a specific one.
// ref = recorder Ref ({ pcm, sampleRate, blob, ... }) or a Blob/File (decoded via recorder.js).

import { resampleMono, decodeToAudioBuffer, processAudioBuffer } from './recorder.js';

export const STYLES = ['F1', 'F2', 'F3', 'F4', 'F5', 'M1', 'M2', 'M3', 'M4', 'M5'];
const SR = 16000; // analysis rate
const TEST_TEXT = '안녕하세요. 오늘은 제 목소리로 짧은 이야기를 들려 드릴게요. 천천히 들어 보세요.';

// Features of the 10 pure Supertonic styles (speed 1, pitch 0, default polish chain), measured in the browser with
// analyzeVoice() on engine renders of TEST_TEXT (dev/ai-test.html → "기본 목소리 특징 재기"). See report.
// Measured 2026-12-06 with analyzeVoice() on each pure style rendered by this app's own Supertonic path
// (speed 1, pitch 0, same sentence), so user recordings and voices are compared on one scale.
export let BASE_FEATURES = {
  F1: { f0: 214.4, range: 9, rate: 4.35, centroid: 878, tilt: 16.6, hnr: 14.9,
    mfccMean: [43.6,  3,  7.8,  -7.8,  -7.6,  -1.8,  -6.8,  -7,  -5.2,  -1.3,  -4,  -0.9],
    mfccStd: [24.5,  15.7,  14.5,  9.9,  10.2,  6.3,  7.2,  7.6,  6.2,  5.6,  5,  4.4] },
  F2: { f0: 254.3, range: 9.1, rate: 5.63, centroid: 1213, tilt: 10.6, hnr: 11.6,
    mfccMean: [39.6,  -13.2,  7.9,  -15.5,  -10.9,  -5.8,  -7.4,  -3.9,  -3.5,  -4.3,  -5.7,  -4.1],
    mfccStd: [20.3,  19.8,  15.2,  10.4,  8.2,  7.5,  7,  6.3,  5.5,  5.1,  4.8,  3.5] },
  F3: { f0: 178.3, range: 10, rate: 4.28, centroid: 671, tilt: 20.5, hnr: 15.5,
    mfccMean: [51,  8.4,  10.6,  -4.3,  -4.2,  0.5,  -5.9,  -3.7,  -4.4,  -2.1,  -2.8,  -2],
    mfccStd: [28.4,  14.6,  12.4,  8.1,  9.7,  7.2,  7,  7,  6.2,  6.6,  5.1,  4.1] },
  F4: { f0: 215.1, range: 7.2, rate: 4.56, centroid: 1124, tilt: 11.9, hnr: 12.1,
    mfccMean: [43.3,  -8.6,  11.5,  -12.1,  -8.8,  -7.7,  -7.5,  -0.8,  -5.3,  -2.1,  -4.8,  -5.2],
    mfccStd: [22,  18.9,  14.8,  9.8,  8.4,  7.4,  6.5,  5.6,  5.3,  6,  4.7,  3.7] },
  F5: { f0: 169.2, range: 7.8, rate: 4.83, centroid: 686, tilt: 22.3, hnr: 15.8,
    mfccMean: [43.4,  16,  11.7,  -4.9,  -1.7,  0.7,  -2.4,  -5.7,  -0.8,  -2.6,  -2.1,  -2.4],
    mfccStd: [29.2,  12.5,  14.4,  9,  9.6,  7.2,  7.7,  6.2,  5,  5.6,  4.9,  4.4] },
  M1: { f0: 148.3, range: 10, rate: 5.13, centroid: 1001, tilt: 10.8, hnr: 7.9,
    mfccMean: [43.1,  -0.3,  10.7,  -0.5,  -4.5,  -2.3,  -5.8,  -2.1,  1.6,  -1,  2,  -2.5],
    mfccStd: [29,  15.3,  14.3,  9.4,  8.6,  8.6,  5.8,  4.8,  5.2,  3.8,  3.6,  4] },
  M2: { f0: 94.2, range: 8.1, rate: 5.04, centroid: 892, tilt: 13.3, hnr: 8.1,
    mfccMean: [45.7,  1.7,  14.5,  1.5,  -2.6,  -1.8,  -6.1,  -0.1,  0.7,  0.8,  3.7,  -0.7],
    mfccStd: [28.7,  12.9,  13.2,  8.4,  7.4,  7.8,  5.4,  5.2,  5,  4.3,  3.7,  3.5] },
  M3: { f0: 101.1, range: 7.5, rate: 4.49, centroid: 926, tilt: 12.4, hnr: 8.3,
    mfccMean: [46.3,  0.2,  22.8,  1.7,  -2.1,  0.5,  -2.8,  0.6,  3.7,  -0.4,  0.8,  -1.8],
    mfccStd: [29.1,  17,  14.3,  10.5,  8.3,  7.8,  5.7,  6.1,  5.3,  3.4,  4.1,  3.4] },
  M4: { f0: 116.6, range: 9.2, rate: 4.72, centroid: 634, tilt: 19.7, hnr: 11.5,
    mfccMean: [54.4,  6.8,  16.2,  1.1,  -2.8,  0.3,  -1.8,  -0.5,  2.1,  0.1,  3.2,  -2.8],
    mfccStd: [30.2,  13.4,  12.4,  7.8,  7.5,  7.5,  5.1,  6.7,  4.4,  3.7,  4.5,  4] },
  M5: { f0: 92.7, range: 9.4, rate: 4.4, centroid: 658, tilt: 19.3, hnr: 11.2,
    mfccMean: [44.5,  11.6,  13.9,  7.1,  -1.5,  -1.2,  1.1,  -2.7,  3,  -0.6,  3.3,  -2.6],
    mfccStd: [27.3,  12.2,  12.2,  9.9,  8,  7.3,  5.6,  6.5,  5.6,  4.4,  4.7,  3.8] },
};
// Fallback when the table above is not filled: data/base-voices.json values (Praat, 44.1 kHz) — same scale for F0/range.
const BASE_FALLBACK = {
  F1: { f0: 192.7, range: 8.7, rate: 6.5, centroid: 1822, tilt: 0, hnr: 18.0 },
  F2: { f0: 233.3, range: 11.2, rate: 6.69, centroid: 1854, tilt: 0, hnr: 16.0 },
  F3: { f0: 174.8, range: 9.7, rate: 5.8, centroid: 1174, tilt: 0, hnr: 19.4 },
  F4: { f0: 193.7, range: 6.5, rate: 7.35, centroid: 1514, tilt: 0, hnr: 15.4 },
  F5: { f0: 167.0, range: 7.2, rate: 6.5, centroid: 1460, tilt: 0, hnr: 18.4 },
  M1: { f0: 138.8, range: 10.4, rate: 6.64, centroid: 1744, tilt: 0, hnr: 9.6 },
  M2: { f0: 90.6, range: 7.2, rate: 6.84, centroid: 1283, tilt: 0, hnr: 7.9 },
  M3: { f0: 102.2, range: 8.1, rate: 7.66, centroid: 1405, tilt: 0, hnr: 7.8 },
  M4: { f0: 120.5, range: 10.0, rate: 6.79, centroid: 983, tilt: 0, hnr: 13.1 },
  M5: { f0: 91.9, range: 8.7, rate: 6.39, centroid: 1243, tilt: 0, hnr: 10.5 },
};
export function setBaseFeatures(t) { BASE_FEATURES = { ...BASE_FEATURES, ...t }; }
const base = (id) => BASE_FEATURES[id] || BASE_FALLBACK[id];
const haveMeasuredBase = () => STYLES.every((id) => BASE_FEATURES[id]);

// ───────────────────────────── DSP helpers ─────────────────────────────
function fftInPlace(re, im) {
  const n = re.length;
  for (let i = 1, j = 0; i < n; i++) {
    let bit = n >> 1;
    for (; j & bit; bit >>= 1) j ^= bit;
    j ^= bit;
    if (i < j) { [re[i], re[j]] = [re[j], re[i]]; [im[i], im[j]] = [im[j], im[i]]; }
  }
  for (let len = 2; len <= n; len <<= 1) {
    const ang = (-2 * Math.PI) / len;
    const wr = Math.cos(ang); const wi = Math.sin(ang);
    for (let i = 0; i < n; i += len) {
      let cr = 1; let ci = 0;
      for (let k = 0; k < len / 2; k++) {
        const a = i + k; const b = a + len / 2;
        const tr = re[b] * cr - im[b] * ci; const ti = re[b] * ci + im[b] * cr;
        re[b] = re[a] - tr; im[b] = im[a] - ti; re[a] += tr; im[a] += ti;
        const ncr = cr * wr - ci * wi; ci = cr * wi + ci * wr; cr = ncr;
      }
    }
  }
}
const median = (a) => { if (!a.length) return NaN; const s = Float64Array.from(a).sort(); const m = s.length >> 1; return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2; };
const pct = (a, p) => { if (!a.length) return NaN; const s = Float64Array.from(a).sort(); return s[Math.min(s.length - 1, Math.max(0, Math.round((p / 100) * (s.length - 1))))]; };
const st = (a, b) => 12 * Math.log2(a / b);

function melFilterbank(nfft, sr, nMel = 26, fmin = 20, fmax = 8000) {
  const mel = (f) => 2595 * Math.log10(1 + f / 700);
  const imel = (m) => 700 * (10 ** (m / 2595) - 1);
  const pts = [];
  for (let i = 0; i < nMel + 2; i++) pts.push(imel(mel(fmin) + ((mel(fmax) - mel(fmin)) * i) / (nMel + 1)));
  const bins = pts.map((f) => Math.floor(((nfft + 1) * f) / sr));
  const fb = [];
  for (let m = 1; m <= nMel; m++) {
    const row = new Float32Array(nfft / 2 + 1);
    for (let k = bins[m - 1]; k < bins[m]; k++) row[k] = (k - bins[m - 1]) / Math.max(1, bins[m] - bins[m - 1]);
    for (let k = bins[m]; k < bins[m + 1]; k++) row[k] = (bins[m + 1] - k) / Math.max(1, bins[m + 1] - bins[m]);
    fb.push(row);
  }
  return fb;
}
let FB = null;

/**
 * Measure a voice. pcm: Float32Array mono, sampleRate: Hz. Analyses at most ~30 s of active speech.
 * → { f0, f0p10, f0p90, range, rate, centroid, tilt, hnr, voicedRatio, speechSec, mfccMean[12], mfccStd[12], ms }
 */
export function analyzeVoice(pcm, sampleRate) {
  const t0 = (typeof performance !== 'undefined' ? performance : Date).now();
  let x = resampleMono(pcm, sampleRate, SR);
  if (x.length > SR * 25) x = x.subarray(0, SR * 25); // ~25 s is plenty and keeps phones fast
  const hop = 160; const win = 400;
  const nF = Math.max(0, Math.floor((x.length - win) / hop) + 1);
  // frame energy
  const db = new Float32Array(nF);
  for (let f = 0; f < nF; f++) {
    let s = 0; const o = f * hop;
    for (let i = 0; i < win; i++) s += x[o + i] * x[o + i];
    db[f] = 10 * Math.log10(s / win + 1e-12);
  }
  const top = pct(Array.from(db), 95);
  const thr = Math.max(-55, top - 30);
  const active = new Uint8Array(nF);
  let nAct = 0;
  for (let f = 0; f < nF; f++) if (db[f] > thr) { active[f] = 1; nAct++; }
  const speechSec = (nAct * hop) / SR;
  if (speechSec < 1.0) throw Object.assign(new Error('말소리가 너무 짧거나 작아서 목소리 특징을 잴 수 없어요. 3초 이상 또렷하게 말한 녹음을 넣어 주세요.'), { code: 'too-short' });

  // ── F0 + HNR (YIN at 8 kHz, 40 ms windows on active frames, every 2nd frame) ──
  const x8 = resampleMono(x, SR, 8000);
  const W = 320; const tauMin = 16; const tauMax = 134; // 500 Hz … 60 Hz
  const f0s = []; const hnrs = [];
  const d = new Float64Array(tauMax + 2);
  let voicedFrames = 0; let checked = 0;
  for (let f = 0; f < nF; f += 2) {
    if (!active[f]) continue;
    const o = Math.floor((f * hop) / 2);
    if (o + W + tauMax + 1 >= x8.length) break;
    checked++;
    let e0 = 0;
    for (let j = 0; j < W; j++) e0 += x8[o + j] * x8[o + j];
    if (e0 < 1e-7) continue;
    d[0] = 0;
    for (let tau = 1; tau <= tauMax; tau++) {
      let s = 0;
      for (let j = 0; j < W; j++) { const v = x8[o + j] - x8[o + j + tau]; s += v * v; }
      d[tau] = s;
    }
    // CMNDF
    let run = 0; let best = -1; let bestV = 1;
    for (let tau = 1; tau <= tauMax; tau++) {
      run += d[tau];
      const c = run > 0 ? (d[tau] * tau) / run : 1;
      d[tau] = c;
    }
    for (let tau = tauMin; tau <= tauMax; tau++) {
      if (d[tau] < 0.15) { while (tau + 1 <= tauMax && d[tau + 1] < d[tau]) tau++; best = tau; bestV = d[tau]; break; }
      if (d[tau] < bestV) { bestV = d[tau]; best = tau; }
    }
    if (best < 0 || bestV > 0.3) continue;
    // parabolic interpolation
    let tauF = best;
    if (best > tauMin && best < tauMax) {
      const a = d[best - 1]; const b = d[best]; const c = d[best + 1];
      const den = a - 2 * b + c;
      if (Math.abs(den) > 1e-9) tauF = best + (0.5 * (a - c)) / den;
    }
    voicedFrames++;
    f0s.push(8000 / tauF);
    // HNR from normalised autocorrelation at the period
    let num = 0; let e1 = 0;
    for (let j = 0; j < W; j++) { num += x8[o + j] * x8[o + j + best]; e1 += x8[o + j + best] * x8[o + j + best]; }
    const r = Math.min(0.999, Math.max(1e-3, num / Math.sqrt(e0 * e1 + 1e-12)));
    hnrs.push(10 * Math.log10(r / (1 - r)));
  }
  // speaker-adapted cleanup (octave errors)
  const m0 = median(f0s);
  const f0c = f0s.filter((v) => v > m0 / 1.7 && v < m0 * 1.7);
  if (f0c.length < 10) throw Object.assign(new Error('목소리의 높이를 잴 수 없었어요. 조용한 곳에서 다시 녹음해 주세요.'), { code: 'no-pitch' });
  const f0 = median(f0c); const f0p10 = pct(f0c, 10); const f0p90 = pct(f0c, 90);

  // ── speech rate: syllable nuclei = prominent peaks of the smoothed energy envelope ──
  const env = new Float32Array(nF);
  for (let f = 0; f < nF; f++) {
    let s = 0; let n = 0;
    for (let k = -2; k <= 2; k++) { const g = f + k; if (g >= 0 && g < nF) { s += db[g]; n++; } }
    env[f] = s / n;
  }
  let peaks = 0; let lastPeak = -100; let valley = Infinity;
  for (let f = 1; f < nF - 1; f++) {
    valley = Math.min(valley, env[f]);
    if (env[f] >= env[f - 1] && env[f] > env[f + 1] && env[f] > thr + 3 && f - lastPeak >= 9) {
      if (env[f] - valley >= 2.5) { peaks++; lastPeak = f; valley = Infinity; }
    }
  }
  const rate = peaks / speechSec;

  // ── spectrum: centroid, tilt, MFCC (512-pt FFT at 16 kHz on active frames, every 2nd) ──
  const N = 512;
  FB ||= melFilterbank(N, SR);
  const hann = new Float32Array(win);
  for (let i = 0; i < win; i++) hann[i] = 0.5 - 0.5 * Math.cos((2 * Math.PI * i) / (win - 1));
  const re = new Float64Array(N); const im = new Float64Array(N);
  const cents = []; const tilts = [];
  const mf = []; // rows of 12 coeffs
  const nMel = FB.length;
  const logMel = new Float64Array(nMel);
  for (let f = 0; f < nF; f += 2) {
    if (!active[f]) continue;
    const o = f * hop;
    re.fill(0); im.fill(0);
    for (let i = 0; i < win; i++) re[i] = x[o + i] * hann[i];
    fftInPlace(re, im);
    let num = 0; let den = 0; let lo = 0; let hi = 0;
    const pow = new Float64Array(N / 2 + 1);
    for (let k = 1; k <= N / 2; k++) {
      const p = re[k] * re[k] + im[k] * im[k];
      pow[k] = p;
      const fr = (k * SR) / N;
      const mag = Math.sqrt(p);
      num += fr * mag; den += mag;
      if (fr < 1000) lo += p; else if (fr < 4000) hi += p;
    }
    if (den > 0) cents.push(num / den);
    tilts.push(10 * Math.log10((lo + 1e-12) / (hi + 1e-12)));
    for (let m = 0; m < nMel; m++) {
      let s = 0; const row = FB[m];
      for (let k = 0; k <= N / 2; k++) s += row[k] * pow[k];
      logMel[m] = Math.log(s + 1e-10);
    }
    const c = new Float64Array(12);
    for (let q = 1; q <= 12; q++) {
      let s = 0;
      for (let m = 0; m < nMel; m++) s += logMel[m] * Math.cos((Math.PI * q * (m + 0.5)) / nMel);
      c[q - 1] = s;
    }
    mf.push(c);
  }
  const mfccMean = new Array(12).fill(0); const mfccStd = new Array(12).fill(0);
  for (const c of mf) for (let q = 0; q < 12; q++) mfccMean[q] += c[q] / mf.length;
  for (const c of mf) for (let q = 0; q < 12; q++) mfccStd[q] += ((c[q] - mfccMean[q]) ** 2) / mf.length;
  for (let q = 0; q < 12; q++) mfccStd[q] = Math.sqrt(mfccStd[q]);
  const r1 = (v) => Math.round(v * 10) / 10;
  return {
    f0: r1(f0), f0p10: r1(f0p10), f0p90: r1(f0p90), range: r1(st(f0p90, f0p10)),
    rate: Math.round(rate * 100) / 100, centroid: Math.round(median(cents)), tilt: r1(median(tilts)), hnr: r1(median(hnrs)),
    voicedRatio: Math.round((voicedFrames / Math.max(1, checked)) * 100) / 100, speechSec: r1(speechSec),
    mfccMean: mfccMean.map(r1), mfccStd: mfccStd.map(r1),
    ms: Math.round((typeof performance !== 'undefined' ? performance : Date).now() - t0),
  };
}

// ───────────────────────────── search ─────────────────────────────
/** Predicted features of a mix + spec (log-linear interpolation of the measured base styles). */
export function predict(mix, { pitch = 0, speed = 1, brightness = 0, formant = false } = {}) {
  let lf0 = 0; let range = 0; let rate = 0; let lc = 0; let tilt = 0; let hnr = 0;
  for (const [id, w] of Object.entries(mix)) {
    const b = base(id);
    lf0 += w * Math.log(b.f0); range += w * b.range; rate += w * b.rate; lc += w * Math.log(b.centroid); tilt += w * b.tilt; hnr += w * b.hnr;
  }
  const ratio = 2 ** (pitch / 12);
  return {
    f0: Math.exp(lf0) * ratio,
    range,
    rate: rate * speed,
    centroid: Math.exp(lc) * (formant ? 1 : ratio) * (1 + 0.035 * brightness),
    tilt: tilt - 0.8 * brightness - (formant ? 0 : 1.5 * pitch / 2),
    hnr,
  };
}

/** Feature distance (lower = closer). Weights favour pitch and rhythm; timbre terms are softer (mic differences). */
export function featureDistance(a, b) {
  const t = (v) => (Number.isFinite(v) ? v : 0);
  return t(((st(a.f0, b.f0)) / 1.5) ** 2)
    + t(0.5 * ((a.range - b.range) / 3) ** 2)
    + t(0.6 * (Math.log(a.rate / b.rate) / 0.12) ** 2)
    + t(0.35 * (Math.log(a.centroid / b.centroid) / 0.15) ** 2)
    + (a.tilt != null && b.tilt != null && haveMeasuredBase() ? t(0.15 * ((a.tilt - b.tilt) / 4) ** 2) : 0)
    + t(0.2 * ((a.hnr - b.hnr) / 5) ** 2);
}
function mfccDistance(a, b) {
  let s = 0;
  for (let q = 0; q < 12; q++) s += ((a.mfccMean[q] - b.mfccMean[q]) / 8) ** 2 + 0.5 * ((a.mfccStd[q] - b.mfccStd[q]) / 4) ** 2;
  return s / 12;
}

function* mixes() {
  for (const id of STYLES) yield { [id]: 1 };
  for (let i = 0; i < STYLES.length; i++) {
    for (let j = i + 1; j < STYLES.length; j++) {
      for (let w = 1; w <= 9; w++) yield { [STYLES[i]]: w / 10, [STYLES[j]]: 1 - w / 10 };
    }
  }
}

/** Grid search over mixes × pitch × brightness; speed solved analytically from the speech rate. */
export function searchMatches(features, { count = 3 } = {}) {
  const childLike = features.f0 > 265;
  const pitches = [];
  for (let p = -2; p <= (childLike ? 3 : 2) + 1e-9; p += 0.5) pitches.push(Math.round(p * 10) / 10);
  const brights = [-2, -1, 0, 1, 2];
  const all = [];
  for (const mix of mixes()) {
    const keys = Object.keys(mix);
    const crossGender = new Set(keys.map((k) => k[0])).size > 1;
    let bestForMix = null;
    for (const pitch of pitches) {
      const formant = Math.abs(pitch) > 1;
      const p0 = predict(mix, { pitch, speed: 1, formant });
      const speed = Math.min(1.15, Math.max(0.85, Math.round((features.rate / p0.rate) * 100) / 100));
      for (const brightness of brights) {
        const pr = predict(mix, { pitch, speed, brightness, formant });
        // small penalties keep the voice natural: pitch shifting and EQ cost quality; mixing a female and a male style
        // is not linear in practice (measured), so it is only chosen when it is clearly better
        const dist = featureDistance(features, pr) + 0.08 * pitch * pitch + 0.05 * brightness * brightness + (crossGender ? 1.0 : 0);
        if (!bestForMix || dist < bestForMix.distance) bestForMix = { mix, pitch, speed, brightness, formant, distance: dist, predicted: pr };
      }
    }
    all.push(bestForMix);
  }
  all.sort((a, b) => a.distance - b.distance);
  // keep distinct candidates (different dominant style or clearly different weights)
  const out = [];
  for (const c of all) {
    const dom = Object.entries(c.mix).sort((a, b) => b[1] - a[1])[0][0];
    const dup = out.some((o) => {
      const odom = Object.entries(o.mix).sort((a, b) => b[1] - a[1])[0][0];
      if (odom !== dom) return false;
      const ids = new Set([...Object.keys(o.mix), ...Object.keys(c.mix)]);
      let diff = 0; for (const id of ids) diff += Math.abs((o.mix[id] || 0) - (c.mix[id] || 0));
      return diff < 0.5;
    });
    if (!dup) out.push(c);
    if (out.length >= count) break;
  }
  return out;
}

function toVoiceSpec(c) {
  const ids = Object.entries(c.mix).filter(([, w]) => w > 0.001).sort((a, b) => b[1] - a[1]);
  const mix = Object.fromEntries(ids.map(([id, w]) => [id, Math.round(w * 100) / 100]));
  const style = ids[0][0];
  return {
    voice: ids.length > 1 ? { engine: 'supertonic', style, mix } : { engine: 'supertonic', style },
    spec: {
      speed: c.speed, pitch: c.pitch, volume: 1, quality: 'normal', formant: !!c.formant,
      effects: { warmth: 0, brightness: c.brightness, vibrato: 0, tremolo: 0, reverb: 0, echo: 0, chorus: 0,
        telephone: false, radio: false, robot: false, whisper: false, polish: true },
    },
  };
}
const similarityOf = (d) => Math.max(1, Math.min(99, Math.round(100 * Math.exp(-d / 3))));

async function refToPcm(ref) {
  if (ref?.pcm && ref.sampleRate) return { pcm: ref.pcm, sampleRate: ref.sampleRate };
  const blob = ref instanceof Blob ? ref : ref?.blob;
  if (!(blob instanceof Blob)) throw Object.assign(new Error('기준 음성(녹음 또는 파일)이 필요해요.'), { code: 'no-ref' });
  const ab = await decodeToAudioBuffer(await blob.arrayBuffer());
  const r = processAudioBuffer(ab);
  return { pcm: r.pcm, sampleRate: r.sampleRate };
}

/** WAV Blob (16-bit PCM, from engine.synthesize) → Float32Array */
async function wavToPcm(blob) {
  const dv = new DataView(await blob.arrayBuffer());
  let off = 12; let sr = 44100; let ch = 1; let data = null;
  while (off + 8 <= dv.byteLength) {
    const id = String.fromCharCode(dv.getUint8(off), dv.getUint8(off + 1), dv.getUint8(off + 2), dv.getUint8(off + 3));
    const size = dv.getUint32(off + 4, true);
    if (id === 'fmt ') { ch = dv.getUint16(off + 10, true); sr = dv.getUint32(off + 12, true); }
    if (id === 'data') { data = { off: off + 8, size: Math.min(size, dv.byteLength - off - 8) }; break; }
    off += 8 + size + (size % 2);
  }
  if (!data) throw new Error('bad wav');
  const n = Math.floor(data.size / 2 / ch);
  const out = new Float32Array(n);
  for (let i = 0; i < n; i++) out[i] = dv.getInt16(data.off + i * 2 * ch, true) / 32768;
  return { pcm: out, sampleRate: sr };
}

/** Analyse + search (+ optional offline refinement). Nothing is saved. */
export async function findLookalikes({ ref } = {}, { synthesize, refine = 'auto', count = 3, signal, onProgress } = {}) {
  const t0 = Date.now();
  const { pcm, sampleRate } = await refToPcm(ref);
  onProgress?.({ step: 'analyze', progress: 0.1 });
  const features = analyzeVoice(pcm, sampleRate);
  const pool = searchMatches(features, { count: Math.max(count, 4) });
  const mobile = typeof navigator !== 'undefined' && (navigator.userAgentData?.mobile ?? /Android|iPhone|iPad|iPod|Mobile/i.test(navigator.userAgent || ''));
  const doRefine = typeof synthesize === 'function' && (refine === true || (refine === 'auto' && !mobile && typeof navigator !== 'undefined' && !!navigator.gpu));
  let cands = pool.map((c) => ({ ...toVoiceSpec(c), distance: c.distance, predicted: c.predicted }));
  if (doRefine) {
    for (let i = 0; i < cands.length; i++) {
      if (signal?.aborted) throw Object.assign(new Error('취소했어요.'), { code: 'aborted' });
      onProgress?.({ step: 'refine', progress: 0.2 + (0.75 * i) / cands.length });
      try {
        const r = await synthesize({ text: TEST_TEXT, voice: cands[i].voice, spec: cands[i].spec }, { signal });
        const w = await wavToPcm(r.blob);
        const m = analyzeVoice(w.pcm, w.sampleRate);
        cands[i].measured = m;
        // similarity comes from the measured pitch/rhythm/tone distance; MFCC only breaks ties, because
        // microphone and room differences dominate MFCCs (measured: system-TTS refs vs. Supertonic renders)
        cands[i].featureDistance = featureDistance(features, m);
        cands[i].mfccDistance = mfccDistance(features, m);
        cands[i].distance = cands[i].featureDistance + 0.25 * cands[i].mfccDistance;
      } catch (e) { if (e?.code === 'aborted') throw e; cands[i].refineError = String(e?.message || e); }
    }
    cands.sort((a, b) => a.distance - b.distance);
  }
  cands = cands.slice(0, count).map((c) => ({ ...c, similarity: similarityOf(c.featureDistance ?? c.distance) }));
  const gender = features.f0 >= 165 ? 'female' : features.f0 <= 145 ? 'male' : 'neutral';
  onProgress?.({ step: 'done', progress: 1 });
  return { features, candidates: cands.map((c) => ({ ...c, gender })), refined: doRefine, ms: Date.now() - t0 };
}

const COLORS = ['#E5DBFF', '#D3F9D8', '#FFE8CC', '#D0EBFF'];

/** Analyse, pick the best (or meta.pick / meta.candidate) and save as an offline voice. */
export async function createLookalike(ctx = {}, { name, ref, meta = {} } = {}) {
  if (!meta || meta.consent !== true) {
    throw Object.assign(new Error('본인 목소리이거나 당사자의 동의를 받았다는 확인(동의 체크)이 필요해요.'), { code: 'consent-required' });
  }
  const nm = String(name || '').trim();
  if (!nm) throw Object.assign(new Error('목소리 이름을 입력해 주세요.'), { code: 'no-name' });
  let found = meta.found || null;
  let cand = meta.candidate || null;
  if (!cand) {
    found ||= await findLookalikes({ ref }, { synthesize: ctx.synthesize, refine: meta.refine ?? 'auto', signal: ctx.signal, onProgress: ctx.onProgress });
    cand = found.candidates[Math.max(0, Math.min(found.candidates.length - 1, meta.pick | 0))];
  }
  const f = found?.features || meta.features || null;
  const gender = cand.gender || (f ? (f.f0 >= 165 ? 'female' : f.f0 <= 145 ? 'male' : 'neutral') : 'neutral');
  const blob = ref instanceof Blob ? ref : ref?.blob;
  const now = Date.now();
  const v = {
    id: `v_${now.toString(36)}${Math.random().toString(36).slice(2, 7)}`,
    name: /닮은/.test(nm) ? nm.slice(0, 30) : `${nm} 닮은 목소리`.slice(0, 30),
    engine: 'supertonic',
    gender,
    age: meta.age || (f && f.f0 > 265 ? 'child' : '30s'),
    emoji: meta.emoji || '🪞',
    color: meta.color || COLORS[now % COLORS.length],
    description: '녹음한 목소리와 높이·빠르기·음색이 닮은 오프라인 목소리예요. 똑같이 복제한 목소리는 아니에요.',
    createdAt: now,
    refAudio: blob instanceof Blob ? blob : undefined,
    voice: { ...cand.voice },
    data: {
      style: cand.voice.style,
      ...(cand.voice.mix ? { mix: { ...cand.voice.mix } } : {}),
      source: 'lookalike',
      similarity: cand.similarity ?? null,
      note: '닮은 목소리(정확한 복제 아님)',
      features: f ? { f0: f.f0, range: f.range, rate: f.rate, centroid: f.centroid, hnr: f.hnr } : null,
      refined: !!found?.refined,
    },
    spec: JSON.parse(JSON.stringify(cand.spec)),
    consent: { given: true, at: now, source: meta.source || 'unknown' },
  };
  return ctx.saveVoice ? (await ctx.saveVoice(v)) || v : v;
}

export default { analyzeVoice, findLookalikes, createLookalike, searchMatches, predict, setBaseFeatures };
