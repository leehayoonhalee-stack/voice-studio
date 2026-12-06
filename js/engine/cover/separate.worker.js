// cover/separate.worker.js — vocal / instrumental separation in a module Web Worker (onnxruntime-web, WASM EP).
// Model: Open-Unmix UMX-HQ vocals (MIT, models/umxhq-vocals/). Pipeline per ~16 s segment (3 s overlap, linear
// cross-fade): stereo STFT (4096 / hop 1024, periodic Hann, both channels in one complex FFT) → |X| → model →
// vocal magnitude V → power-ratio soft mask V²/(V²+R²), R = max(|X|−V, 0) → masked complex STFT → iSTFT (OLA).
// The instrumental is mix − vocal (= the complementary mask), computed by the caller.
//
// Protocol: request { id, type, ... } → { id, ok, result | error } (+ { id, progress } while separating)
//   init { modelUrl, vendorBase, bundle, wasmFile, cacheNames } → { ep, loadMs, threads }
//   separate { L, R } (Float32Array, 44.1 kHz, transferred) → { L, R } vocal (transferred), ms
// Model / runtime bytes come from Cache Storage (filled by js/engine/models.js); network is the fallback.

import { fft } from '../sing/dsp.js';

const N = 4096, HOP = 1024, BINS = N / 2 + 1;
const SEG = 16 * 44100, OV = 3 * 44100;
let ort = null, session = null, cacheNames = [];

const WIN = new Float32Array(N);
for (let i = 0; i < N; i++) WIN[i] = 0.5 - 0.5 * Math.cos((2 * Math.PI * i) / N); // periodic Hann (= torch.hann_window)

async function getBytes(url) {
  for (const name of cacheNames) {
    try {
      const r = await (await caches.open(name)).match(url);
      if (r) return new Uint8Array(await r.arrayBuffer());
    } catch { /* no Cache Storage */ }
  }
  const r = await fetch(url);
  if (!r.ok) throw new Error(`모델 파일을 불러오지 못했어요 (${r.status}): ${url.split('/').pop()}`);
  return new Uint8Array(await r.arrayBuffer());
}

async function init({ modelUrl, vendorBase, bundle, wasmFile, cacheNames: cn }) {
  const t0 = performance.now();
  cacheNames = cn || [];
  if (!session) {
    ort = await import(vendorBase + bundle);
    ort.env.wasm.wasmPaths = vendorBase;
    ort.env.wasm.proxy = false;
    ort.env.wasm.numThreads = self.crossOriginIsolated ? Math.min(4, navigator.hardwareConcurrency || 2) : 1;
    try {
      for (const name of cacheNames) {
        const r = await (await caches.open(name)).match(vendorBase + wasmFile);
        if (r) { ort.env.wasm.wasmBinary = await r.arrayBuffer(); break; }
      }
    } catch { /* ignore */ }
    const bytes = await getBytes(modelUrl);
    session = await ort.InferenceSession.create(bytes, { executionProviders: ['wasm'], graphOptimizationLevel: 'all' });
  }
  return { ep: 'wasm', loadMs: Math.round(performance.now() - t0), threads: ort.env.wasm.numThreads };
}

/** Separate one segment x[a, a+len) (both channels) → vocal (len samples per channel). */
async function separateSegment(L, R, a, len) {
  const T = Math.floor(len / HOP) + 1; // frames centred at a + t*HOP (torch center=True)
  const XLr = new Float32Array(T * BINS), XLi = new Float32Array(T * BINS), XRr = new Float32Array(T * BINS), XRi = new Float32Array(T * BINS);
  const mag = new Float32Array(2 * BINS * T); // [1, 2, 2049, T]
  const re = new Float32Array(N), im = new Float32Array(N);
  const n = L.length;
  for (let t = 0; t < T; t++) {
    const c = a + t * HOP - N / 2;
    for (let i = 0; i < N; i++) {
      let k = c + i;
      // reflect at the signal edges (torch pad_mode='reflect'); inside the song use the real neighbours
      if (k < 0) k = -k; else if (k >= n) k = 2 * n - 2 - k;
      if (k < 0 || k >= n) { re[i] = 0; im[i] = 0; continue; }
      re[i] = L[k] * WIN[i]; im[i] = R[k] * WIN[i];
    }
    fft(re, im);
    for (let k = 0; k < BINS; k++) {
      const j = (N - k) % N;
      const lr = 0.5 * (re[k] + re[j]), li = 0.5 * (im[k] - im[j]);
      const rr = 0.5 * (im[k] + im[j]), ri = -0.5 * (re[k] - re[j]);
      const o = t * BINS + k;
      XLr[o] = lr; XLi[o] = li; XRr[o] = rr; XRi[o] = ri;
      mag[k * T + t] = Math.hypot(lr, li);
      mag[(BINS + k) * T + t] = Math.hypot(rr, ri);
    }
  }
  const out = await session.run({ mag: new ort.Tensor('float32', mag, [1, 2, BINS, T]) });
  const V = out.vocals.data;
  // soft mask + inverse STFT (overlap-add, window² normalisation)
  const yL = new Float32Array(len), yR = new Float32Array(len), wsum = new Float32Array(len);
  const ZLr = new Float32Array(BINS), ZLi = new Float32Array(BINS), ZRr = new Float32Array(BINS), ZRi = new Float32Array(BINS);
  for (let t = 0; t < T; t++) {
    for (let k = 0; k < BINS; k++) {
      const o = t * BINS + k;
      for (let ch = 0; ch < 2; ch++) {
        const m = mag[(ch * BINS + k) * T + t], v = V[(ch * BINS + k) * T + t];
        const r = m > v ? m - v : 0;
        const g = v > 0 ? (v * v) / (v * v + r * r + 1e-12) : 0;
        if (ch === 0) { ZLr[k] = XLr[o] * g; ZLi[k] = XLi[o] * g; } else { ZRr[k] = XRr[o] * g; ZRi[k] = XRi[o] * g; }
      }
    }
    // Z = YL + i·YR over the full (Hermitian-extended) spectrum, inverse via conj(FFT(conj(Z)))/N
    for (let k = 0; k < N; k++) {
      if (k < BINS) { re[k] = ZLr[k] - ZRi[k]; im[k] = -(ZLi[k] + ZRr[k]); } else {
        const j = N - k;
        re[k] = ZLr[j] + ZRi[j]; im[k] = -(-ZLi[j] + ZRr[j]);
      }
    }
    fft(re, im);
    const c = t * HOP - N / 2;
    for (let i = 0; i < N; i++) {
      const p = c + i;
      if (p < 0 || p >= len) continue;
      const w = WIN[i];
      yL[p] += (re[i] / N) * w; yR[p] += (-im[i] / N) * w; wsum[p] += w * w;
    }
  }
  for (let i = 0; i < len; i++) { const w = wsum[i] > 1e-6 ? wsum[i] : 1; yL[i] /= w; yR[i] /= w; }
  return [yL, yR];
}

async function separate({ id, L, R }) {
  if (!session) throw new Error('분리 모델이 아직 준비되지 않았어요.');
  const t0 = performance.now();
  const n = L.length;
  const vL = new Float32Array(n), vR = new Float32Array(n);
  const step = SEG - OV;
  const starts = [];
  for (let a = 0; a < n; a += step) { starts.push(a); if (a + SEG >= n) break; }
  for (let s = 0; s < starts.length; s++) {
    const a = starts[s], len = Math.min(SEG, n - a);
    const [yL, yR] = await separateSegment(L, R, a, len);
    // linear cross-fade in the overlaps
    const fadeIn = s > 0 ? Math.min(OV, len) : 0;
    const fadeOut = s < starts.length - 1 ? OV : 0;
    for (let i = 0; i < len; i++) {
      let w = 1;
      if (i < fadeIn) w = i / fadeIn;
      if (fadeOut && i >= len - fadeOut) w = Math.min(w, (len - i) / fadeOut);
      vL[a + i] += yL[i] * w; vR[a + i] += yR[i] * w;
    }
    self.postMessage({ id, progress: (s + 1) / starts.length });
  }
  return { result: { L: vL, R: vR, ms: Math.round(performance.now() - t0) }, transfer: [vL.buffer, vR.buffer] };
}

self.onmessage = async (e) => {
  const msg = e.data || {};
  try {
    if (msg.type === 'init') { self.postMessage({ id: msg.id, ok: true, result: await init(msg) }); return; }
    if (msg.type === 'separate') { const { result, transfer } = await separate(msg); self.postMessage({ id: msg.id, ok: true, result }, transfer); return; }
    if (msg.type === 'dispose') { await session?.release?.(); session = null; self.postMessage({ id: msg.id, ok: true, result: true }); return; }
    throw new Error(`unknown message ${msg.type}`);
  } catch (err) {
    self.postMessage({ id: msg.id, ok: false, error: { message: err?.message || String(err), name: err?.name || 'Error' } });
  }
};
