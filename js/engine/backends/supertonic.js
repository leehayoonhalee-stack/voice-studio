// supertonic.js — offline preset-voice backend (Supertone Supertonic 3, OpenRAIL-M weights). Engine owner.
// Main-thread proxy for ./supertonic.worker.js. Implements the SPEC backend interface:
//   id: 'supertonic', nativeSpeed: true
//   status()                    → { state:'none'|'downloading'|'ready'|'error', progress, bytes, total, error?, ep? }
//   download(onProgress, {signal}) → models/supertonic3/* (per manifest.json) + the ORT runtime this device needs
//   remove()                    → deletes cached files, terminates the worker
//   synthesize(text, ref, { speed, quality, signal, seed }) → { pcm, sampleRate: 44100, speedApplied: true, ms, ep }
//      ref = { engine:'supertonic', style:'F1'..'M5', mix?: { F1:0.6, F3:0.4 } }. speed 1.0 ≙ Supertonic default 1.05.
//      mix: style_ttl/style_dp are mixed linearly; renormalised to sum 1; unknown keys ignored; empty/invalid mix → plain `style`.
//      Weights may be negative (style extrapolation, e.g. { F1:0.3, …, M1:-0.1, … } = "further from the male styles"): at least one
//      positive weight, raw weights clamped to -1..2, and after renormalisation the negative weights total at most -0.8
//      (measured: up to -0.5 keeps UTMOS ≥ the positive mixes; larger extrapolation drifts off the model's voice manifold).
//   onStatus(cb) → unsubscribe;   info() → { ep, loadMs, threads, adapter }
// Only one synthesis runs at a time (queued) — ORT sessions are not re-entrant.

import { downloadFiles, removeUrls, cachedUrls, MODEL_CACHE } from '../models.js';
import { fnv1a } from '../audio-utils.js';

export const MODEL_BASE = new URL('../../../models/supertonic3/', import.meta.url).href;
export const VENDOR_ORT = new URL('../../../vendor/ort/', import.meta.url).href;
export const STYLES = ['F1', 'F2', 'F3', 'F4', 'F5', 'M1', 'M2', 'M3', 'M4', 'M5'];
/** Normalise a style mix → { F1: 0.6, F3: 0.4 } with weights summing to 1, or null. */
export function normalizeMix(mix) {
  if (!mix || typeof mix !== 'object') return null;
  let e = Object.entries(mix).filter(([k, w]) => STYLES.includes(k) && Number.isFinite(+w) && Math.abs(+w) >= 1e-6).map(([k, w]) => [k, Math.min(2, Math.max(-1, +w))]);
  const pos = e.reduce((s, [, w]) => s + (w > 0 ? w : 0), 0);
  let neg = e.reduce((s, [, w]) => s + (w < 0 ? -w : 0), 0);
  if (!e.length || pos <= 0) return null;
  // cap extrapolation: negatives ≤ 0.8 of the renormalised total (neg / (pos - neg) ≤ 0.8 ⇔ neg ≤ pos * 4/9)
  if (neg > pos * 4 / 9) { const k = (pos * 4 / 9) / neg; e = e.map(([n, w]) => [n, w < 0 ? w * k : w]); neg = pos * 4 / 9; }
  const sum = pos - neg;
  const out = {};
  for (const [k, w] of e.sort(([a], [b]) => a.localeCompare(b))) out[k] = Math.round((w / sum) * 1e6) / 1e6;
  return out;
}
/** Stable key for a supertonic VoiceRef (used for caching and seeding). */
export function styleKey(ref) {
  const m = normalizeMix(ref?.mix);
  if (!m || Object.keys(m).length === 1 && m[ref?.style || 'F1']) return ref?.style || (m ? Object.keys(m)[0] : 'F1');
  return Object.entries(m).map(([k, w]) => `${k}${w}`).join('+');
}
// Denoising steps. Measured (10 voices x Korean sentences, vs 32-step reference): 4 steps lowers HNR by ~1.4 dB
// (audibly noisier); 6, 8, 12, 16 steps all have the same HNR, mel distance to 32 steps 5.2 / 3.9 / 2.5 / 2.2 dB
// (seed-to-seed variation is ~14 dB). So 'normal' = 8 (6 on the slow WASM path), 'high' = 12 gives little extra.
export const STEPS = { fast: 4, normal: 8, high: 12 };
const WASM_NORMAL_STEPS = 6;
const BASE_SPEED = 1.05;
const RUNTIME = {
  webgpu: ['ort.webgpu.min.mjs', 'ort-wasm-simd-threaded.asyncify.mjs', 'ort-wasm-simd-threaded.asyncify.wasm'],
  wasm: ['ort.wasm.min.mjs', 'ort-wasm-simd-threaded.mjs', 'ort-wasm-simd-threaded.wasm'],
};

let st = { state: 'none', progress: 0, bytes: 0, total: 0 };
const listeners = new Set();
let manifest = null;
let worker = null, seq = 0;
const pending = new Map();
let initPromise = null, initInfo = null;
let queue = Promise.resolve();
let prefer = 'auto';

function setState(patch) {
  st = { ...st, ...patch };
  for (const cb of listeners) { try { cb({ ...st }); } catch (e) { console.error(e); } }
}

function getWorker() {
  if (worker) return worker;
  worker = new Worker(new URL('./supertonic.worker.js', import.meta.url), { type: 'module' });
  worker.onmessage = (e) => {
    const { id, ok, result, error } = e.data || {};
    const p = pending.get(id); if (!p) return;
    pending.delete(id);
    if (ok) p.resolve(result);
    else p.reject(Object.assign(new Error(error?.message || 'worker error'), { name: error?.name || 'Error' }));
  };
  worker.onerror = (e) => {
    const err = new Error(e.message || 'Supertonic 작업자 오류');
    for (const p of pending.values()) p.reject(err);
    pending.clear(); worker = null; initPromise = null;
  };
  return worker;
}

function call(type, payload = {}, transfer) {
  const w = getWorker();
  const id = ++seq;
  return { id, promise: new Promise((resolve, reject) => { pending.set(id, { resolve, reject }); w.postMessage({ id, type, ...payload }, transfer || []); }) };
}

export async function loadManifest() {
  if (manifest) return manifest;
  let res = null;
  try { res = await fetch(MODEL_BASE + 'manifest.json', { cache: 'no-cache' }); } catch { /* offline */ }
  if (!res || !res.ok) {
    try { res = await (await caches.open(MODEL_CACHE)).match(MODEL_BASE + 'manifest.json'); } catch { res = null; }
  }
  if (!res) throw new Error('모델 목록(manifest.json)을 불러오지 못했어요. 인터넷 연결을 확인해 주세요.');
  manifest = await res.json();
  return manifest;
}

/** WebGPU usable inside a worker on this device? (cached) */
let probeResult = null;
export async function probe() {
  if (!probeResult) probeResult = await call('probe').promise.catch(() => ({ webgpu: false }));
  return probeResult;
}

async function fileList() {
  const m = await loadManifest();
  const p = prefer === 'wasm' ? { webgpu: false } : await probe();
  const rt = RUNTIME[p.webgpu ? 'webgpu' : 'wasm'];
  const files = [{ url: MODEL_BASE + 'manifest.json', size: 0 }];
  for (const f of m.files) files.push({ url: MODEL_BASE + f.path, size: f.size, sha256: f.sha256 });
  for (const name of rt) files.push({ url: VENDOR_ORT + name, size: (m.runtime && m.runtime[name]) || 0 });
  return files;
}

async function checkReady() {
  try {
    const files = await fileList();
    const have = await cachedUrls(files.map((f) => f.url));
    const total = files.reduce((s, f) => s + (f.size || 0), 0);
    const got = files.filter((f) => have.has(f.url)).reduce((s, f) => s + (f.size || 0), 0);
    const ready = files.every((f) => have.has(f.url));
    setState({ state: ready ? 'ready' : 'none', progress: total ? got / total : 0, bytes: got, total });
  } catch (e) {
    setState({ state: 'none', progress: 0 });
  }
  return { ...st };
}

function ensureInit() {
  if (!initPromise) {
    const m = manifest;
    const files = {};
    for (const k of ['dp', 'te', 've', 'vo']) files[k] = m.models[k];
    initPromise = call('init', { modelBase: MODEL_BASE, vendorBase: VENDOR_ORT, files, cacheNames: [MODEL_CACHE], prefer }).promise
      .then((info) => { initInfo = info; setState({ ep: info.ep }); return info; })
      .catch((e) => { initPromise = null; throw e; });
  }
  return initPromise;
}

const backend = {
  id: 'supertonic',
  nativeSpeed: true,
  // In VoiceSpec units (1.0 = default pace). Measured: Supertonic speeds speech up linearly to ≥1.6, but below
  // ~0.9 it mostly pads silence instead of talking slower, so slower tempos are finished with WSOLA in the engine.
  speedRange: [0.9 / BASE_SPEED, 2.2 / BASE_SPEED],
  styles: STYLES,
  setPreference(p) { prefer = ['auto', 'webgpu', 'wasm'].includes(p) ? p : 'auto'; },

  async status() {
    if (st.state === 'downloading') return { ...st };
    if (st.state === 'none' || st.state === 'ready') return checkReady();
    return { ...st };
  },
  onStatus(cb) { listeners.add(cb); return () => listeners.delete(cb); },
  info() { return initInfo ? { ...initInfo } : null; },
  probe,

  async download(onProgress = () => {}, { signal } = {}) {
    if (st.state === 'downloading' && backend._dl) return backend._dl;
    backend._dl = (async () => {
      setState({ state: 'downloading', error: undefined });
      try {
        if (navigator.storage?.persist) navigator.storage.persist().catch(() => {});
        manifest = null;
        const files = await fileList();
        await downloadFiles(files, (p) => {
          setState({ progress: p.total ? p.loaded / p.total : 0, bytes: p.loaded, total: p.total });
          onProgress(p);
        }, { signal });
        setState({ state: 'ready', progress: 1 });
        return { ...st };
      } catch (e) {
        setState({ state: e?.name === 'AbortError' ? 'none' : 'error', error: e?.message || String(e) });
        throw e;
      } finally { backend._dl = null; }
    })();
    return backend._dl;
  },

  async remove() {
    try {
      const files = await fileList();
      await removeUrls(files.map((f) => f.url));
      // also drop the other runtime variant if it was cached
      await removeUrls([...RUNTIME.webgpu, ...RUNTIME.wasm].map((n) => VENDOR_ORT + n));
    } finally {
      if (worker) { worker.terminate(); worker = null; }
      initPromise = null; initInfo = null; probeResult = null;
      setState({ state: 'none', progress: 0, bytes: 0, ep: undefined });
    }
  },

  /** Load the ONNX sessions now (otherwise done on first synthesize). */
  async warmup() { await loadManifest(); return ensureInit(); },

  async synthesize(text, ref, { speed = 1, quality = 'normal', signal, seed } = {}) {
    const mix = normalizeMix(ref?.mix);
    let style = ref?.style || (mix ? Object.keys(mix).sort((a, b) => mix[b] - mix[a])[0] : 'F1');
    if (!STYLES.includes(style)) {
      if (!mix) throw new Error(`알 수 없는 기본 목소리: ${style}`);
      style = Object.keys(mix)[0];
    }
    const skey = styleKey({ style, mix });
    const job = queue.then(async () => {
      if (signal?.aborted) throw Object.assign(new Error('취소됨'), { name: 'AbortError' });
      await loadManifest();
      await ensureInit();
      const steps = quality === 'normal' && initInfo?.ep === 'wasm' ? WASM_NORMAL_STEPS : (STEPS[quality] || STEPS.normal);
      const s = Math.min(2.2, Math.max(0.45, BASE_SPEED * speed));
      const { id, promise } = call('synth', { text, style, mix, steps, speed: s, seed: seed ?? fnv1a(`${skey}|${text}`), lang: 'ko' });
      const onAbort = () => worker?.postMessage({ id: ++seq, type: 'cancel', target: id });
      signal?.addEventListener('abort', onAbort, { once: true });
      try {
        const r = await promise;
        return { pcm: r.pcm, sampleRate: r.sampleRate, speedApplied: true, ms: r.ms, ep: r.ep };
      } finally { signal?.removeEventListener('abort', onAbort); }
    });
    queue = job.catch(() => {});
    return job;
  },
};

export default backend;
