// cover/separate.js — main-thread side of the in-browser vocal separation (Open-Unmix UMX-HQ vocals, MIT).
//   status() → { state:'none'|'downloading'|'ready'|'error', progress, bytes, total, modelBytes, runtimeBytes }
//   download(onProgress, { signal })   model (+ the ONNX Runtime wasm if no other model brought one) → Cache Storage
//   remove()                           deletes the model only (the ORT runtime is shared with the voice model)
//   separate(L, R, { onProgress, signal }) → { L, R } vocal at 44.1 kHz (instrumental = mix − vocal), ms
//   release()                          terminate the worker (ORT session + WASM memory) after use
// Files are cached in voice-studio-models-v1 by js/engine/models.js, so sw.js serves them offline (cache-first).

import { downloadFiles, removeUrls, cachedUrls, MODEL_CACHE } from '../models.js';

export const SEP_BASE = new URL('../../../models/umxhq-vocals/', import.meta.url).href;
const VENDOR_ORT = new URL('../../../vendor/ort/', import.meta.url).href;
const ST_MANIFEST = new URL('../../../models/supertonic3/manifest.json', import.meta.url).href;
// any ORT bundle can run the WASM EP; reuse whichever runtime the voice model already cached
const RUNTIMES = [
  { bundle: 'ort.wasm.min.mjs', files: ['ort-wasm-simd-threaded.mjs', 'ort-wasm-simd-threaded.wasm'], wasm: 'ort-wasm-simd-threaded.wasm' },
  { bundle: 'ort.webgpu.min.mjs', files: ['ort-wasm-simd-threaded.asyncify.mjs', 'ort-wasm-simd-threaded.asyncify.wasm'], wasm: 'ort-wasm-simd-threaded.asyncify.wasm' },
];
const FALLBACK_SIZES = { 'ort-wasm-simd-threaded.wasm': 14848852, 'ort-wasm-simd-threaded.mjs': 24738, 'ort.wasm.min.mjs': 53725 };

let manifest = null;
let st = { state: 'none', progress: 0, bytes: 0, total: 0 };
const listeners = new Set();
let worker = null, seq = 0, initP = null, initInfo = null, dl = null;
const pending = new Map();

const abortErr = () => Object.assign(new Error('취소했어요.'), { name: 'AbortError', code: 'aborted' });
function setState(p) { st = { ...st, ...p }; for (const cb of listeners) { try { cb({ ...st }); } catch (e) { console.error(e); } } }

async function fetchJson(url) {
  let res = null;
  try { res = await fetch(url, { cache: 'no-cache' }); } catch { /* offline */ }
  if (!res || !res.ok) { try { res = await (await caches.open(MODEL_CACHE)).match(url); } catch { res = null; } }
  if (!res) return null;
  try { return await res.json(); } catch { return null; }
}

async function loadManifest() {
  if (!manifest) {
    manifest = await fetchJson(SEP_BASE + 'manifest.json');
    if (!manifest) throw Object.assign(new Error('분리 모델 목록을 불러오지 못했어요. 인터넷 연결을 확인해 주세요.'), { code: 'no-manifest' });
  }
  return manifest;
}

/** Runtime to use: one already cached (the voice model brought it) or the plain WASM build. */
async function pickRuntime() {
  for (const rt of RUNTIMES) {
    const have = await cachedUrls([VENDOR_ORT + rt.wasm]);
    if (have.size) return { ...rt, cached: true };
  }
  return { ...RUNTIMES[0], cached: false };
}

async function fileList() {
  const m = await loadManifest();
  const files = [{ url: SEP_BASE + 'manifest.json', size: 0 }];
  for (const f of m.files) files.push({ url: SEP_BASE + f.path, size: f.size, sha256: f.sha256 });
  const rt = await pickRuntime();
  let sizes = FALLBACK_SIZES;
  if (!rt.cached) { const stm = await fetchJson(ST_MANIFEST); if (stm?.runtime) sizes = { ...FALLBACK_SIZES, ...stm.runtime }; }
  const runtime = rt.files.map((name) => ({ url: VENDOR_ORT + name, size: sizes[name] || 0, runtime: true }));
  return { files: [...files, ...runtime], rt };
}

async function checkReady() {
  try {
    const { files } = await fileList();
    const have = await cachedUrls(files.map((f) => f.url));
    const total = files.reduce((s, f) => s + (f.size || 0), 0);
    const got = files.filter((f) => have.has(f.url)).reduce((s, f) => s + (f.size || 0), 0);
    const modelBytes = files.filter((f) => !f.runtime).reduce((s, f) => s + (f.size || 0), 0);
    const runtimeBytes = files.filter((f) => f.runtime && !have.has(f.url)).reduce((s, f) => s + (f.size || 0), 0);
    setState({ state: files.every((f) => have.has(f.url)) ? 'ready' : 'none', progress: total ? got / total : 0, bytes: got, total, modelBytes, runtimeBytes, error: undefined });
  } catch (e) {
    setState({ state: st.state === 'downloading' ? 'downloading' : 'none', error: e?.message });
  }
  return { ...st };
}

function getWorker() {
  if (worker) return worker;
  worker = new Worker(new URL('./separate.worker.js', import.meta.url), { type: 'module' });
  worker.onmessage = (e) => {
    const { id, ok, result, error, progress } = e.data || {};
    const p = pending.get(id); if (!p) return;
    if (progress !== undefined) { p.onProgress?.(progress); return; }
    pending.delete(id);
    if (ok) p.resolve(result); else p.reject(Object.assign(new Error(error?.message || '분리 작업 오류'), { name: error?.name || 'Error' }));
  };
  worker.onerror = (e) => {
    const err = new Error(e.message || '분리 작업자 오류');
    for (const p of pending.values()) p.reject(err);
    pending.clear(); worker = null; initP = null;
  };
  return worker;
}

function call(type, payload = {}, { transfer, onProgress } = {}) {
  const w = getWorker();
  const id = ++seq;
  return { id, promise: new Promise((resolve, reject) => { pending.set(id, { resolve, reject, onProgress }); w.postMessage({ id, type, ...payload }, transfer || []); }) };
}

function killWorker(reason) {
  if (worker) { worker.terminate(); worker = null; }
  for (const p of pending.values()) p.reject(reason || abortErr());
  pending.clear(); initP = null;
}

async function ensureInit() {
  if (!initP) {
    initP = (async () => {
      const m = await loadManifest();
      const rt = await pickRuntime();
      return call('init', { modelUrl: SEP_BASE + m.files[0].path, vendorBase: VENDOR_ORT, bundle: rt.bundle, wasmFile: rt.wasm, cacheNames: [MODEL_CACHE] }).promise;
    })().then((i) => { initInfo = i; return i; }).catch((e) => { initP = null; throw e; });
  }
  return initP;
}

const separator = {
  id: 'umxhq-vocals',
  label: 'Open-Unmix UMX-HQ (보컬)',
  async status() { return st.state === 'downloading' ? { ...st } : checkReady(); },
  onStatus(cb) { listeners.add(cb); return () => listeners.delete(cb); },
  info() { return initInfo ? { ...initInfo } : null; },

  async download(onProgress = () => {}, { signal } = {}) {
    if (dl) return dl;
    dl = (async () => {
      setState({ state: 'downloading', error: undefined });
      try {
        if (navigator.storage?.persist) navigator.storage.persist().catch(() => {});
        manifest = null;
        const { files } = await fileList();
        await downloadFiles(files, (p) => { setState({ progress: p.total ? p.loaded / p.total : 0, bytes: p.loaded, total: p.total }); onProgress(p); }, { signal });
        setState({ state: 'ready', progress: 1 });
        return checkReady();
      } catch (e) {
        setState({ state: e?.name === 'AbortError' ? 'none' : 'error', error: e?.message || String(e) });
        throw e;
      } finally { dl = null; }
    })();
    return dl;
  },

  async remove() {
    killWorker(new Error('모델을 지웠어요.'));
    initInfo = null;
    const m = await loadManifest().catch(() => null);
    const urls = [SEP_BASE + 'manifest.json', ...(m?.files || []).map((f) => SEP_BASE + f.path)];
    await removeUrls(urls);
    return checkReady();
  },

  /**
   * L/R: Float32Array at 44.1 kHz (copied; the inputs stay usable). Cancelling at any point — while the ORT session
   * is still loading or mid-separation — terminates the worker and rejects with AbortError.
   */
  async separate(L, R, { onProgress, signal } = {}) {
    if (signal?.aborted) throw abortErr();
    let rejectAbort;
    const aborted = new Promise((_, rej) => { rejectAbort = rej; });
    aborted.catch(() => {});
    const onAbort = () => { killWorker(abortErr()); rejectAbort(abortErr()); };
    signal?.addEventListener('abort', onAbort, { once: true });
    try {
      await Promise.race([ensureInit(), aborted]);
      if (signal?.aborted) throw abortErr();
      let Lc = Float32Array.from(L), Rc = Float32Array.from(R || L);
      if (signal?.aborted) throw abortErr();
      const { promise } = call('separate', { L: Lc, R: Rc }, { transfer: [Lc.buffer, Rc.buffer], onProgress });
      Lc = Rc = null;
      return await Promise.race([promise, aborted]);
    } finally { signal?.removeEventListener('abort', onAbort); }
  },

  /** Shut the worker down (frees the ORT session and its WASM heap); the next separate() starts a new one. */
  release() {
    if (!worker) return;
    const w = worker;
    worker = null; initP = null; initInfo = initInfo ? { ...initInfo, released: true } : null;
    for (const p of pending.values()) p.reject(abortErr());
    pending.clear();
    w.terminate();
  },
};

export default separator;
