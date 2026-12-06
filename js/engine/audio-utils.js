// audio-utils.js — PCM helpers: WAV encode/parse, decode, resample, time-stretch (WSOLA),
// loudness (BS.1770-style), limiter, MP3 (lamejs in a worker). Engine owner.
// All PCM is mono Float32Array.

export const OUT_RATE = 44100; // engine output rate (= Supertonic native rate)

// ───────────────────────── WAV ─────────────────────────

/** Float32 mono PCM → 16-bit PCM WAV Blob */
export function encodeWav(pcm, sampleRate) {
  const n = pcm.length;
  const buf = new ArrayBuffer(44 + n * 2);
  const v = new DataView(buf);
  const w = (o, s) => { for (let i = 0; i < s.length; i++) v.setUint8(o + i, s.charCodeAt(i)); };
  w(0, 'RIFF'); v.setUint32(4, 36 + n * 2, true); w(8, 'WAVE'); w(12, 'fmt ');
  v.setUint32(16, 16, true); v.setUint16(20, 1, true); v.setUint16(22, 1, true);
  v.setUint32(24, sampleRate, true); v.setUint32(28, sampleRate * 2, true);
  v.setUint16(32, 2, true); v.setUint16(34, 16, true); w(36, 'data'); v.setUint32(40, n * 2, true);
  const out = new Int16Array(buf, 44, n);
  for (let i = 0; i < n; i++) {
    const s = pcm[i] > 1 ? 1 : pcm[i] < -1 ? -1 : pcm[i];
    out[i] = s < 0 ? Math.round(s * 32768) : Math.round(s * 32767);
  }
  return new Blob([buf], { type: 'audio/wav' });
}

/** Parse PCM16 / float32 WAV (any channel count → mixed to mono). Returns null if not a plain WAV. */
export function parseWav(arrayBuffer) {
  const v = new DataView(arrayBuffer);
  if (arrayBuffer.byteLength < 44) return null;
  const tag = (o) => String.fromCharCode(v.getUint8(o), v.getUint8(o + 1), v.getUint8(o + 2), v.getUint8(o + 3));
  if (tag(0) !== 'RIFF' || tag(8) !== 'WAVE') return null;
  let off = 12, fmt = null, data = null;
  while (off + 8 <= arrayBuffer.byteLength) {
    const id = tag(off), size = v.getUint32(off + 4, true);
    if (id === 'fmt ') fmt = { format: v.getUint16(off + 8, true), ch: v.getUint16(off + 10, true), rate: v.getUint32(off + 12, true), bits: v.getUint16(off + 22, true) };
    else if (id === 'data') { data = { off: off + 8, size: Math.min(size, arrayBuffer.byteLength - off - 8) }; break; }
    off += 8 + size + (size & 1);
  }
  if (!fmt || !data) return null;
  const { format, ch, rate, bits } = fmt;
  const frames = Math.floor(data.size / (ch * bits / 8));
  const pcm = new Float32Array(frames);
  if (format === 1 && bits === 16) {
    for (let i = 0; i < frames; i++) {
      let s = 0;
      for (let c = 0; c < ch; c++) s += v.getInt16(data.off + (i * ch + c) * 2, true);
      pcm[i] = s / ch / 32768;
    }
  } else if (format === 3 && bits === 32) {
    for (let i = 0; i < frames; i++) {
      let s = 0;
      for (let c = 0; c < ch; c++) s += v.getFloat32(data.off + (i * ch + c) * 4, true);
      pcm[i] = s / ch;
    }
  } else return null;
  return { pcm, sampleRate: rate };
}

/** Any audio Blob/ArrayBuffer → { pcm, sampleRate } (fast path for WAV, else decodeAudioData). */
export async function decodeAudio(input) {
  const ab = input instanceof ArrayBuffer ? input : await input.arrayBuffer();
  const w = parseWav(ab);
  if (w) return w;
  const Ctx = globalThis.OfflineAudioContext || globalThis.webkitOfflineAudioContext;
  if (!Ctx) throw new Error('이 브라우저는 오디오 디코딩을 지원하지 않아요.');
  const ctx = new Ctx(1, 1, OUT_RATE);
  const buf = await new Promise((res, rej) => {
    const p = ctx.decodeAudioData(ab.slice(0), res, rej);
    if (p && p.then) p.then(res, rej);
  });
  const pcm = new Float32Array(buf.length);
  for (let c = 0; c < buf.numberOfChannels; c++) {
    const d = buf.getChannelData(c);
    for (let i = 0; i < d.length; i++) pcm[i] += d[i] / buf.numberOfChannels;
  }
  return { pcm, sampleRate: buf.sampleRate };
}

// ───────────────────────── basic ops ─────────────────────────

export function concat(parts) {
  const n = parts.reduce((s, p) => s + p.length, 0);
  const out = new Float32Array(n);
  let o = 0;
  for (const p of parts) { out.set(p, o); o += p.length; }
  return out;
}

export function silence(ms, sampleRate) {
  return new Float32Array(Math.max(0, Math.round((ms / 1000) * sampleRate)));
}

export function peak(pcm) {
  let m = 0;
  for (let i = 0; i < pcm.length; i++) { const a = Math.abs(pcm[i]); if (a > m) m = a; }
  return m;
}

/** Trim leading/trailing audio quieter than thresholdDb (relative to peak), keep small pads. */
export function trimSilence(pcm, sampleRate, { thresholdDb = -50, headMs = 40, tailMs = 80 } = {}) {
  const pk = peak(pcm);
  if (pk === 0) return pcm.subarray(0, 0);
  const th = pk * 10 ** (thresholdDb / 20);
  const win = Math.max(1, Math.round(sampleRate * 0.01));
  let s = 0, e = pcm.length;
  const loud = (i) => { let m = 0; for (let k = i; k < Math.min(pcm.length, i + win); k++) m = Math.max(m, Math.abs(pcm[k])); return m > th; };
  while (s < pcm.length && !loud(s)) s += win;
  while (e > s && !loud(Math.max(0, e - win))) e -= win;
  s = Math.max(0, s - Math.round(sampleRate * headMs / 1000));
  e = Math.min(pcm.length, e + Math.round(sampleRate * tailMs / 1000));
  const out = pcm.slice(s, e);
  // 8 ms fades so chunk joins never click
  const f = Math.min(Math.round(sampleRate * 0.008), out.length >> 1);
  for (let i = 0; i < f; i++) { const g = i / f; out[i] *= g; out[out.length - 1 - i] *= g; }
  return out;
}

/** Raised-cosine fade-in/out (in place). */
export function fadeEdges(pcm, sampleRate, ms = 4) {
  const f = Math.min(Math.round(sampleRate * ms / 1000), pcm.length >> 1);
  for (let i = 0; i < f; i++) { const g = 0.5 - 0.5 * Math.cos(Math.PI * i / f); pcm[i] *= g; pcm[pcm.length - 1 - i] *= g; }
  return pcm;
}

// ───────────────────────── resampling ─────────────────────────

/**
 * Windowed-sinc (Blackman, 32 zero crossings) resampler.
 * Reads the input at `step` input samples per output sample (step>1 = faster/higher).
 */
function sincResample(input, step, outLen) {
  const cutoff = Math.min(1, 1 / step) * 0.97;
  const half = 32;
  const width = Math.ceil(half / cutoff);
  const out = new Float32Array(outLen);
  // tabulated kernel for speed
  const RES = 512;
  const tabLen = width * RES + 1;
  const tab = new Float32Array(tabLen);
  for (let i = 0; i < tabLen; i++) {
    const x = i / RES; // input-sample distance
    const t = x * cutoff;
    const sinc = t === 0 ? 1 : Math.sin(Math.PI * t) / (Math.PI * t);
    const wpos = x / width; // 0..1
    const win = 0.42 + 0.5 * Math.cos(Math.PI * wpos) + 0.08 * Math.cos(2 * Math.PI * wpos);
    tab[i] = cutoff * sinc * win;
  }
  const n = input.length;
  for (let j = 0; j < outLen; j++) {
    const pos = j * step;
    const i0 = Math.floor(pos);
    const frac = pos - i0;
    let acc = 0;
    const lo = Math.max(0, i0 - width + 1), hi = Math.min(n - 1, i0 + width);
    for (let i = lo; i <= hi; i++) {
      const d = Math.abs(i - i0 - frac) * RES;
      const di = d | 0;
      if (di >= tabLen - 1) continue;
      const k = tab[di] + (tab[di + 1] - tab[di]) * (d - di);
      acc += input[i] * k;
    }
    out[j] = acc;
  }
  return out;
}

/** Change sample rate (duration preserved). */
export function resample(pcm, fromRate, toRate) {
  if (fromRate === toRate || pcm.length === 0) return pcm;
  const outLen = Math.round(pcm.length * toRate / fromRate);
  return sincResample(pcm, fromRate / toRate, outLen);
}

/** Pitch+tempo shift by `ratio` (2^(semitones/12)): ratio>1 → higher & shorter. */
export function resampleBy(pcm, ratio) {
  if (Math.abs(ratio - 1) < 1e-4 || pcm.length === 0) return pcm;
  return sincResample(pcm, ratio, Math.floor(pcm.length / ratio));
}

// ───────────────────────── WSOLA time-stretch ─────────────────────────

/** Pitch-preserving tempo change. factor>1 → faster (shorter). */
export function timeStretch(pcm, sampleRate, factor) {
  if (Math.abs(factor - 1) < 0.01 || pcm.length < sampleRate * 0.05) return pcm;
  const N = Math.round(sampleRate * 0.03) & ~1;   // 30 ms frames
  const Hs = N >> 1;                               // synthesis hop (50% overlap)
  const Ha = Hs * factor;                          // analysis hop
  const tol = Math.round(sampleRate * 0.01);       // ±10 ms search
  const outLen = Math.floor(pcm.length / factor) + N;
  const out = new Float32Array(outLen);
  const norm = new Float32Array(outLen);
  const win = new Float32Array(N);
  for (let i = 0; i < N; i++) win[i] = 0.5 - 0.5 * Math.cos(2 * Math.PI * i / N);
  let prevPos = 0; // input position of previous frame
  let k = 0;
  for (let op = 0; op + N < outLen; op += Hs, k++) {
    const target = Math.round(k * Ha);
    if (target + N >= pcm.length) break;
    let best = target;
    if (k > 0) {
      // natural continuation of previous frame
      const nat = prevPos + Hs;
      let bestScore = -Infinity;
      const lo = Math.max(0, target - tol), hi = Math.min(pcm.length - N - 1, target + tol);
      for (let c = lo; c <= hi; c += 2) {
        let s = 0;
        for (let i = 0; i < N; i += 4) s += pcm[c + i] * pcm[nat + i];
        if (s > bestScore) { bestScore = s; best = c; }
      }
    }
    for (let i = 0; i < N; i++) { out[op + i] += pcm[best + i] * win[i]; norm[op + i] += win[i]; }
    prevPos = best;
  }
  const len = Math.min(outLen, Math.floor(pcm.length / factor));
  const res = new Float32Array(len);
  for (let i = 0; i < len; i++) res[i] = norm[i] > 1e-3 ? out[i] / norm[i] : 0;
  return res;
}

// ───────────────────────── loudness & limiter ─────────────────────────

function biquad(x, b0, b1, b2, a1, a2) {
  const y = new Float32Array(x.length);
  let x1 = 0, x2 = 0, y1 = 0, y2 = 0;
  for (let i = 0; i < x.length; i++) {
    const v = b0 * x[i] + b1 * x1 + b2 * x2 - a1 * y1 - a2 * y2;
    x2 = x1; x1 = x[i]; y2 = y1; y1 = v; y[i] = v;
  }
  return y;
}

/** Integrated loudness (LUFS) per ITU-R BS.1770-4 (mono), K-weighting re-derived for any rate. */
export function loudness(pcm, sr) {
  if (pcm.length < sr * 0.4) {
    // too short for gating: use plain K-weighted mean square
  }
  // stage 1: high shelf (+4 dB @ ~1681 Hz)
  {
    const f0 = 1681.974450955533, G = 3.999843853973347, Q = 0.7071752369554196;
    const K = Math.tan(Math.PI * f0 / sr), Vh = 10 ** (G / 20), Vb = Vh ** 0.4996667741545416;
    const a0 = 1 + K / Q + K * K;
    var s1 = biquad(pcm, (Vh + Vb * K / Q + K * K) / a0, 2 * (K * K - Vh) / a0, (Vh - Vb * K / Q + K * K) / a0, 2 * (K * K - 1) / a0, (1 - K / Q + K * K) / a0);
  }
  // stage 2: high pass (~38 Hz)
  const f0 = 38.13547087602444, Q = 0.5003270373238773, K = Math.tan(Math.PI * f0 / sr);
  const a0 = 1 + K / Q + K * K;
  const y = biquad(s1, 1, -2, 1, 2 * (K * K - 1) / a0, (1 - K / Q + K * K) / a0);
  const block = Math.round(sr * 0.4), hop = Math.round(sr * 0.1);
  const z = [];
  for (let s = 0; s + block <= y.length; s += hop) {
    let acc = 0;
    for (let i = s; i < s + block; i++) acc += y[i] * y[i];
    z.push(acc / block);
  }
  if (z.length === 0) {
    let acc = 0; for (let i = 0; i < y.length; i++) acc += y[i] * y[i];
    return y.length ? -0.691 + 10 * Math.log10(acc / y.length + 1e-12) : -Infinity;
  }
  const L = (m) => -0.691 + 10 * Math.log10(m + 1e-12);
  const abs = z.filter((m) => L(m) > -70);
  if (!abs.length) return -Infinity;
  const relGate = L(abs.reduce((a, b) => a + b, 0) / abs.length) - 10;
  const rel = abs.filter((m) => L(m) > relGate);
  return L(rel.reduce((a, b) => a + b, 0) / rel.length);
}

/** Scale to target LUFS (gain clamped to [-20, +24] dB). Returns gain applied (linear). */
export function normalizeLoudness(pcm, sr, target = -18) {
  const l = loudness(pcm, sr);
  if (!isFinite(l)) return 1;
  const gDb = Math.max(-20, Math.min(24, target - l));
  const g = 10 ** (gDb / 20);
  for (let i = 0; i < pcm.length; i++) pcm[i] *= g;
  return g;
}

/** Look-ahead peak limiter (in place). Guarantees |x| <= ceiling, smooth gain, 50 ms release. */
export function limit(pcm, sr, { ceiling = 0.95, lookaheadMs = 5, releaseMs = 60 } = {}) {
  const n = pcm.length;
  if (!n || peak(pcm) <= ceiling) return pcm;
  const L = Math.max(1, Math.round(sr * lookaheadMs / 1000));
  const req = new Float32Array(n);
  for (let i = 0; i < n; i++) { const a = Math.abs(pcm[i]); req[i] = a > ceiling ? ceiling / a : 1; }
  // sliding min over [i-L, i+L] (monotonic deque)
  const m = new Float32Array(n);
  const dq = new Int32Array(n); let h = 0, t = 0;
  for (let i = 0, j = 0; i < n; i++) {
    const hiIdx = Math.min(n - 1, i + L);
    for (; j <= hiIdx; j++) { while (t > h && req[dq[t - 1]] >= req[j]) t--; dq[t++] = j; }
    while (dq[h] < i - L) h++;
    m[i] = req[dq[h]];
  }
  // box smoothing over 2L+1 (each value <= req[i], see engine notes)
  const s = new Float32Array(n);
  let acc = 0; const W = 2 * L + 1;
  const get = (k) => (k < 0 || k >= n ? 1 : m[k]);
  for (let k = -L; k <= L; k++) acc += get(k);
  for (let i = 0; i < n; i++) { s[i] = acc / W; acc += get(i + L + 1) - get(i - L); }
  // release smoothing
  const rc = 1 - Math.exp(-1 / (sr * releaseMs / 1000));
  let g = 1;
  for (let i = 0; i < n; i++) {
    g = s[i] < g ? s[i] : g + (s[i] - g) * rc;
    if (g > s[i]) g = s[i];
    pcm[i] *= g;
  }
  return pcm;
}

// ───────────────────────── hashing ─────────────────────────

export async function sha256Hex(str) {
  const data = new TextEncoder().encode(str);
  if (globalThis.crypto?.subtle) {
    const d = await crypto.subtle.digest('SHA-256', data);
    return [...new Uint8Array(d)].map((b) => b.toString(16).padStart(2, '0')).join('');
  }
  // non-secure context fallback: FNV-1a 64-ish (two 32-bit lanes)
  let h1 = 0x811c9dc5, h2 = 0x01000193;
  for (const b of data) { h1 = Math.imul(h1 ^ b, 16777619) >>> 0; h2 = Math.imul(h2 ^ b, 2246822519) >>> 0; }
  return h1.toString(16).padStart(8, '0') + h2.toString(16).padStart(8, '0');
}

/** 32-bit FNV-1a (seed for deterministic synthesis) */
export function fnv1a(str) {
  let h = 0x811c9dc5;
  for (let i = 0; i < str.length; i++) h = Math.imul(h ^ str.charCodeAt(i), 16777619) >>> 0;
  return h >>> 0;
}

// ───────────────────────── MP3 ─────────────────────────

let mp3Worker = null;
let mp3Seq = 0;
const mp3Pending = new Map();

function getMp3Worker() {
  if (mp3Worker) return mp3Worker;
  mp3Worker = new Worker(new URL('./mp3-worker.js', import.meta.url), { type: 'module' });
  mp3Worker.onmessage = (e) => {
    const { id, ok, result, error } = e.data;
    const p = mp3Pending.get(id); if (!p) return;
    mp3Pending.delete(id);
    ok ? p.resolve(result) : p.reject(new Error(error));
  };
  mp3Worker.onerror = (e) => {
    for (const p of mp3Pending.values()) p.reject(new Error(e.message || 'MP3 worker error'));
    mp3Pending.clear(); mp3Worker = null;
  };
  return mp3Worker;
}

/** WAV/any audio Blob (or {pcm,sampleRate}) → audio/mpeg Blob, encoded offline with lamejs (mono, 128 kbps). */
export async function toMp3(input, { kbps = 128 } = {}) {
  const { pcm, sampleRate } = input instanceof Blob || input instanceof ArrayBuffer ? await decodeAudio(input) : input;
  // lamejs supports 8–48 kHz
  const rate = [8000, 11025, 12000, 16000, 22050, 24000, 32000, 44100, 48000].includes(sampleRate) ? sampleRate : OUT_RATE;
  const data = rate === sampleRate ? pcm : resample(pcm, sampleRate, rate);
  const i16 = new Int16Array(data.length);
  for (let i = 0; i < data.length; i++) { const s = Math.max(-1, Math.min(1, data[i])); i16[i] = s < 0 ? s * 32768 : s * 32767; }
  try {
    const w = getMp3Worker();
    const id = ++mp3Seq;
    const chunks = await new Promise((resolve, reject) => {
      mp3Pending.set(id, { resolve, reject });
      w.postMessage({ id, samples: i16, sampleRate: rate, kbps }, [i16.buffer]);
    });
    return new Blob(chunks, { type: 'audio/mpeg' });
  } catch (e) {
    console.warn('[mp3] worker failed, encoding on main thread:', e?.message);
    const { encodeMp3 } = await import('./mp3-worker.js');
    const i16b = new Int16Array(data.length);
    for (let i = 0; i < data.length; i++) { const s = Math.max(-1, Math.min(1, data[i])); i16b[i] = s < 0 ? s * 32768 : s * 32767; }
    return new Blob(await encodeMp3(i16b, rate, kbps), { type: 'audio/mpeg' });
  }
}
