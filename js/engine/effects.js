// effects.js — VoiceSpec post-processing (engine owner).
// Port of the desktop ffmpeg chain (../server/audio.js) to JS + Web Audio OfflineAudioContext:
//   [tempo residual (WSOLA)] → pitch (sinc resample; engine compensates duration via backend speed)
//   → robot / whisper (STFT, JS) → telephone / radio / EQ / vibrato / tremolo / chorus / reverb / echo (Web Audio)
//   → voice polish (default on: warmth shelf, mid dip, dynamic presence tamer + de-esser, 2:1 compressor, tiny room)
//   → loudness normalisation (-16 LUFS with polish, -18 without) → volume → look-ahead limiter (-0.45 dBFS)
// Main thread only (OfflineAudioContext is not available in workers).

import { resampleBy, timeStretch, normalizeLoudness, loudness, limit, peak, fadeEdges } from './audio-utils.js';

/**
 * VoiceSpec defaults. pitch is in semitones (-8..+8 for user editing). Pitch is applied by resampling, which also
 * moves the formants (timbre): presets/templates should keep |pitch| ≤ 2 (children ≤ 3) to stay human-sounding.
 * formant:true keeps the formants in place (cepstral envelope correction) — more natural for larger shifts,
 * slightly more processing and a little phasiness.
 */
export const DEFAULT_SPEC = Object.freeze({
  speed: 1.0, pitch: 0, volume: 1.0, quality: 'normal', formant: false,
  effects: Object.freeze({ warmth: 0, brightness: 0, vibrato: 0, tremolo: 0, reverb: 0, echo: 0, chorus: 0,
    telephone: false, radio: false, robot: false, whisper: false, polish: true }),
});

const num = (v, def, min, max) => {
  const n = typeof v === 'string' && v.trim() !== '' ? Number(v) : v;
  return typeof n === 'number' && Number.isFinite(n) ? Math.min(max, Math.max(min, n)) : def;
};
const bool = (v) => v === true || v === 'true' || v === 1;

/** Fill defaults + clamp to SPEC ranges (speed 0.7–1.5, pitch ±8, volume 0.3–2, warmth/brightness -6..+8 dB, rest 0–1). */
export function normalizeSpec(input) {
  const s = input && typeof input === 'object' ? input : {};
  const e = s.effects && typeof s.effects === 'object' ? s.effects : {};
  return {
    speed: num(s.speed, 1, 0.7, 1.5),
    pitch: num(s.pitch, 0, -8, 8),
    volume: num(s.volume, 1, 0.3, 2),
    quality: ['fast', 'normal', 'high'].includes(s.quality) ? s.quality : 'normal',
    formant: bool(s.formant),
    effects: {
      warmth: num(e.warmth, 0, -6, 8), brightness: num(e.brightness, 0, -6, 8),
      vibrato: num(e.vibrato, 0, 0, 1), tremolo: num(e.tremolo, 0, 0, 1), reverb: num(e.reverb, 0, 0, 1),
      echo: num(e.echo, 0, 0, 1), chorus: num(e.chorus, 0, 0, 1),
      telephone: bool(e.telephone), radio: bool(e.radio), robot: bool(e.robot), whisper: bool(e.whisper),
      polish: e.polish === undefined || e.polish === null ? true : bool(e.polish), // default ON; false = raw voice
      roomTone: e.roomTone === undefined || e.roomTone === null ? true : bool(e.roomTone), // faint room noise under polished speech (e6)
    },
    ...(s.prosody && typeof s.prosody === 'object' ? { prosody: normalizeProsody(s.prosody) } : {}),
    ...(s.texture && typeof s.texture === 'object' ? { texture: normalizeTexture(s.texture) } : {}),
  };
}

export const pitchRatio = (spec) => 2 ** ((spec.pitch || 0) / 12);

// ───────────────────────── FFT / STFT (robot, whisper) ─────────────────────────

function fft(re, im, inverse) {
  const n = re.length;
  for (let i = 1, j = 0; i < n; i++) {
    let bit = n >> 1;
    for (; j & bit; bit >>= 1) j ^= bit;
    j ^= bit;
    if (i < j) { [re[i], re[j]] = [re[j], re[i]]; [im[i], im[j]] = [im[j], im[i]]; }
  }
  for (let len = 2; len <= n; len <<= 1) {
    const ang = (inverse ? 2 : -2) * Math.PI / len;
    const wr = Math.cos(ang), wi = Math.sin(ang);
    for (let i = 0; i < n; i += len) {
      let cr = 1, ci = 0;
      for (let k = 0; k < len / 2; k++) {
        const a = i + k, b = a + len / 2;
        const tr = re[b] * cr - im[b] * ci, ti = re[b] * ci + im[b] * cr;
        re[b] = re[a] - tr; im[b] = im[a] - ti; re[a] += tr; im[a] += ti;
        const t = cr * wr - ci * wi; ci = cr * wi + ci * wr; cr = t;
      }
    }
  }
  if (inverse) for (let i = 0; i < n; i++) { re[i] /= n; im[i] /= n; }
}

/** STFT → per-frame spectral transform → overlap-add. transform(re, im, frameIndex) edits in place. */
function stftProcess(pcm, N, hop, transform) {
  const win = new Float32Array(N);
  for (let i = 0; i < N; i++) win[i] = 0.5 - 0.5 * Math.cos(2 * Math.PI * i / N);
  const padded = new Float32Array(pcm.length + 2 * N);
  padded.set(pcm, N);
  const out = new Float32Array(padded.length);
  const norm = new Float32Array(padded.length);
  const re = new Float64Array(N), im = new Float64Array(N);
  for (let s = 0, f = 0; s + N <= padded.length; s += hop, f++) {
    for (let i = 0; i < N; i++) { re[i] = padded[s + i] * win[i]; im[i] = 0; }
    fft(re, im, false);
    transform(re, im, f);
    fft(re, im, true);
    for (let i = 0; i < N; i++) { out[s + i] += re[i] * win[i]; norm[s + i] += win[i] * win[i]; }
  }
  const res = new Float32Array(pcm.length);
  for (let i = 0; i < pcm.length; i++) { const k = norm[i + N]; res[i] = k > 1e-6 ? out[i + N] / k : 0; }
  return res;
}

/** Robot: zero the phase of every frame (hop 128 @44.1k → ~344 Hz monotone buzz), like ffmpeg afftfilt. */
function robotize(pcm, sr) {
  const N = sr > 32000 ? 512 : 256;
  const hop = N / 4;
  return stftProcess(pcm, N, hop, (re, im) => {
    for (let k = 0; k < N; k++) {
      const mag = Math.hypot(re[k], im[k]);
      // zero phase + shift to frame centre so OLA windows line up
      re[k] = (k & 1 ? -mag : mag); im[k] = 0;
    }
  });
}

/** Whisper: keep the spectral envelope, randomise phase → noise excitation (unvoiced speech). */
function whisperize(pcm, sr) {
  const N = sr > 32000 ? 1024 : 512;
  const hop = N / 4;
  let seed = 12345;
  const rnd = () => { seed = (seed * 1664525 + 1013904223) >>> 0; return seed / 4294967296; };
  return stftProcess(pcm, N, hop, (re, im) => {
    for (let k = 0; k <= N / 2; k++) {
      const mag = Math.hypot(re[k], im[k]);
      const ph = rnd() * 2 * Math.PI;
      re[k] = mag * Math.cos(ph); im[k] = mag * Math.sin(ph);
      if (k > 0 && k < N / 2) { re[N - k] = re[k]; im[N - k] = -im[k]; }
    }
    im[0] = 0; im[N / 2] = 0;
  });
}

/** Real cepstrum smoothing → log-magnitude envelope (length N/2+1) of one spectrum. */
function logEnvelope(re, im, N, nc, tmpRe, tmpIm) {
  for (let k = 0; k < N; k++) { tmpRe[k] = Math.log(Math.hypot(re[k], im[k]) + 1e-9); tmpIm[k] = 0; }
  fft(tmpRe, tmpIm, true);                       // → cepstrum
  for (let q = nc + 1; q < N - nc; q++) { tmpRe[q] = 0; tmpIm[q] = 0; }
  fft(tmpRe, tmpIm, false);                      // → smoothed log spectrum
  return tmpRe;
}

/**
 * Formant-preserving pitch shift: resample by ratio (pitch+formants move), then per STFT frame multiply by
 * env(reference)/env(shifted), where the reference is the original time-stretched (WSOLA) to the same length.
 */
function formantShift(x, ratio, sr) {
  const y = resampleBy(x, ratio);
  const ref = timeStretch(x, sr, ratio);
  const n = Math.min(y.length, ref.length);
  const N = sr > 32000 ? 1024 : 512, hop = N / 4, nc = Math.round(N * 40 / 1024);
  const win = new Float32Array(N);
  for (let i = 0; i < N; i++) win[i] = 0.5 - 0.5 * Math.cos(2 * Math.PI * i / N);
  const out = new Float32Array(n + N), norm = new Float32Array(n + N);
  const yr = new Float64Array(N), yi = new Float64Array(N), rr = new Float64Array(N), ri = new Float64Array(N);
  const t1 = new Float64Array(N), t2 = new Float64Array(N), t3 = new Float64Array(N), t4 = new Float64Array(N);
  const maxG = Math.log(10 ** (18 / 20));
  for (let s = -N / 2; s < n; s += hop) {
    for (let i = 0; i < N; i++) {
      const k = s + i, w = win[i];
      yr[i] = k >= 0 && k < n ? y[k] * w : 0; yi[i] = 0;
      rr[i] = k >= 0 && k < n ? ref[k] * w : 0; ri[i] = 0;
    }
    fft(yr, yi, false); fft(rr, ri, false);
    const ey = logEnvelope(yr, yi, N, nc, t1, t2);
    const er = logEnvelope(rr, ri, N, nc, t3, t4);
    for (let k = 0; k < N; k++) {
      const g = Math.exp(Math.max(-maxG, Math.min(maxG, er[k] - ey[k])));
      yr[k] *= g; yi[k] *= g;
    }
    fft(yr, yi, true);
    for (let i = 0; i < N; i++) {
      const k = s + i; if (k < 0 || k >= n) continue;
      out[k] += yr[i] * win[i]; norm[k] += win[i] * win[i];
    }
  }
  const res = new Float32Array(n);
  for (let i = 0; i < n; i++) res[i] = norm[i] > 1e-6 ? out[i] / norm[i] : 0;
  return res;
}

// ───────────────────────── voice polish (pure JS, mirrored 1:1 in the casting renderer) ─────────────────────────
// Measured against pro narration/TTS references (ElevenLabs premade, Supertone real recordings): raw Supertonic voices
// are thin below 160 Hz, honky around 600–1600 Hz and, for some styles (F2/F4/M1/M3, pitched-up voices), hot and
// buzzy in the 2–5 kHz presence band. The chain nudges the long-term spectrum toward the reference average without
// dulling darker voices: the presence tamer and de-esser are dynamic (they act only where a band pokes above the
// reference level). Sample-domain float64 DSP → deterministic, works in workers, no OfflineAudioContext needed.

export const POLISH = Object.freeze({
  hpf: 70, lsF: 150, lsG: 2.5, pkF: 1000, pkQ: 0.6, pkG: -1.5,
  prF: 3000, prQ: 0.7, prThr: -9, prRatio: 2, prMax: 4, prAtt: 0.005, prRel: 0.10,
  dsF: 6500, dsQ: 0.9, dsThr: -4, dsRatio: 3, dsMax: 6, dsAtt: 0.002, dsRel: 0.06,
  cThr: -20, cRatio: 2, cKnee: 6, cAtt: 0.015, cRel: 0.18,
  roomWet: 0.05,
  // pitched-up voices (children, light teens): resampling raises formants + HF, so tilt and de-ess a bit harder.
  // k = clamp(pitch / 2, 0, 1): extra high shelf up to -2 dB @ 5 kHz, de-esser and presence thresholds up to 3 / 1.5 dB lower.
  upHsF: 5000, upHsG: -2, upDs: -3, upPr: -1.5,
});
const ROOM_TAPS = [[0.011, 0.50], [0.017, -0.42], [0.023, 0.36], [0.031, -0.30], [0.041, 0.24], [0.053, -0.19], [0.067, 0.14], [0.083, -0.10]];

/** RBJ cookbook biquad coefficients [b0,b1,b2,a1,a2] (a0-normalised; shelves use S=1). */
function rbj(kind, f, sr, q = Math.SQRT1_2, g = 0) {
  const A = 10 ** (g / 40), w = 2 * Math.PI * f / sr, c = Math.cos(w), s = Math.sin(w);
  let b0, b1, b2, a0, a1, a2;
  if (kind === 'lowshelf' || kind === 'highshelf') {
    const sq = 2 * Math.sqrt(A) * (s / 2 * Math.sqrt(2));
    if (kind === 'lowshelf') {
      b0 = A * ((A + 1) - (A - 1) * c + sq); b1 = 2 * A * ((A - 1) - (A + 1) * c); b2 = A * ((A + 1) - (A - 1) * c - sq);
      a0 = (A + 1) + (A - 1) * c + sq; a1 = -2 * ((A - 1) + (A + 1) * c); a2 = (A + 1) + (A - 1) * c - sq;
    } else {
      b0 = A * ((A + 1) + (A - 1) * c + sq); b1 = -2 * A * ((A - 1) + (A + 1) * c); b2 = A * ((A + 1) + (A - 1) * c - sq);
      a0 = (A + 1) - (A - 1) * c + sq; a1 = 2 * ((A - 1) - (A + 1) * c); a2 = (A + 1) - (A - 1) * c - sq;
    }
  } else {
    const al = s / (2 * q);
    if (kind === 'peaking') { b0 = 1 + al * A; b1 = -2 * c; b2 = 1 - al * A; a0 = 1 + al / A; a1 = -2 * c; a2 = 1 - al / A; }
    else if (kind === 'highpass') { b0 = (1 + c) / 2; b1 = -(1 + c); b2 = (1 + c) / 2; a0 = 1 + al; a1 = -2 * c; a2 = 1 - al; }
    else if (kind === 'lowpass') { b0 = (1 - c) / 2; b1 = 1 - c; b2 = (1 - c) / 2; a0 = 1 + al; a1 = -2 * c; a2 = 1 - al; }
    else { b0 = al; b1 = 0; b2 = -al; a0 = 1 + al; a1 = -2 * c; a2 = 1 - al; } // bandpass, 0 dB peak
  }
  return [b0 / a0, b1 / a0, b2 / a0, a1 / a0, a2 / a0];
}

function biq64(x, [b0, b1, b2, a1, a2]) {
  const y = new Float64Array(x.length);
  let x1 = 0, x2 = 0, y1 = 0, y2 = 0;
  for (let i = 0; i < x.length; i++) {
    const v = x[i], o = b0 * v + b1 * x1 + b2 * x2 - a1 * y1 - a2 * y2;
    x2 = x1; x1 = v; y2 = y1; y1 = o; y[i] = o;
  }
  return y;
}

/** Split-band dynamic EQ: reduce `band` where its energy exceeds the full-band energy by more than thr dB. */
function dynBand(x, band, sr, thr, ratio, maxGr, att, rel) {
  const aa = Math.exp(-1 / (att * sr)), ar = Math.exp(-1 / (rel * sr));
  let eb = 1e-12, ef = 1e-12;
  const y = new Float64Array(x.length);
  for (let i = 0; i < x.length; i++) {
    const pb = band[i] * band[i], pf = x[i] * x[i];
    const kb = pb > eb ? aa : ar; eb = kb * eb + (1 - kb) * pb;
    const kf = pf > ef ? aa : ar; ef = kf * ef + (1 - kf) * pf;
    const over = 10 * Math.log10((eb + 1e-12) / (ef + 1e-12)) - thr;
    let gr = over > 0 ? over * (1 - 1 / ratio) : 0;
    if (gr > maxGr) gr = maxGr;
    y[i] = x[i] - (1 - 10 ** (-gr / 20)) * band[i];
  }
  return y;
}

/** Feed-forward soft-knee compressor (power envelope, slow attack). */
function compress64(x, sr, thr, ratio, knee, att, rel) {
  const aa = Math.exp(-1 / (att * sr)), ar = Math.exp(-1 / (rel * sr));
  let env = 1e-12;
  const y = new Float64Array(x.length);
  for (let i = 0; i < x.length; i++) {
    const p = x[i] * x[i];
    const k = p > env ? aa : ar; env = k * env + (1 - k) * p;
    const d = 10 * Math.log10(env + 1e-12) - thr;
    let gr;
    if (d <= -knee / 2) gr = 0;
    else if (d >= knee / 2) gr = d * (1 - 1 / ratio);
    else gr = (1 - 1 / ratio) * (d + knee / 2) ** 2 / (2 * knee);
    y[i] = x[i] * 10 ** (-gr / 20);
  }
  return y;
}

/** Tiny room: 8 early reflections (11–83 ms), low/high-shelved, mixed very low. Tail trimmed at -65 dB of peak. */
function tinyRoom(x, sr, wet) {
  const n = x.length, tail = Math.round(0.1 * sr);
  const w = new Float64Array(n + tail);
  for (const [t, g] of ROOM_TAPS) { const d = Math.round(t * sr); for (let i = 0; i < n; i++) w[d + i] += g * x[i]; }
  let ww = biq64(w, rbj('lowshelf', 300, sr, undefined, -6));
  ww = biq64(ww, rbj('highshelf', 4000, sr, undefined, -6));
  const y = new Float64Array(n + tail);
  let pk = 0;
  for (let i = 0; i < y.length; i++) { y[i] = (i < n ? x[i] : 0) + wet * ww[i]; const a = Math.abs(y[i]); if (a > pk) pk = a; }
  const th = n ? pk * 10 ** (-65 / 20) : 0;
  let end = y.length;
  while (end > n && Math.abs(y[end - 1]) < th) end--;
  return y.subarray(0, end);
}

/**
 * Default "voice polish" stage. Level-independent: pre-gains to -20 LUFS for the dynamics, then undoes it
 * (final loudness is set by applySpec). Returns a new Float32Array (may be up to ~0.1 s longer: room tail).
 * opt.pitch (semitones, from the spec): > 0 adds the pitched-up voice tilt/de-ess (see POLISH.up*).
 */
export function polishChain(pcm, sr, P = POLISH, { pitch = 0 } = {}) {
  const k = Math.min(1, Math.max(0, (Number(pitch) || 0) / 2));
  const l = loudness(pcm, sr);
  const g = Number.isFinite(l) ? 10 ** (Math.max(-20, Math.min(24, -20 - l)) / 20) : 1;
  let y = new Float64Array(pcm.length);
  for (let i = 0; i < pcm.length; i++) y[i] = pcm[i] * g;
  y = biq64(y, rbj('highpass', P.hpf, sr));
  y = biq64(y, rbj('lowshelf', P.lsF, sr, undefined, P.lsG));
  y = biq64(y, rbj('peaking', P.pkF, sr, P.pkQ, P.pkG));
  if (k > 0) y = biq64(y, rbj('highshelf', P.upHsF, sr, undefined, P.upHsG * k));
  y = dynBand(y, biq64(y, rbj('bandpass', P.prF, sr, P.prQ)), sr, P.prThr + P.upPr * k, P.prRatio, P.prMax, P.prAtt, P.prRel);
  y = dynBand(y, biq64(y, rbj('bandpass', P.dsF, sr, P.dsQ)), sr, P.dsThr + P.upDs * k, P.dsRatio, P.dsMax, P.dsAtt, P.dsRel);
  y = compress64(y, sr, P.cThr, P.cRatio, P.cKnee, P.cAtt, P.cRel);
  if (P.roomWet > 0) y = tinyRoom(y, sr, P.roomWet);
  const out = new Float32Array(y.length);
  for (let i = 0; i < y.length; i++) out[i] = y[i] / g;
  return out;
}

// ───────────────────────── prosody (human-like timing; pure, mirrored in the casting renderer) ─────────────────────────
// spec.prosody is optional. Absent → chunking, pauses and speed are exactly the legacy behaviour.
//   pauseScale        0.5–2    multiplies every pause (elderly / narrators longer, MCs / teens shorter)
//   pauseJitter       0–0.3    ±fraction of random variation per pause (natural, not mechanical)
//   speedJitter       0–0.06   ±fraction of tempo variation per sentence
//   finalLengthening  0–0.15   last chunk of a multi-chunk sentence is this much slower
//   questionLift      bool     keep '?' endings (rising contour); false turns them into '.'
//   breath            0–1      very soft inhale before long sentences (0 = off)
//   phraseChunking    bool     split long sentences at commas and clause endings (~고, ~는데, ~서, ~면, ~며, ~시자/하자, ~지만, ~니까)
//   clauseMin         12–80    sentences/comma parts at least this long get clause splits (default 34). Real-speech data:
//                              in-sentence pauses per sentence rise with age (20s 0.18 → 40–56 0.69 → 60–68 0.79, Kim et al. 2022
//                              PSS 14(1)) → older personas use a lower threshold (more pause units), young/fast ones the default.
export const PROSODY_DEFAULT = Object.freeze({ pauseScale: 1, pauseJitter: 0, speedJitter: 0, finalLengthening: 0,
  questionLift: true, breath: 0, phraseChunking: false, clauseMin: 34 });

export function normalizeProsody(p) {
  if (!p || typeof p !== 'object') return undefined;
  return {
    pauseScale: num(p.pauseScale, 1, 0.5, 2), pauseJitter: num(p.pauseJitter, 0, 0, 0.3),
    speedJitter: num(p.speedJitter, 0, 0, 0.06), finalLengthening: num(p.finalLengthening, 0, 0, 0.15),
    questionLift: p.questionLift === undefined || p.questionLift === null ? true : bool(p.questionLift),
    breath: num(p.breath, 0, 0, 1), phraseChunking: bool(p.phraseChunking), clauseMin: num(p.clauseMin, 34, 12, 80),
  };
}

const CLAUSE_MIN = 34;   // default: only long sentences/parts get clause splits (short pieces lose phrase-final lengthening)
const CLAUSE_SIDE = 8;   // each side of a clause split keeps at least this many chars
const CLAUSE_END = /(?:고|는데|은데|인데|서|면|면서|며|시자|하자|지만|니까)$/u;

function clauseSplit(s, min = CLAUSE_MIN) {
  if (s.length < min) return [s];
  let best = -1, bestD = Infinity;
  const re = /\s/gu; let m;
  while ((m = re.exec(s))) {
    const i = m.index, word = s.slice(s.lastIndexOf(' ', i - 1) + 1, i);
    if (word.length < 2 || !CLAUSE_END.test(word) || /[,，、.!?…~]$/u.test(word)) continue;
    if (i < CLAUSE_SIDE || s.length - i - 1 < CLAUSE_SIDE) continue;
    const d = Math.abs(i - s.length / 2);
    if (d < bestD) { bestD = d; best = i; }
  }
  if (best < 0) return [s];
  return [...clauseSplit(s.slice(0, best).trim(), min), ...clauseSplit(s.slice(best + 1).trim(), min)];
}

/** Phrase pieces of one sentence: [[text, kind]] with kind 'comma' | 'clause' | 'last'. */
function phrasePieces(s, clauseMin = CLAUSE_MIN) {
  const commas = s.split(/(?<=[,，、])\s+/u).filter(Boolean);
  const parts = [];
  for (const c of commas) { // keep tiny comma parts ("엄마,") attached to the next part
    if (parts.length && parts[parts.length - 1].length < 6) parts[parts.length - 1] += ` ${c}`; else parts.push(c);
  }
  const out = [];
  parts.forEach((p, pi) => {
    const cl = clauseSplit(p, clauseMin);
    // a clause chunk gets a trailing comma: the backend appends '.' to unpunctuated text, which made the model render a
    // sentence-final fall mid-sentence (measured: comma halves the end fall, F1 -1.6 -> -0.8 st, M2 -3.1 -> -1.5 st)
    cl.forEach((c, ci) => out.push(ci < cl.length - 1 ? [`${c},`, 'clause'] : [c, pi < parts.length - 1 ? 'comma' : 'last']));
  });
  return out;
}

/**
 * Split text into synthesis chunks: [{ text, gapMs, kind, sent }] (gapMs = legacy pause after the chunk at speed 1;
 * kind = 'comma' | 'clause' | 'split' | 'sentence' | 'question' | 'para' | 'end'; sent = sentence index).
 * opts.phraseChunking adds comma/clause splits inside sentences (legacy output is unchanged without it).
 */
export function chunkText(raw, maxLen = 120, { phraseChunking = false, clauseMin = CLAUSE_MIN } = {}) {
  const text = String(raw ?? '').normalize('NFC').replace(/\r\n?/g, '\n').replace(/\u0000/g, '').trim();
  if (!text) return [];
  const out = [];
  let sent = 0;
  const paras = text.split(/\n+/).map((p) => p.trim()).filter(Boolean);
  paras.forEach((para, pi) => {
    const sentences = para.split(/(?<=[.!?。！？…~])\s+/u).map((s) => s.trim()).filter(Boolean);
    const pieces = []; // [text, gapMs, kind, sent]
    for (const s of sentences) {
      const q = /[?!？！]$/.test(s);
      const endGap = q ? 260 : 220, endKind = q ? 'question' : 'sentence';
      if (s.length <= maxLen) {
        if (phraseChunking) for (const [t, k] of phrasePieces(s, clauseMin)) pieces.push(k === 'last' ? [t, endGap, endKind, sent] : [t, k === 'comma' ? 140 : 60, k, sent]);
        else pieces.push([s, endGap, endKind, sent]);
        sent++; continue;
      }
      let rest = s;
      while (rest.length > maxLen) {
        const win = rest.slice(0, maxLen);
        let cut = Math.max(win.lastIndexOf(','), win.lastIndexOf('，'), win.lastIndexOf('、'));
        let gap = 140; // comma split → short breath
        if (cut < maxLen * 0.4) { cut = win.lastIndexOf(' '); gap = 60; }
        if (cut < maxLen * 0.4) { cut = maxLen - 1; gap = 30; }
        pieces.push([rest.slice(0, cut + 1).trim(), gap, gap === 140 ? 'comma' : 'split', sent]);
        rest = rest.slice(cut + 1).trim();
      }
      if (rest) pieces.push([rest, endGap, endKind, sent]);
      sent++;
    }
    // merge very short pieces (e.g. "네." "아!") into the next one when it fits (the model then
    // renders the pause itself from the punctuation)
    const merged = [];
    for (const p of pieces) {
      const last = merged[merged.length - 1];
      if (last && last[0].length < 10 && last[0].length + 1 + p[0].length <= maxLen) merged[merged.length - 1] = [`${last[0]} ${p[0]}`, p[1], p[2], p[3]];
      else merged.push([...p]);
    }
    merged.forEach(([m, gap, kind, si], i) => {
      const lastOfPara = i === merged.length - 1;
      out.push({ text: m, gapMs: lastOfPara ? (pi === paras.length - 1 ? 0 : 450) : gap, kind: lastOfPara ? (pi === paras.length - 1 ? 'end' : 'para') : kind, sent: si });
    });
  });
  return out;
}

/** Deterministic PRNG (mulberry32) for prosody jitter. */
function mulberry32(a) {
  return () => {
    a = (a + 0x6D2B79F5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

// persona pause targets (ms at speed 1, before pauseScale); speech-trim tails add ~90 ms on top.
// Tuned toward measured norms: commas 150–300 ms, sentence ends 400–800 ms in narration (scaled per persona).
const PROSODY_GAP = { comma: 190, clause: 120, split: 60, sentence: 400, question: 440, para: 700, end: 0 };

/**
 * Timing plan for chunks: [{ text, gapMs, speedMul, breath }]. Without prosody it reproduces the legacy plan
 * (gapMs unchanged, speedMul 1, no breaths). seed: 32-bit int (engine: fnv1a(`${voiceKey}|${text}`)).
 */
export function planProsody(chunks, prosodyIn, seed) {
  const P = normalizeProsody(prosodyIn);
  if (!P) return chunks.map((c) => ({ text: c.text, gapMs: c.gapMs, speedMul: 1, breath: false }));
  const rnd = mulberry32(seed >>> 0);
  const sentLen = {}, sentCount = {};
  for (const c of chunks) { sentLen[c.sent] = (sentLen[c.sent] || 0) + c.text.length; sentCount[c.sent] = (sentCount[c.sent] || 0) + 1; }
  let curSent = -1, sentMul = 1;
  return chunks.map((c, i) => {
    if (c.sent !== curSent) { curSent = c.sent; sentMul = 1 + P.speedJitter * (2 * rnd() - 1); }
    const r = rnd();
    const base = PROSODY_GAP[c.kind] ?? c.gapMs;
    const gapMs = c.kind === 'end' ? 0 : base * P.pauseScale * (1 + P.pauseJitter * (2 * r - 1));
    const lastOfSent = i === chunks.length - 1 || chunks[i + 1].sent !== c.sent;
    const speedMul = sentMul * (lastOfSent && sentCount[c.sent] > 1 ? 1 - P.finalLengthening : 1);
    const firstOfSent = i > 0 && chunks[i - 1].sent !== c.sent;
    const breath = P.breath > 0 && firstOfSent && sentLen[c.sent] >= 20;
    const text = P.questionLift ? c.text : c.text.replace(/[?？]/g, '.');
    return { text, gapMs, speedMul, breath };
  });
}

/**
 * Pronunciation hints (supertonic engine only, applied after normalizeKo): text respellings for misreads that the
 * casting ASR pass confirmed on real renders. Keep it small and evidence-based — each entry lists the case it fixes.
 * [pattern, replacement, note]
 */
export const PRON_HINTS = Object.freeze([]);

export function applyPronHints(text) {
  let t = String(text ?? '');
  for (const [re, rep] of PRON_HINTS) t = t.replace(re, rep);
  return t;
}

// ───────────────────────── age texture (spec.texture; pure, mirrored in the casting renderer) ─────────────────────────
// Older voices: Korean norms show more jitter/shimmer and lower HNR with age (men 37 y vs 68 y: jitter 0.87 → 1.53 %,
// shimmer 3.5 → 4.2 %, Park & Park 2023 PSS 15(4)). Measured on the renders: aspiration noise moved the perceived-age model
// +2–4 years for −0.05..−0.1 UTMOS; shimmer-style random AM cost −0.4..−0.6 UTMOS, so it is not offered.
//   tremor   0–0.4   slow (≈5 Hz, drifting) F0 wobble depth in semitones, with a tiny coupled level wobble
//   breathy  0–0.3   aspiration noise that follows the 1.8–6.5 kHz speech envelope (breathier, older voice)
export function normalizeTexture(t) {
  if (!t || typeof t !== 'object') return undefined;
  return { tremor: num(t.tremor, 0, 0, 0.4), breathy: num(t.breathy, 0, 0, 0.3) };
}

/** One-pole smoothed (×2) seeded noise, unit RMS. */
function smoothNoise(n, sr, fc, rnd) {
  const x = new Float64Array(n);
  for (let i = 0; i < n; i++) x[i] = 2 * rnd() - 1;
  const a = Math.exp(-2 * Math.PI * fc / sr);
  for (let pass = 0; pass < 2; pass++) { let y = 0; for (let i = 0; i < n; i++) { y = (1 - a) * x[i] + a * y; x[i] = y; } }
  let e = 0; for (let i = 0; i < n; i++) e += x[i] * x[i];
  const g = 1 / (Math.sqrt(e / (n || 1)) || 1);
  for (let i = 0; i < n; i++) x[i] *= g;
  return x;
}

/** spec.texture → new Float32Array (same length). Deterministic (seeded by length). */
export function ageTexture(pcm, sr, tex) {
  const T = normalizeTexture(tex);
  const n = pcm.length;
  if (!T || n < 64 || (T.tremor <= 0 && T.breathy <= 0)) return pcm;
  const rnd = mulberry32((Math.imul(n, 2654435761) ^ 0x5bd1e995) >>> 0);
  const x = Float64Array.from(pcm);
  let y = x;
  if (T.tremor > 0) {
    const K = Math.floor(n / 64) + 2, csr = sr / 64;
    const dr = smoothNoise(K, csr, 0.5, rnd), da = smoothNoise(K, csr, 0.7, rnd);
    const lerp = (a, i) => { const p = i / 64, k = Math.floor(p), f = p - k; return a[k] + (a[k + 1] - a[k]) * f; };
    const delay = new Float64Array(n), am = new Float64Array(n);
    let ph = 0;
    for (let i = 0; i < n; i++) {
      const rate = 5.2 * (1 + 0.12 * lerp(dr, i));
      ph += 2 * Math.PI * rate / sr;
      const depth = Math.max(0, T.tremor * (1 + 0.35 * lerp(da, i)));
      const dev = 2 ** (depth / 12) - 1;
      delay[i] = dev / (2 * Math.PI * rate) * Math.sin(ph) * sr;
      am[i] = 1 + 1.4 * dev * Math.sin(ph + 0.6);
    }
    y = new Float64Array(n);
    // cubic (Catmull-Rom) read at i - delay: the delay is a zero-mean wobble (offline buffer, so reading ~1 ms ahead is
    // fine) — no added latency, the clip tail is kept
    for (let i = 0; i < n; i++) {
      let p = i - delay[i]; if (p < 0) p = 0; if (p > n - 1) p = n - 1;
      const k = Math.floor(p), f = p - k;
      const y0 = k - 1 >= 0 ? x[k - 1] : 0, y1 = x[k], y2 = k + 1 < n ? x[k + 1] : 0, y3 = k + 2 < n ? x[k + 2] : 0;
      const c1 = 0.5 * (y2 - y0), c2 = y0 - 2.5 * y1 + 2 * y2 - 0.5 * y3, c3 = 0.5 * (y3 - y0) + 1.5 * (y1 - y2);
      y[i] = ((((c3 * f + c2) * f + c1) * f + y1)) * am[i];
    }
  }
  if (T.breathy > 0) {
    const hf = biq64(biq64(x, rbj('highpass', 1800, sr)), rbj('lowpass', 6500, sr));
    const a = Math.exp(-1 / (0.012 * sr));
    const nz0 = new Float64Array(n);
    for (let i = 0; i < n; i++) nz0[i] = 2 * rnd() - 1;
    const nz = biq64(biq64(nz0, rbj('highpass', 1200, sr)), rbj('lowpass', 8000, sr));
    let e = 0; for (let i = 0; i < n; i++) e += nz[i] * nz[i];
    const g = T.breathy * 1.6 / (Math.sqrt(e / n) || 1);
    let env = 0;
    for (let i = 0; i < n; i++) { env = (1 - a) * Math.abs(hf[i]) + a * env; y[i] += g * env * nz[i]; }
  }
  const out = new Float32Array(n);
  for (let i = 0; i < n; i++) out[i] = y[i];
  return out;
}

/** Soft inhale: band-limited seeded noise with a rise/fall envelope, RMS = rms.
 *  e5: darker band (300 Hz–3.5 kHz, soft 1.3 kHz bump) — the old 500 Hz–5 kHz band with a +6 dB 1.8 kHz peak was heard
 *  as a "scratchy/static inhale" in the blind listening review; mouth inhales sit mostly below ~3 kHz. */
export function breathNoise(sr, ms, rms, seed) {
  const n = Math.max(0, Math.round(sr * ms / 1000));
  if (!n) return new Float32Array(0);
  const rnd = mulberry32(seed >>> 0);
  let x = new Float64Array(n);
  for (let i = 0; i < n; i++) x[i] = 2 * rnd() - 1;
  x = biq64(x, rbj('highpass', 300, sr));
  x = biq64(x, rbj('peaking', 1300, sr, 0.7, 4));
  x = biq64(x, rbj('lowpass', 3500, sr));
  x = biq64(x, rbj('highshelf', 5000, sr, undefined, -12));
  const att = Math.round(n * 0.65);
  let e = 0;
  for (let i = 0; i < n; i++) {
    const env = i < att ? 0.5 - 0.5 * Math.cos(Math.PI * i / att) : 0.5 + 0.5 * Math.cos(Math.PI * (i - att) / (n - att));
    x[i] *= env; e += x[i] * x[i];
  }
  const g = rms / Math.sqrt(e / n || 1);
  const out = new Float32Array(n);
  for (let i = 0; i < n; i++) out[i] = x[i] * g;
  return out;
}

// ───────────────────────── Web Audio graph ─────────────────────────

function impulse(ctx, seconds, decay, seed = 7) {
  const len = Math.max(1, Math.round(ctx.sampleRate * seconds));
  const buf = ctx.createBuffer(1, len, ctx.sampleRate);
  const d = buf.getChannelData(0);
  let s = seed;
  const rnd = () => { s = (s * 1664525 + 1013904223) >>> 0; return s / 2147483648 - 1; };
  const pre = Math.round(ctx.sampleRate * 0.012); // 12 ms pre-delay
  for (let i = pre; i < len; i++) {
    const t = (i - pre) / len;
    d[i] = rnd() * Math.pow(1 - t, decay) * Math.exp(-3 * t);
  }
  // soften highs a bit (one-pole)
  let y = 0;
  for (let i = 0; i < len; i++) { y += 0.45 * (d[i] - y); d[i] = y; }
  let e = 0; for (let i = 0; i < len; i++) e += d[i] * d[i];
  const g = 1 / Math.sqrt(e || 1);
  for (let i = 0; i < len; i++) d[i] *= g;
  return buf;
}

function needsGraph(fx) {
  return fx.telephone || fx.radio || fx.robot || fx.whisper || fx.warmth !== 0 || fx.brightness !== 0 ||
    fx.vibrato > 0 || fx.tremolo > 0 || fx.chorus > 0 || fx.reverb > 0 || fx.echo > 0;
}

async function renderGraph(pcm, sr, fx) {
  const Ctx = globalThis.OfflineAudioContext || globalThis.webkitOfflineAudioContext;
  if (!Ctx) { console.warn('[effects] OfflineAudioContext unavailable — node effects skipped'); return pcm; }
  const whisperAir = fx.whisper && fx.reverb === 0;
  const tailSec = fx.reverb > 0 ? 1.2 + 1.6 * fx.reverb : fx.echo > 0 ? 1.1 : whisperAir ? 0.35 : fx.robot ? 0.05 : 0.08;
  const length = pcm.length + Math.round(tailSec * sr);
  const ctx = new Ctx(1, length, sr);
  const buf = ctx.createBuffer(1, pcm.length, sr);
  buf.getChannelData(0).set(pcm);
  const src = ctx.createBufferSource();
  src.buffer = buf;
  let node = src;
  const chain = (n) => { node.connect(n); node = n; return n; };
  const biq = (type, freq, q, gain) => {
    const f = ctx.createBiquadFilter(); f.type = type; f.frequency.value = freq;
    if (q !== undefined) f.Q.value = q; if (gain !== undefined) f.gain.value = gain; return chain(f);
  };
  const comp = (thresholdDb, ratio, attack, release, knee = 6) => {
    const c = ctx.createDynamicsCompressor();
    c.threshold.value = thresholdDb; c.ratio.value = ratio; c.attack.value = attack; c.release.value = release; c.knee.value = knee;
    return chain(c);
  };
  const gain = (g) => { const n = ctx.createGain(); n.gain.value = g; return chain(n); };

  // 1) character
  if (fx.robot) {
    // metallic comb (7 ms / 13 ms) + slow flanger, like the desktop chain
    const dry = ctx.createGain(); dry.gain.value = 0.8;
    const out = ctx.createGain();
    node.connect(dry); dry.connect(out);
    for (const [ms, g] of [[7, 0.45], [13, 0.3]]) {
      const d = ctx.createDelay(0.05); d.delayTime.value = ms / 1000;
      const gg = ctx.createGain(); gg.gain.value = g;
      node.connect(d); d.connect(gg); gg.connect(out);
    }
    const fl = ctx.createDelay(0.02); fl.delayTime.value = 0.0015;
    const lfo = ctx.createOscillator(); lfo.frequency.value = 0.4;
    const depth = ctx.createGain(); depth.gain.value = 0.0012;
    lfo.connect(depth); depth.connect(fl.delayTime); lfo.start(0);
    const flg = ctx.createGain(); flg.gain.value = 0.35;
    out.connect(fl); fl.connect(flg);
    const mix = ctx.createGain();
    out.connect(mix); flg.connect(mix);
    node = mix;
  }
  if (fx.whisper) { biq('highpass', 450, 0.707); biq('highpass', 450, 0.707); biq('highshelf', 3000, undefined, 5); }
  if (fx.telephone) {
    biq('highpass', 300, 0.707); biq('highpass', 300, 0.707); biq('lowpass', 3400, 0.707); biq('lowpass', 3400, 0.707);
    comp(-18, 4, 0.005, 0.06); gain(1.5);
  }
  if (fx.radio) {
    biq('bandpass', 1600, 0.65); biq('highpass', 350, 0.707); biq('lowpass', 3200, 0.707);
    comp(-24, 8, 0.005, 0.08); gain(2.5);
    const ws = ctx.createWaveShaper();
    const curve = new Float32Array(2048);
    for (let i = 0; i < curve.length; i++) { const x = (i / (curve.length - 1)) * 2 - 1; curve[i] = Math.tanh(2 * x) / Math.tanh(2); }
    ws.curve = curve; ws.oversample = '2x'; chain(ws); gain(0.7);
  }
  // 2) tone
  if (fx.warmth !== 0) biq('lowshelf', 200, undefined, fx.warmth);
  if (fx.brightness !== 0) biq('highshelf', 4000, undefined, fx.brightness);
  // 3) modulation
  if (fx.vibrato > 0) {
    const d = ctx.createDelay(0.05); d.delayTime.value = 0.006;
    const lfo = ctx.createOscillator(); lfo.frequency.value = 5.5;
    const amt = ctx.createGain(); amt.gain.value = (0.08 + 0.62 * fx.vibrato) * 0.0016; // ±0.1..1.4 semitone
    lfo.connect(amt); amt.connect(d.delayTime); lfo.start(0);
    chain(d);
  }
  if (fx.tremolo > 0) {
    const depth = 0.08 + 0.62 * fx.tremolo;
    const g = ctx.createGain(); g.gain.value = 1 - depth / 2;
    const lfo = ctx.createOscillator(); lfo.frequency.value = 5;
    const amt = ctx.createGain(); amt.gain.value = depth / 2;
    lfo.connect(amt); amt.connect(g.gain); lfo.start(0);
    chain(g);
  }
  if (fx.chorus > 0) {
    const c = fx.chorus;
    const mix = ctx.createGain();
    const dry = ctx.createGain(); dry.gain.value = 0.7;
    node.connect(dry); dry.connect(mix);
    for (const [ms, lvl, rate, dep] of [[45, 0.5, 0.25, 2], [55, 0.4, 0.4, 2.3], [35, 0.35, 0.3, 1.3]]) {
      const d = ctx.createDelay(0.1); d.delayTime.value = ms / 1000;
      const lfo = ctx.createOscillator(); lfo.frequency.value = rate;
      const a = ctx.createGain(); a.gain.value = dep / 1000;
      lfo.connect(a); a.connect(d.delayTime); lfo.start(0);
      const g = ctx.createGain(); g.gain.value = lvl * c;
      node.connect(d); d.connect(g); g.connect(mix);
    }
    node = mix;
  }
  // 4) space
  if (fx.reverb > 0 || whisperAir) {
    const r = fx.reverb > 0 ? fx.reverb : 0.15;
    const conv = ctx.createConvolver();
    conv.normalize = false;
    conv.buffer = impulse(ctx, 0.6 + 1.6 * r, 1.5 + 2 * (1 - r));
    const wet = ctx.createGain(); wet.gain.value = 0.55 * r;
    const dry = ctx.createGain(); dry.gain.value = 1 - 0.3 * r;
    const mix = ctx.createGain();
    node.connect(dry); dry.connect(mix);
    node.connect(conv); conv.connect(wet); wet.connect(mix);
    node = mix;
  }
  if (fx.echo > 0) {
    const e = fx.echo;
    const mix = ctx.createGain();
    node.connect(mix);
    for (const [ms, g] of [[350, 0.5 * e], [700, 0.28 * e]]) {
      const d = ctx.createDelay(1.0); d.delayTime.value = ms / 1000;
      const gg = ctx.createGain(); gg.gain.value = g;
      node.connect(d); d.connect(gg); gg.connect(mix);
    }
    node = mix;
  }
  node.connect(ctx.destination);
  src.start(0);
  const rendered = await ctx.startRendering();
  const out = rendered.getChannelData(0);
  // trim the tail back to where it falls below -65 dB of peak (keep ≥ original length)
  const pk = peak(out);
  const th = pk * 10 ** (-65 / 20);
  let end = out.length;
  while (end > pcm.length && Math.abs(out[end - 1]) < th) end--;
  return out.slice(0, Math.min(out.length, end + Math.round(sr * 0.02)));
}

/**
 * Apply a VoiceSpec to raw PCM.
 * @param {Float32Array} pcm      mono PCM at sampleRate
 * @param {number} sampleRate
 * @param {object} specIn         VoiceSpec (normalised inside)
 * @param {object} [opt]
 * @param {number} [opt.residualTempo=1]  extra tempo factor the backend could not apply (WSOLA)
 * @param {boolean} [opt.normalize=true]  loudness-normalise (-16 LUFS with polish, -18 without) before volume
 * @param {boolean} [opt.polishAllowed=true]  false skips the polish stage regardless of spec (e.g. already-mastered cloud audio)
 * @returns {Promise<Float32Array>}  processed PCM at the same sampleRate
 */
// ───────────────────────── room tone ─────────────────────────
// Real recordings never drop to digital zero between sentences; a faint, dark room noise under the whole clip makes
// pauses sound like a quiet room instead of a mute switch. Pink noise, 90 Hz high-pass, 2-pole ~1.8 kHz low-pass, deterministic.
// Level/colour from a blind A/B (Gemini): -64 dBFS at 3.5 kHz read as hiss in long pauses → 6 dB lower and darker.
export const ROOM_TONE_DB = -72; // RMS dBFS (speech at -16 LUFS → ~54 dB under the voice); round 2 blind A/B: preferred, trim 2 dB for long pauses
export function roomTone(n, sampleRate, seed = 1, db = ROOM_TONE_DB) {
  const out = new Float32Array(Math.max(0, n));
  if (!out.length) return out;
  let s = (seed >>> 0) || 1;
  let b0 = 0, b1 = 0, b2 = 0, b3 = 0, b4 = 0, b5 = 0, b6 = 0;
  const hpA = Math.exp(-2 * Math.PI * 90 / sampleRate), lpA = Math.exp(-2 * Math.PI * 1800 / sampleRate);
  let hpX = 0, hpY = 0, lp = 0, lp2 = 0, e = 0;
  for (let i = 0; i < out.length; i++) {
    s ^= s << 13; s ^= s >>> 17; s ^= s << 5;
    const w = ((s >>> 0) / 4294967296) * 2 - 1;
    b0 = 0.99886 * b0 + w * 0.0555179; b1 = 0.99332 * b1 + w * 0.0750759; b2 = 0.969 * b2 + w * 0.153852;
    b3 = 0.8665 * b3 + w * 0.3104856; b4 = 0.55 * b4 + w * 0.5329522; b5 = -0.7616 * b5 - w * 0.016898;
    const pink = b0 + b1 + b2 + b3 + b4 + b5 + b6 + w * 0.5362; b6 = w * 0.115926;
    hpY = hpA * (hpY + pink - hpX); hpX = pink;
    lp = (1 - lpA) * hpY + lpA * lp;
    lp2 = (1 - lpA) * lp + lpA * lp2;
    out[i] = lp2; e += lp2 * lp2;
  }
  const g = 10 ** (db / 20) / Math.sqrt(e / out.length || 1);
  for (let i = 0; i < out.length; i++) out[i] *= g;
  return out;
}

export async function applySpec(pcm, sampleRate, specIn, { residualTempo = 1, normalize = true, polishAllowed = true } = {}) {
  const spec = normalizeSpec(specIn);
  const fx = spec.effects;
  let x = pcm;
  if (Math.abs(residualTempo - 1) > 0.01) x = timeStretch(x, sampleRate, residualTempo);
  const ratio = pitchRatio(spec);
  if (Math.abs(ratio - 1) > 1e-4) x = spec.formant ? formantShift(x, ratio, sampleRate) : resampleBy(x, ratio);
  if (spec.texture) x = ageTexture(x, sampleRate, spec.texture);
  if (fx.robot) x = robotize(x, sampleRate);
  if (fx.whisper) x = whisperize(x, sampleRate);
  if (needsGraph(fx)) x = await renderGraph(x, sampleRate, fx);
  const polish = fx.polish && polishAllowed;
  if (polish) x = polishChain(x, sampleRate, POLISH, { pitch: spec.pitch });
  else if (x === pcm) x = pcm.slice();
  if (normalize) normalizeLoudness(x, sampleRate, polish ? -16 : -18);
  if (polish && normalize && fx.roomTone && !fx.whisper) {
    const tone = roomTone(x.length, sampleRate, (x.length * 2654435761) >>> 0);
    for (let i = 0; i < x.length; i++) x[i] += tone[i];
  }
  const vol = spec.volume * (fx.whisper ? 0.55 : 1);
  if (Math.abs(vol - 1) > 1e-3) for (let i = 0; i < x.length; i++) x[i] *= vol;
  limit(x, sampleRate, { ceiling: 0.95 });
  fadeEdges(x, sampleRate, 4); // click-free joins between lines/segments
  return x;
}
