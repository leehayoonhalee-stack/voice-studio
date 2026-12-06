// sing/dsp.js — small DSP toolkit for the in-app singing engine (no dependencies, mono Float32Array).
// FFT, biquads, decimation, YIN F0 tracking, frame energy, seeded RNG.

/** Seeded PRNG (mulberry32) → () => [0,1) */
export function rng(seed = 1) {
  let a = (seed >>> 0) || 1;
  return () => {
    a = (a + 0x6D2B79F5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

export const midiToHz = (m) => 440 * 2 ** ((m - 69) / 12);
export const hzToMidi = (f) => 69 + 12 * Math.log2(f / 440);
export const clamp = (v, lo, hi) => (v < lo ? lo : v > hi ? hi : v);

/** In-place iterative radix-2 FFT. re/im length must be a power of two. */
export function fft(re, im) {
  const n = re.length;
  for (let i = 1, j = 0; i < n; i++) {
    let bit = n >> 1;
    for (; j & bit; bit >>= 1) j ^= bit;
    j ^= bit;
    if (i < j) { let t = re[i]; re[i] = re[j]; re[j] = t; t = im[i]; im[i] = im[j]; im[j] = t; }
  }
  for (let len = 2; len <= n; len <<= 1) {
    const ang = (-2 * Math.PI) / len;
    const wr = Math.cos(ang), wi = Math.sin(ang);
    const half = len >> 1;
    for (let i = 0; i < n; i += len) {
      let cr = 1, ci = 0;
      for (let k = 0; k < half; k++) {
        const a = i + k, b = a + half;
        const xr = re[b] * cr - im[b] * ci, xi = re[b] * ci + im[b] * cr;
        re[b] = re[a] - xr; im[b] = im[a] - xi;
        re[a] += xr; im[a] += xi;
        const ncr = cr * wr - ci * wi; ci = cr * wi + ci * wr; cr = ncr;
      }
    }
  }
}

/** RBJ biquad coefficients. type: lowpass|highpass|bandpass|peaking|highshelf|lowshelf */
export function biquad(type, f0, sr, q = 0.7071, gainDb = 0) {
  const w = (2 * Math.PI * Math.min(f0, sr * 0.49)) / sr, cw = Math.cos(w), sw = Math.sin(w);
  const A = 10 ** (gainDb / 40), al = sw / (2 * q);
  let b0, b1, b2, a0, a1, a2;
  switch (type) {
    case 'lowpass': b0 = (1 - cw) / 2; b1 = 1 - cw; b2 = b0; a0 = 1 + al; a1 = -2 * cw; a2 = 1 - al; break;
    case 'highpass': b0 = (1 + cw) / 2; b1 = -(1 + cw); b2 = b0; a0 = 1 + al; a1 = -2 * cw; a2 = 1 - al; break;
    case 'bandpass': b0 = al; b1 = 0; b2 = -al; a0 = 1 + al; a1 = -2 * cw; a2 = 1 - al; break;
    case 'peaking': b0 = 1 + al * A; b1 = -2 * cw; b2 = 1 - al * A; a0 = 1 + al / A; a1 = -2 * cw; a2 = 1 - al / A; break;
    case 'highshelf': {
      const s = 2 * Math.sqrt(A) * al;
      b0 = A * ((A + 1) + (A - 1) * cw + s); b1 = -2 * A * ((A - 1) + (A + 1) * cw); b2 = A * ((A + 1) + (A - 1) * cw - s);
      a0 = (A + 1) - (A - 1) * cw + s; a1 = 2 * ((A - 1) - (A + 1) * cw); a2 = (A + 1) - (A - 1) * cw - s; break;
    }
    case 'lowshelf': {
      const s = 2 * Math.sqrt(A) * al;
      b0 = A * ((A + 1) - (A - 1) * cw + s); b1 = 2 * A * ((A - 1) - (A + 1) * cw); b2 = A * ((A + 1) - (A - 1) * cw - s);
      a0 = (A + 1) + (A - 1) * cw + s; a1 = -2 * ((A - 1) + (A + 1) * cw); a2 = (A + 1) + (A - 1) * cw - s; break;
    }
    default: throw new Error(`biquad type ${type}`);
  }
  return { b0: b0 / a0, b1: b1 / a0, b2: b2 / a0, a1: a1 / a0, a2: a2 / a0 };
}

/** Run a biquad over x (returns new array). */
export function filter(x, c) {
  const y = new Float32Array(x.length);
  let x1 = 0, x2 = 0, y1 = 0, y2 = 0;
  for (let i = 0; i < x.length; i++) {
    const v = c.b0 * x[i] + c.b1 * x1 + c.b2 * x2 - c.a1 * y1 - c.a2 * y2;
    x2 = x1; x1 = x[i]; y2 = y1; y1 = v; y[i] = v;
  }
  return y;
}

/** Low-pass (2 × biquad) then keep every `factor`-th sample. */
export function decimate(x, sr, factor) {
  const fc = (sr / factor) * 0.42;
  const c = biquad('lowpass', fc, sr, 0.54);
  const c2 = biquad('lowpass', fc, sr, 1.31);
  const y = filter(filter(x, c), c2);
  const out = new Float32Array(Math.floor(y.length / factor));
  for (let i = 0; i < out.length; i++) out[i] = y[i * factor];
  return out;
}

/** Frame RMS in dB at `hop` seconds with `win` seconds windows (centered). */
export function frameDb(x, sr, hop = 0.005, win = 0.02) {
  const n = Math.max(1, Math.ceil(x.length / (sr * hop)));
  const half = Math.round((sr * win) / 2);
  const out = new Float32Array(n);
  for (let f = 0; f < n; f++) {
    const c = Math.round(f * hop * sr);
    let acc = 0, cnt = 0;
    for (let i = Math.max(0, c - half); i < Math.min(x.length, c + half); i++) { acc += x[i] * x[i]; cnt++; }
    out[f] = 10 * Math.log10(acc / Math.max(1, cnt) + 1e-12);
  }
  return out;
}

/**
 * YIN F0 tracker. Returns { f0: Float32Array (0 = unvoiced), ap: Float32Array (CMNDF minimum, lower = more periodic) }
 * at frames t = f * hop. Use on a decimated signal (≈11 kHz) for speed.
 */
export function yin(x, sr, { hop = 0.005, fmin = 60, fmax = 700, win = 0.032, thresh = 0.15, voicedAp = 0.32 } = {}) {
  const n = Math.max(1, Math.ceil(x.length / (sr * hop)));
  const W = Math.round(sr * win);
  const tmin = Math.max(2, Math.floor(sr / fmax)), tmax = Math.min(W - 2, Math.ceil(sr / fmin));
  const f0 = new Float32Array(n), ap = new Float32Array(n).fill(1);
  const d = new Float32Array(tmax + 2);
  for (let f = 0; f < n; f++) {
    const start = Math.round(f * hop * sr) - (W >> 1);
    if (start < 0 || start + W + tmax >= x.length) continue;
    let energy = 0;
    for (let i = 0; i < W; i++) energy += x[start + i] * x[start + i];
    if (energy < 1e-7) continue;
    d[0] = 1;
    let run = 0;
    let best = -1;
    for (let tau = 1; tau <= tmax; tau++) {
      let s = 0;
      for (let i = 0; i < W; i++) { const v = x[start + i] - x[start + i + tau]; s += v * v; }
      run += s;
      d[tau] = run > 0 ? (s * tau) / run : 1;
    }
    for (let tau = tmin; tau <= tmax; tau++) {
      if (d[tau] < thresh) {
        while (tau + 1 <= tmax && d[tau + 1] < d[tau]) tau++;
        best = tau; break;
      }
    }
    if (best < 0) {
      let m = Infinity;
      for (let tau = tmin; tau <= tmax; tau++) if (d[tau] < m) { m = d[tau]; best = tau; }
    }
    const a = d[best - 1] ?? d[best], b = d[best], c = d[best + 1] ?? d[best];
    const den = a - 2 * b + c;
    const shift = Math.abs(den) > 1e-9 ? clamp((0.5 * (a - c)) / den, -0.5, 0.5) : 0;
    ap[f] = b;
    if (b < voicedAp) f0[f] = sr / (best + shift);
  }
  return { f0, ap };
}

/** Clean an F0 track: median filter, octave-jump repair, drop isolated voiced frames. In place, returns f0. */
export function cleanF0(f0, { median = 5, minRun = 4 } = {}) {
  const n = f0.length;
  const src = Float32Array.from(f0);
  const h = median >> 1;
  for (let i = 0; i < n; i++) {
    if (!src[i]) continue;
    const win = [];
    for (let k = Math.max(0, i - h); k <= Math.min(n - 1, i + h); k++) if (src[k]) win.push(src[k]);
    win.sort((a, b) => a - b);
    f0[i] = win[win.length >> 1];
  }
  const voiced = [...f0].filter(Boolean).sort((a, b) => a - b);
  const med = voiced.length ? voiced[voiced.length >> 1] : 0;
  if (med) for (let i = 0; i < n; i++) {
    if (!f0[i]) continue;
    if (f0[i] > med * 1.8) f0[i] /= 2;
    else if (f0[i] < med / 1.8) f0[i] *= 2;
  }
  for (let i = 0; i < n;) {
    if (!f0[i]) { i++; continue; }
    let j = i; while (j < n && f0[j]) j++;
    if (j - i < minRun) for (let k = i; k < j; k++) f0[k] = 0;
    i = j;
  }
  return f0;
}

export function median(arr) {
  const a = [...arr].filter((v) => Number.isFinite(v)).sort((x, y) => x - y);
  return a.length ? a[a.length >> 1] : NaN;
}

/** Hann window cache */
const hannCache = new Map();
export function hann(n) {
  let w = hannCache.get(n);
  if (!w) {
    w = new Float32Array(n);
    for (let i = 0; i < n; i++) w[i] = 0.5 - 0.5 * Math.cos((2 * Math.PI * (i + 0.5)) / n);
    if (hannCache.size > 400) hannCache.clear();
    hannCache.set(n, w);
  }
  return w;
}

/** Spectral flux (log-magnitude, band-grouped) at frame hop over a ~11 kHz signal. */
export function spectralFlux(x, sr, hop = 0.005, nfft = 256, bands = 24) {
  const n = Math.max(1, Math.ceil(x.length / (sr * hop)));
  const re = new Float32Array(nfft), im = new Float32Array(nfft);
  const w = hann(nfft);
  const out = new Float32Array(n);
  let prev = null;
  const per = Math.floor(nfft / 2 / bands);
  for (let f = 0; f < n; f++) {
    const c = Math.round(f * hop * sr) - (nfft >> 1);
    for (let i = 0; i < nfft; i++) { const k = c + i; re[i] = k >= 0 && k < x.length ? x[k] * w[i] : 0; im[i] = 0; }
    fft(re, im);
    const cur = new Float32Array(bands);
    for (let b = 0; b < bands; b++) {
      let s = 0;
      for (let k = 1 + b * per; k < 1 + (b + 1) * per; k++) s += re[k] * re[k] + im[k] * im[k];
      cur[b] = Math.log10(s + 1e-9);
    }
    if (prev) { let s = 0; for (let b = 0; b < bands; b++) s += Math.abs(cur[b] - prev[b]); out[f] = s / bands; }
    prev = cur;
  }
  return out;
}
