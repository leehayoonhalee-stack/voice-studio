// sing/vocal.js — speech-to-singing for the in-app engine.
//
//   analyzeLine(pcm, sr, syllables) → analysis (F0, voicing, pitch marks, syllable segments)
//   renderPhrase(analysis, notes, song, out, opts) — TD-PSOLA resynthesis into the song-length vocal buffer:
//     • F0 replaced by the melody (portamento ≈60 ms, delayed vibrato on long notes, slight drift, onset scoop)
//     • per syllable: consonant + CV/VC transitions keep their length, only the stable vowel part is stretched
//     • the vowel onset of every syllable lands on its note start
//   PSOLA moves pitch by re-spacing two-period grains taken at glottal-pulse marks, so the spectral envelope
//   (formants = the voice's timbre) is preserved; no formant shift is applied.
//
// Segmentation: the syllable count of the line is known, so boundaries are found by dynamic programming over
// boundary evidence (energy dips, voicing offsets, spectral change, weighted by each syllable's onset type)
// plus a duration prior from the syllable's phonemes.

import { decimate, frameDb, yin, cleanF0, spectralFlux, hann, median, rng, midiToHz, clamp } from './dsp.js';

const HOP = 0.005; // analysis frame hop (s)

/** Tunables (globalThis.__singTuning overrides them for A/B tests). */
// Chosen by A/B with per-phrase Whisper CER (see report): a wide linear vowel stretch is the most intelligible;
// ping-pong looping re-articulates the glide ("야야야") and is off.
const TUNING = { inMax: 4, inFrac: 0.15, outMax: 5, outFrac: 0.15, codaKeep: 0.72, pingpong: false, passRate: 1.25, jitter: false };
const tuning = () => (globalThis.__singTuning ? { ...TUNING, ...globalThis.__singTuning } : TUNING);

// ───────────────────────── analysis ─────────────────────────

export function analyzeLine(pcm, sr, syllables) {
  const dec = 4;
  const x11 = decimate(pcm, sr, dec);
  const sr11 = sr / dec;
  const db = frameDb(x11, sr11, HOP, 0.02);
  const { f0, ap } = yin(x11, sr11, { hop: HOP, fmin: 65, fmax: 650 });
  const nF = db.length;
  let maxDb = -120;
  for (let i = 0; i < nF; i++) if (db[i] > maxDb) maxDb = db[i];
  for (let i = 0; i < nF; i++) if (db[i] < maxDb - 38) f0[i] = 0;
  cleanF0(f0);
  const flux = spectralFlux(x11, sr11, HOP);
  const voiced = new Uint8Array(nF);
  for (let i = 0; i < nF; i++) voiced[i] = f0[i] > 0 ? 1 : 0;
  const speakF0 = median([...f0].filter((v) => v > 0));
  const marks = pitchMarks(pcm, sr, f0, voiced);
  const segs = segmentSyllables({ db, voiced, flux, maxDb, nF }, syllables);
  return { sr, pcm, f0, voiced, db, maxDb, marks, segs, speakF0, nF };
}

/** Glottal-ish pitch marks: [{ pos (sample), period (samples), voiced }] covering the whole signal. */
function pitchMarks(x, sr, f0, voiced) {
  // low-passed copy for robust, phase-consistent peak picking
  const lp = new Float32Array(x.length);
  { const a = Math.exp((-2 * Math.PI * 900) / sr); let y = 0, y2 = 0; for (let i = 0; i < x.length; i++) { y = (1 - a) * x[i] + a * y; y2 = (1 - a) * y + a * y2; lp[i] = y2; } }
  // polarity: use the side with larger peaks
  let pos = 0, neg = 0;
  for (let i = 0; i < lp.length; i += 4) { if (lp[i] > pos) pos = lp[i]; if (-lp[i] > neg) neg = -lp[i]; }
  const sgn = pos >= neg ? 1 : -1;
  const f0At = (s) => { const f = Math.floor(s / (sr * HOP)); return f >= 0 && f < f0.length ? f0[f] : 0; };
  const vAt = (s) => { const f = Math.floor(s / (sr * HOP)); return f >= 0 && f < voiced.length ? voiced[f] : 0; };
  const marks = [];
  const uvStep = Math.round(sr * 0.005);
  let s = 0;
  while (s < x.length) {
    if (!vAt(s)) { marks.push({ pos: s, period: uvStep, voiced: 0 }); s += uvStep; continue; }
    // start of a voiced run: strongest peak within the first period
    let T = sr / (f0At(s) || 150);
    let best = s, bv = -Infinity;
    for (let i = s; i < Math.min(x.length, s + T); i++) if (sgn * lp[i] > bv) { bv = sgn * lp[i]; best = i; }
    let m = best;
    while (m < x.length && vAt(m)) {
      T = sr / (f0At(m) || f0At(m - T) || 150);
      marks.push({ pos: m, period: Math.round(T), voiced: 1 });
      const lo = Math.round(m + 0.7 * T), hi = Math.round(m + 1.3 * T);
      if (hi >= x.length) break;
      let nb = -1, nv = -Infinity;
      let amp = 1e-6;
      for (let i = lo; i <= hi; i++) amp = Math.max(amp, Math.abs(lp[i]));
      for (let i = lo; i <= hi; i++) {
        const score = (sgn * lp[i]) / amp - 0.6 * Math.abs(i - (m + T)) / T;
        if (score > nv) { nv = score; nb = i; }
      }
      m = nb;
    }
    s = Math.max(m + 1, s + 1);
    // skip to the end of this voiced run
    while (s < x.length && vAt(s)) s += uvStep;
  }
  marks.sort((a, b) => a.pos - b.pos);
  // drop marks that are too close (overlap between run ends and unvoiced fill)
  const out = [];
  for (const mk of marks) { const last = out[out.length - 1]; if (!last || mk.pos - last.pos >= Math.min(last.period, mk.period) * 0.5) out.push(mk); }
  return out;
}

const SYL_W = { none: 0, sonorant: 0.2, stop: 0.25, fric: 0.38 };

/** DP syllable segmentation → [{ b, v0, vs, ve, v1, e }] in frames (b..e = syllable span, v0..v1 vowel core). */
function segmentSyllables({ db, voiced, flux, maxDb, nF }, syl) {
  const N = syl.length;
  if (!N) return [];
  // active span
  let A = 0, B = nF - 1;
  while (A < nF && db[A] < maxDb - 40) A++;
  while (B > A && db[B] < maxDb - 40) B--;
  B += 1;
  // evidence curves
  const dip = new Float32Array(nF), vOff = new Float32Array(nF), fl = new Float32Array(nF);
  let fmax = 1e-6;
  for (let i = 0; i < nF; i++) fmax = Math.max(fmax, flux[i]);
  for (let i = 0; i < nF; i++) {
    let m = -120;
    for (let k = Math.max(0, i - 14); k <= Math.min(nF - 1, i + 14); k++) m = Math.max(m, db[k]);
    dip[i] = clamp((m - db[i]) / 14, 0, 1);
    let before = 0, after = 0;
    for (let k = 1; k <= 4; k++) { before += voiced[i - k] || 0; after += voiced[i + k - 1] || 0; }
    vOff[i] = clamp((before - after) / 4, 0, 1) + 0.6 * clamp((after - before) / 4, 0, 1) * 0.5;
    fl[i] = flux[i] / fmax;
  }
  // syllable weights (duration prior)
  const w = syl.map((s, i) => {
    let v = 1 + (SYL_W[s.onset] || 0) + (s.coda && !s.liaison ? 0.3 : 0) + (s.diph ? 0.15 : 0);
    if (s.wordEnd) v *= 1.12;
    if (i === N - 1) v *= 1.45;
    return v;
  });
  const W = w.reduce((a, b) => a + b, 0);
  const span = B - A;
  const exp = w.map((v) => (span * v) / W);
  const score = (k, t) => { // boundary before syllable k at frame t
    const o = syl[k].onset;
    const sil = db[t] < maxDb - 40 ? 0.4 : 0;
    if (o === 'fric' || o === 'stop') return 1.1 * vOff[t] + 0.7 * dip[t] + 0.3 * fl[t] + sil;
    if (o === 'sonorant') return 1.0 * dip[t] + 0.35 * fl[t] + 0.2 * vOff[t] + sil;
    return 0.8 * fl[t] + 0.45 * dip[t] + 0.2 * vOff[t] + sil;
  };
  const voicedCount = new Int32Array(nF + 1);
  for (let i = 0; i < nF; i++) voicedCount[i + 1] = voicedCount[i] + voiced[i];
  const segCost = (k, a, b) => {
    const len = b - a;
    const r = Math.log(len / exp[k]);
    let c = 1.3 * r * r;
    if (voicedCount[b] - voicedCount[a] < 3) c += 2.5;
    return c;
  };
  const minLen = 8;
  if (N === 1 || span < N * minLen) {
    // degenerate: proportional split
    const out = []; let t = A;
    for (let k = 0; k < N; k++) { const e = k === N - 1 ? B : Math.round(t + exp[k]); out.push(coreOf(t, e)); t = e; }
    return out;
  }
  // D[k][t]: best value with boundary k (start of syllable k) at frame t; k = 1..N-1
  const NEG = -1e9;
  const D = Array.from({ length: N }, () => new Float64Array(nF + 1).fill(NEG));
  const P = Array.from({ length: N }, () => new Int32Array(nF + 1).fill(-1));
  D[0][A] = 0;
  for (let k = 1; k < N; k++) {
    const lo = Math.max(minLen, Math.floor(exp[k - 1] * 0.3)), hi = Math.ceil(exp[k - 1] * 2.8) + minLen;
    for (let t = A + k * minLen; t <= B - (N - k) * minLen; t++) {
      const sc = score(k, t);
      let best = NEG, arg = -1;
      for (let len = lo; len <= hi; len++) {
        const p = t - len;
        if (p < A) break;
        const prev = D[k - 1][p];
        if (prev <= NEG) continue;
        const v = prev - segCost(k - 1, p, t);
        if (v > best) { best = v; arg = p; }
      }
      if (arg >= 0) { D[k][t] = best + sc; P[k][t] = arg; }
    }
  }
  // close with the final segment
  let bestEnd = NEG, argEnd = -1;
  for (let t = A; t <= B - minLen; t++) {
    if (D[N - 1][t] <= NEG) continue;
    const v = D[N - 1][t] - segCost(N - 1, t, B);
    if (v > bestEnd) { bestEnd = v; argEnd = t; }
  }
  if (argEnd < 0) {
    const out = []; let t = A;
    for (let k = 0; k < N; k++) { const e = k === N - 1 ? B : Math.round(t + exp[k]); out.push(coreOf(t, e)); t = e; }
    return out;
  }
  const bounds = new Array(N + 1);
  bounds[N] = B; bounds[N - 1] = argEnd;
  for (let k = N - 1; k >= 1; k--) bounds[k - 1] = P[k][bounds[k]];
  bounds[0] = A;
  return syl.map((s, k) => coreOf(bounds[k], bounds[k + 1], s));

  function coreOf(b, e, s = {}) {
    let segMax = -120;
    for (let i = b; i < e; i++) segMax = Math.max(segMax, db[i]);
    let v0 = -1, v1 = -1;
    for (let i = b; i < e; i++) if (voiced[i] && db[i] >= segMax - 9) { if (v0 < 0) v0 = i; v1 = i + 1; }
    if (v0 < 0) { v0 = Math.round(b + (e - b) * 0.3); v1 = Math.round(b + (e - b) * 0.8); }
    const core = v1 - v0;
    const T = tuning();
    let vs = v0 + Math.min(T.inMax, Math.round(core * T.inFrac));
    let ve = v1 - Math.min(T.outMax, Math.round(core * T.outFrac));
    if (s.coda && !s.liaison) ve = Math.min(ve, v0 + Math.round(core * T.codaKeep)); // keep the closing consonant out
    if (ve - vs < 2) { const m = Math.round((v0 + v1) / 2); vs = m - 1; ve = m + 1; }
    // trim silent edges (pauses between words), keep up to 60 ms of closure before the onset
    let bb = b; while (bb < v0 && db[bb] < maxDb - 40) bb++;
    bb = Math.max(b, bb - 12);
    let ee = e; while (ee > v1 && db[ee - 1] < maxDb - 40) ee--;
    return { b: bb, v0, vs, ve, v1, e: Math.max(ee, v1) };
  }
}

// ───────────────────────── pitch / time plan ─────────────────────────

/**
 * Build the synthesis plan for one phrase.
 * notes: [{ midi, startSec, durSec }] (one per syllable); returns { segs:[{s0,s1,a0,a1,stretch}], f0Cents (per 5 ms
 * from t0), t0, t1, gain } in seconds on the song timeline.
 */
export function planPhrase(an, notes, { seed = 1, vibrato = 1, legato = true, pitchNotes = null } = {}) {
  const rand = rng(seed);
  const fs = (fr) => fr * HOP; // frame → seconds (analysis)
  const segs = [];
  const N = Math.min(notes.length, an.segs.length);
  const S = new Array(N + 1);
  for (let i = 0; i < N; i++) {
    const g = an.segs[i];
    const onset = fs(g.v0 - g.b);
    const prevDur = i > 0 ? notes[i - 1].durSec : Infinity;
    S[i] = notes[i].startSec - Math.min(onset, prevDur * 0.45, 0.22);
  }
  const last = notes[N - 1];
  S[N] = last.startSec + last.durSec + 0.02;
  for (let i = 0; i < N; i++) {
    const g = an.segs[i];
    const preA = [fs(g.b), fs(g.vs)], midA = [fs(g.vs), fs(g.ve)], postA = [fs(g.ve), fs(g.e)];
    const pre = preA[1] - preA[0], mid = midA[1] - midA[0], post = postA[1] - postA[0];
    const avail = Math.max(0.02, S[i + 1] - S[i]);
    let kPre = 1, kPost = 1, midLen = avail - pre - post;
    if (midLen < mid * 0.6) {
      // fast note: compress everything (consonants down to 55 %)
      const keep = Math.max(0.55, Math.min(1, (avail - mid * 0.6) / Math.max(1e-3, pre + post)));
      kPre = kPost = keep;
      midLen = avail - (pre + post) * keep;
      if (midLen < 0.01) { const k = avail / (pre + mid + post); kPre = kPost = k; midLen = mid * k; }
    }
    let t = S[i];
    segs.push({ s0: t, s1: t + pre * kPre, a0: preA[0], a1: preA[1] }); t += pre * kPre;
    const stretch = midLen / Math.max(1e-3, mid);
    // long stretches: sweep the stable vowel back and forth (odd number of passes, ends at a1) at ≈ natural speed
    // instead of freezing on a few repeated grains
    const passes = tuning().pingpong && stretch > 1.6 ? Math.max(1, 2 * Math.round((stretch / tuning().passRate - 1) / 2) + 1) : 1;
    segs.push({ s0: t, s1: t + midLen, a0: midA[0], a1: midA[1], stretch, passes }); t += midLen;
    segs.push({ s0: t, s1: t + post * kPost, a0: postA[0], a1: postA[1] });
  }
  // target pitch curve (cents re MIDI 0) on a 5 ms grid
  const t0 = S[0] - 0.05, t1 = S[N] + 0.05;
  const n = Math.ceil((t1 - t0) / HOP) + 1;
  const step = new Float32Array(n);
  // pitch path: one note per syllable, or (cover mode) the finer original notes, so a syllable held over several
  // notes (melisma) still follows the melody
  const pn = pitchNotes && pitchNotes.length ? pitchNotes : notes.slice(0, N);
  const PN = pn.length;
  for (let k = 0; k < n; k++) {
    const t = t0 + k * HOP;
    let j = 0; while (j + 1 < PN && t >= pn[j + 1].startSec - 0.012) j++;
    step[k] = pn[j].midi * 100;
  }
  // portamento: smooth the steps with a ~60 ms raised-cosine kernel
  const K = 6; const ker = []; let ks = 0;
  for (let i = -K; i <= K; i++) { const v = 0.5 + 0.5 * Math.cos((Math.PI * i) / (K + 1)); ker.push(v); ks += v; }
  const cents = new Float32Array(n);
  for (let k = 0; k < n; k++) { let a = 0; for (let i = -K; i <= K; i++) a += ker[i + K] * step[clamp(k + i, 0, n - 1)]; cents[k] = a / ks; }
  // vibrato on long notes (delayed onset), onset scoop, release fall, slow drift
  const ph = rand() * 6.28, ph2 = rand() * 6.28;
  for (let j = 0; j < PN; j++) {
    const { startSec, durSec } = pn[j];
    const k0 = Math.round((startSec - t0) / HOP), k1 = Math.round((startSec + durSec - t0) / HOP);
    if (durSec >= 0.42 && vibrato > 0) {
      const delay = Math.min(0.32, durSec * 0.35), ramp = 0.22;
      const rate = 5.2 + rand() * 0.8, depth = (30 + rand() * 18) * vibrato;
      let phase = rand() * 6.28;
      for (let k = k0; k < k1 && k < n; k++) {
        const tt = (k - k0) * HOP;
        if (tt < delay) continue;
        const env = Math.min(1, (tt - delay) / ramp);
        phase += 2 * Math.PI * rate * HOP;
        cents[k] += depth * env * Math.sin(phase);
      }
    }
    const isPhraseStart = j === 0;
    if (isPhraseStart) for (let k = Math.max(0, k0 - 4); k < Math.min(n, k0 + 16); k++) { const x = (k - (k0 - 4)) / 20; cents[k] -= 55 * (1 - x) * (1 - x); }
  }
  // phrase-end release: small fall in the last 70 ms
  { const kEnd = Math.round((S[N] - t0) / HOP); for (let k = Math.max(0, kEnd - 14); k < Math.min(n, kEnd); k++) { const x = (k - (kEnd - 14)) / 14; cents[k] -= 35 * x * x; } }
  for (let k = 0; k < n; k++) { const t = k * HOP; cents[k] += 5 * Math.sin(2 * Math.PI * 0.7 * t + ph) + 3 * Math.sin(2 * Math.PI * 1.9 * t + ph2); }
  return { segs, cents, t0, t1, start: S[0], end: S[N] };
}

// ───────────────────────── TD-PSOLA synthesis ─────────────────────────

/**
 * Render a planned phrase into `out` (song-length Float32Array at sr). Returns { syllables:[{startMs,endMs}], f0Targets }.
 */
export function renderPhrase(an, plan, out, sr, { seed = 1, gainDb = 0 } = {}) {
  const rand = rng(seed + 101);
  const { pcm, marks } = an;
  const segs = plan.segs;
  const markPos = Int32Array.from(marks.map((m) => m.pos));
  const nearestMark = (a) => {
    let lo = 0, hi = markPos.length - 1;
    while (lo < hi) { const mid = (lo + hi) >> 1; if (markPos[mid] < a) lo = mid + 1; else hi = mid; }
    if (lo > 0 && Math.abs(markPos[lo - 1] - a) < Math.abs(markPos[lo] - a)) lo--;
    return lo;
  };
  // per-mark RMS for vowel levelling
  const markRms = new Float32Array(marks.length);
  for (let k = 0; k < marks.length; k++) {
    const { pos, period } = marks[k];
    let s = 0, c = 0;
    for (let i = Math.max(0, pos - period); i < Math.min(pcm.length, pos + period); i++) { s += pcm[i] * pcm[i]; c++; }
    markRms[k] = Math.sqrt(s / Math.max(1, c));
  }
  const s0 = Math.max(0, Math.floor(plan.segs[0].s0 * sr));
  const s1 = Math.min(out.length, Math.ceil(plan.segs[segs.length - 1].s1 * sr));
  const len = s1 - s0;
  if (len <= 0) return;
  const y = new Float32Array(len), wsum = new Float32Array(len);
  let si = 0;
  const mapA = (ts) => { // synthesis seconds → { a: analysis sample, seg }
    while (si < segs.length - 1 && ts >= segs[si].s1) si++;
    while (si > 0 && ts < segs[si].s0) si--;
    const g = segs[si];
    let r = g.s1 > g.s0 ? clamp((ts - g.s0) / (g.s1 - g.s0), 0, 1) : 0;
    if (g.passes > 1) { const u = r * g.passes, idx = Math.min(g.passes - 1, Math.floor(u)), f = u - idx; r = idx % 2 === 0 ? f : 1 - f; }
    return { a: (g.a0 + r * (g.a1 - g.a0)) * sr, seg: g };
  };
  const centsAt = (ts) => {
    const k = (ts - plan.t0) / HOP;
    const i = clamp(Math.floor(k), 0, plan.cents.length - 2), f = clamp(k - i, 0, 1);
    return plan.cents[i] * (1 - f) + plan.cents[i + 1] * f;
  };
  // level of stretched vowels → the mean RMS of their analysis region
  const levelCache = new Map();
  const levelOf = (g) => {
    if (levelCache.has(g)) return levelCache.get(g);
    const k0 = nearestMark(g.a0 * sr), k1 = nearestMark(g.a1 * sr);
    let s = 0, c = 0; for (let k = k0; k <= k1; k++) if (marks[k].voiced) { s += markRms[k]; c++; }
    const v = c ? s / c : 0; levelCache.set(g, v); return v;
  };
  let ts = s0;
  let lastK = -1;
  while (ts < s1) {
    const tsec = ts / sr;
    const { a, seg } = mapA(tsec);
    let k = nearestMark(a);
    const mk = marks[k];
    let Ps, half;
    if (mk.voiced) {
      if (tuning().jitter && seg.stretch > 2.5) {
        const lo = nearestMark(seg.a0 * sr), hi = nearestMark(seg.a1 * sr);
        k = clamp(k + Math.round(rand() * 2 - 1), lo, hi);
        if (!marks[k].voiced) k = nearestMark(a);
      }
      const f = midiToHz(centsAt(tsec) / 100);
      Ps = sr / f;
      half = marks[k].period;
    } else {
      // unvoiced: keep spacing; when stretched, jitter grain choice to avoid buzz
      if (seg.stretch && seg.stretch > 1.3 && k === lastK) k = clamp(k + Math.round((rand() - 0.5) * 4), 0, marks.length - 1);
      Ps = mk.period * (seg.stretch > 1.3 ? 0.8 + rand() * 0.4 : 1);
      half = mk.period;
    }
    lastK = k;
    const center = marks[k].pos;
    let g = 1;
    if (seg.stretch && seg.stretch > 1.05 && marks[k].voiced) {
      const target = levelOf(seg);
      if (target > 0 && markRms[k] > 1e-6) g = clamp(target / markRms[k], 0.6, 1.6);
    }
    const W = hann(2 * half);
    const o = Math.round(ts) - s0 - half;
    const a0 = center - half;
    for (let i = 0; i < 2 * half; i++) {
      const oi = o + i, ai = a0 + i;
      if (oi < 0 || oi >= len || ai < 0 || ai >= pcm.length) continue;
      y[oi] += pcm[ai] * W[i] * g;
      wsum[oi] += W[i];
    }
    ts += Math.max(16, Ps);
  }
  // overlap normalisation (smoothed window sum, sqrt → keeps loudness steady across pitch shifts)
  const box = Math.round(sr * 0.012);
  let acc = 0;
  const sm = new Float32Array(len);
  for (let i = 0; i < len + box; i++) {
    if (i < len) acc += wsum[i];
    if (i - box >= 0) acc -= wsum[i - box];
    const j = i - (box >> 1);
    if (j >= 0 && j < len) sm[j] = acc / box;
  }
  const g0 = 10 ** (gainDb / 20);
  // fade the phrase edges
  const fadeIn = Math.round(sr * 0.012), fadeOut = Math.round(sr * 0.06);
  for (let i = 0; i < len; i++) {
    let v = (y[i] / Math.sqrt(Math.max(0.25, sm[i]))) * g0;
    if (i < fadeIn) v *= i / fadeIn;
    if (i > len - fadeOut) v *= (len - i) / fadeOut;
    out[s0 + i] += v;
  }
}

/** Soft breath noise (band-passed, ~0.25 s) into out at time t (s). */
export function addBreath(out, sr, t, { level = 0.018, dur = 0.26, seed = 1 } = {}) {
  const rand = rng(seed);
  const n = Math.round(dur * sr), s0 = Math.round(t * sr);
  let b1 = 0, b2 = 0, h = 0;
  for (let i = 0; i < n; i++) {
    const idx = s0 + i; if (idx < 0 || idx >= out.length) continue;
    const w = rand() * 2 - 1;
    b1 = 0.86 * b1 + 0.14 * w; b2 = 0.86 * b2 + 0.14 * b1; // low-pass
    const hp = b2 - h; h = 0.995 * h + 0.005 * b2;            // remove rumble
    const x = i / n;
    const env = Math.sin(Math.PI * Math.min(1, x * 1.25)) ** 1.5;
    out[idx] += hp * level * 6 * env;
  }
}
