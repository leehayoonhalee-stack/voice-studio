// llm/local.js — "기기 안 AI": optional on-device LLM (owned by the AI-layer engineer).
// WebLLM (MLC, WebGPU) in a Web Worker, JSON-schema-constrained decoding (XGrammar), so even a small model
// returns valid JSON for our tasks. Weights load at runtime from the official MLC repos on Hugging Face,
// pinned to a commit (we never re-host weights). The compiled model library (.wasm) is vendored in
// vendor/webllm/libs/ so nothing is fetched from GitHub at runtime.
//
// Cache Storage: 'voice-studio-llm-v1/model', 'voice-studio-llm-v1/wasm', 'voice-studio-llm-v1/config'
// (prefix LLM_CACHE_PREFIX) — sw.js must not delete caches starting with 'voice-studio-llm-v1'.
//
// API (default export):
//   capabilities() → { supported, reason?, model, sizeBytes, vramMB }
//   status()       → { state: 'unsupported'|'none'|'downloading'|'ready'|'error', progress, loaded, model, label, sizeBytes, reason?, error? }
//   onStatus(cb)   → unsubscribe
//   download(onProgress, { signal })   downloads (and loads) the model; onProgress({ progress 0..1, text, loaded, total })
//   remove()       deletes the model from the device
//   run(task, { signal }) → { data, model, stats:{ promptTokens, completionTokens, decodeTokPerSec, ms } }
//   unload()       frees GPU memory (keeps the download)
//   setModel(id)   (dev/test) choose another entry of LOCAL_MODELS

const WORKER_URL = new URL('./local.worker.js', import.meta.url);
const LIB_URL = (f) => new URL(`../../../vendor/webllm/libs/${f}`, import.meta.url).href;
const WEBLLM_URL = new URL('../../../vendor/webllm/web-llm.js', import.meta.url).href;
export const LLM_CACHE_PREFIX = 'voice-studio-llm-v1';
const CACHE_NAMES = ['model', 'wasm', 'config'].map((k) => `${LLM_CACHE_PREFIX}/${k}`);

// Chosen after measuring 3 Apache-2.0 candidates in Chrome/WebGPU on an Apple-silicon Mac (2026-12-06):
//   Qwen3.5-2B  1.08 GB, ~28 tok/s — fast but awkward Korean, broken JSON numbers;
//   Qwen3.5-4B  2.39 GB, ~17 tok/s — better lyrics, leaked Han characters, stopped early;
//   Gemma 4 E2B 2.83 GB, ~15 tok/s — most natural Korean for script/lyrics/voice personas → default.
// Size = HF repo total at the pinned commit.
export const LOCAL_MODELS = {
  'gemma-4-e2b': {
    id: 'gemma-4-E2B-it-q4f16_1-MLC',
    label: 'Gemma 4 E2B',
    url: 'https://huggingface.co/mlc-ai/gemma-4-E2B-it-q4f16_1-MLC/resolve/633df598b7a473759367855273c63912c9e2bc9a/',
    lib: 'gemma-4-E2B-it-q4f16_1_cs512-webgpu.wasm',
    vramMB: 3387,
    sizeBytes: 2831e6,
    minMemoryGB: 8,
    thinkingToggle: false,
    manifest: 'mlc-model-manifest.json',
    bufferBytes: 201326592,
    license: 'Apache-2.0 (google/gemma-4-E2B-it)',
  },
};
export const DEFAULT_LOCAL_MODEL = 'gemma-4-e2b';

let modelKey = DEFAULT_LOCAL_MODEL;
let st = { state: 'none', progress: 0, loaded: false };
const listeners = new Set();
let engine = null;
let enginePromise = null;
let worker = null;
let queue = Promise.resolve();
let caps = null;

const M = () => LOCAL_MODELS[modelKey];
function set(patch) {
  st = { ...st, ...patch, model: M().id, label: M().label, sizeBytes: M().sizeBytes };
  for (const cb of listeners) { try { cb({ ...st }); } catch { /* ignore */ } }
}
function appConfig() {
  const m = M();
  const rec = {
    model: m.url,
    model_id: m.id,
    model_lib: LIB_URL(m.lib),
    vram_required_MB: m.vramMB,
    low_resource_required: false,
    overrides: { context_window_size: 4096, ...(m.stop ? { conv_config: { stop_token_ids: m.stop } } : {}) },
  };
  if (m.manifest) rec.model_manifest = m.manifest;
  if (m.bufferBytes) { rec.buffer_size_required_bytes = m.bufferBytes; rec.required_features = ['shader-f16']; }
  return { model_list: [rec], cacheBackend: 'cache' };
}
let libPromise = null;
const lib = () => (libPromise ||= import(WEBLLM_URL).catch((e) => { libPromise = null; throw e; }));
const E = (message, code, extra = {}) => Object.assign(new Error(message), { code, provider: 'local', ...extra });

async function capabilities() {
  if (caps) return caps;
  const m = M();
  const base = { model: m.id, label: m.label, sizeBytes: m.sizeBytes, vramMB: m.vramMB };
  const no = (reason) => (caps = { ...base, supported: false, reason });
  if (typeof caches === 'undefined') return no('이 브라우저는 모델 저장 공간(Cache Storage)을 지원하지 않아요.');
  if (typeof navigator === 'undefined' || !navigator.gpu) return no('이 기기·브라우저는 WebGPU를 지원하지 않아 기기 안 AI를 쓸 수 없어요. 온라인 AI나 간단 초안을 써 주세요.');
  const ua = navigator.userAgent || '';
  const mobile = navigator.userAgentData?.mobile ?? /Android|iPhone|iPad|iPod|Mobile/i.test(ua);
  if (mobile) return no('휴대폰에서는 기기 안 AI 대신 온라인 AI(또는 간단 초안)를 써요. 큰 모델은 데스크톱에서만 돌려요.');
  const mem = navigator.deviceMemory;
  if (mem && mem < m.minMemoryGB) return no(`이 기기의 메모리(${mem}GB)로는 기기 안 AI(${m.label})를 돌리기 어려워요.`);
  let adapter = null;
  try { adapter = await navigator.gpu.requestAdapter({ powerPreference: 'high-performance' }); } catch { /* ignore */ }
  if (!adapter) return no('그래픽(GPU) 장치를 찾지 못해 기기 안 AI를 쓸 수 없어요.');
  if (!adapter.features?.has?.('shader-f16')) return no('이 GPU는 기기 안 AI 모델에 필요한 기능(shader-f16)을 지원하지 않아요.');
  if ((adapter.limits?.maxBufferSize || 0) < 256 * 1024 * 1024) return no('이 GPU의 메모리 한도가 작아 기기 안 AI를 돌릴 수 없어요.');
  return (caps = { ...base, supported: true });
}

async function inCache() {
  try {
    if (!(await caches.has(`${LLM_CACHE_PREFIX}/model`))) return false;
    // cheap check first (works offline without loading the 6 MB WebLLM bundle): the weight index file
    const c = await caches.open(`${LLM_CACHE_PREFIX}/model`);
    for (const f of ['tensor-cache.json', 'ndarray-cache.json']) if (await c.match(new URL(f, M().url).href)) return true;
    const { hasModelInCache } = await lib();
    return await hasModelInCache(M().id, appConfig());
  } catch { return false; }
}

async function refresh() {
  const c = await capabilities();
  if (!c.supported) { set({ state: 'unsupported', reason: c.reason, progress: 0, loaded: false }); return { ...st }; }
  if (st.state === 'downloading') return { ...st };
  const cached = await inCache();
  set({ state: cached ? 'ready' : 'none', progress: cached ? 1 : 0, loaded: !!engine });
  return { ...st };
}

function makeWorker() {
  worker = new Worker(WORKER_URL, { type: 'module' });
  return worker;
}

async function ensureEngine(onProgress, signal) {
  if (engine) return engine;
  if (enginePromise) return enginePromise;
  enginePromise = (async () => {
    const { CreateWebWorkerMLCEngine } = await lib();
    const t0 = performance.now();
    const onAbort = () => { try { worker?.terminate(); } catch { /* ignore */ } };
    signal?.addEventListener('abort', onAbort, { once: true });
    try {
      const eng = await CreateWebWorkerMLCEngine(makeWorker(), M().id, {
        appConfig: appConfig(),
        initProgressCallback: (r) => onProgress?.({ progress: r.progress, text: r.text, ms: performance.now() - t0 }),
      });
      if (signal?.aborted) throw E('취소했어요.', 'aborted');
      engine = eng;
      set({ loaded: true, loadMs: Math.round(performance.now() - t0) });
      return eng;
    } finally {
      signal?.removeEventListener('abort', onAbort);
    }
  })();
  try { return await enginePromise; } catch (e) {
    enginePromise = null; engine = null;
    try { worker?.terminate(); } catch { /* ignore */ }
    worker = null;
    throw mapLocalError(e, signal);
  } finally { if (engine) enginePromise = null; }
}

function mapLocalError(e, signal) {
  if (e?.provider === 'local') return e;
  const msg = String(e?.message || e);
  if (signal?.aborted || e?.name === 'AbortError') return E('취소했어요.', 'aborted');
  if (/QuotaExceeded|quota/i.test(msg)) return E('기기 저장 공간이 부족해 기기 안 AI를 내려받지 못했어요. 공간을 비운 뒤 다시 시도해 주세요.', 'quota');
  if (/Failed to fetch|NetworkError|network/i.test(msg)) return E('기기 안 AI 모델을 내려받지 못했어요. 인터넷 연결을 확인해 주세요.', 'network');
  if (/device.*lost|DeviceLost|out of memory|OOM|allocation/i.test(msg)) return E('GPU 메모리가 부족해 기기 안 AI를 멈췄어요. 다른 탭·앱을 닫고 다시 시도해 주세요.', 'gpu');
  return E('기기 안 AI 오류: ' + msg.slice(0, 200), 'local-error', { cause: e });
}

async function download(onProgress, { signal } = {}) {
  const c = await capabilities();
  if (!c.supported) throw E(c.reason, 'unsupported');
  if (typeof navigator !== 'undefined' && navigator.onLine === false && !(await inCache())) throw E('인터넷에 연결되어 있지 않아 기기 안 AI를 내려받을 수 없어요.', 'offline');
  try {
    const est = await navigator.storage?.estimate?.();
    if (est && est.quota && est.usage != null && est.quota - est.usage < M().sizeBytes * 1.1 && !(await inCache())) {
      throw E(`저장 공간이 부족해요. 기기 안 AI에는 약 ${(M().sizeBytes / 1e9).toFixed(1)}GB가 필요해요.`, 'quota');
    }
    await navigator.storage?.persist?.();
  } catch (e) { if (e?.code === 'quota') throw e; }
  set({ state: 'downloading', progress: 0, error: undefined });
  try {
    await ensureEngine((p) => { set({ progress: p.progress }); onProgress?.({ ...p, total: M().sizeBytes, loaded: Math.round(p.progress * M().sizeBytes) }); }, signal);
    set({ state: 'ready', progress: 1 });
    return { ...st };
  } catch (e) {
    const err = mapLocalError(e, signal);
    set({ state: err.code === 'aborted' ? 'none' : 'error', error: err.message, progress: 0 });
    throw err;
  }
}

async function unload() {
  // capture first: a new worker may be created while we await the old engine's unload
  const eng = engine; const w = worker;
  engine = null; enginePromise = null; worker = null;
  try { await eng?.unload?.(); } catch { /* ignore */ }
  try { w?.terminate(); } catch { /* ignore */ }
  set({ loaded: false });
}

async function remove() {
  await unload();
  try {
    const { deleteModelAllInfoInCache } = await lib();
    if (await caches.has(`${LLM_CACHE_PREFIX}/model`)) await deleteModelAllInfoInCache(M().id, appConfig());
  } catch { /* ignore */ }
  for (const n of CACHE_NAMES) { try { await caches.delete(n); } catch { /* ignore */ } }
  set({ state: (await capabilities()).supported ? 'none' : 'unsupported', progress: 0, loaded: false });
  return { ...st };
}

/** Run a task (see tasks.js) with JSON-schema constrained decoding. */
function run(task, { signal, grammar = true } = {}) {
  const job = queue.then(async () => {
    if (signal?.aborted) throw E('취소했어요.', 'aborted');
    if (!(await inCache()) && !engine) throw E('기기 안 AI 모델이 아직 없어요. 설정 → AI 연결에서 내려받아 주세요.', 'not-downloaded');
    const eng = await ensureEngine(null, signal);
    const t0 = performance.now();
    const onAbort = () => { try { eng.interruptGenerate(); } catch { /* ignore */ } };
    signal?.addEventListener('abort', onAbort, { once: true });
    try {
      const req = {
        messages: [
          { role: 'system', content: grammar ? task.system : `${task.system}\n\n반드시 다음 JSON 스키마에 맞는 JSON 하나만 출력하세요(설명·마크다운 없이):\n${JSON.stringify(task.schema)}` },
          { role: 'user', content: task.user },
        ],
        ...(grammar ? { response_format: { type: 'json_object', schema: JSON.stringify(task.localSchema || task.schema) } } : {}),
        max_tokens: task.localMaxTokens || 1500,
        temperature: task.kind === 'polish' ? 0.2 : 0.7,
        top_p: 0.9,
        frequency_penalty: task.kind === 'polish' ? 0 : 0.3,
      };
      if (M().thinkingToggle) req.extra_body = { enable_thinking: false };
      const r = await eng.chat.completions.create(req);
      if (signal?.aborted) throw E('취소했어요.', 'aborted');
      const choice = r.choices?.[0];
      const u0 = r.usage || {};
      const dbg = { raw: String(choice?.message?.content || '').slice(0, 3000), completionTokens: u0.completion_tokens, decodeTokPerSec: u0.extra?.decode_tokens_per_s };
      if (choice?.finish_reason === 'length') throw E('기기 안 AI의 결과가 너무 길어 끊겼어요. 분량을 줄여 다시 시도해 주세요.', 'max-tokens', dbg);
      const { parseJsonLoose } = await import('./tasks.js');
      let data;
      try { data = parseJsonLoose(choice?.message?.content || ''); } catch { throw E('기기 안 AI의 응답을 읽지 못했어요. 다시 시도해 주세요.', 'bad-json', dbg); }
      const u = r.usage || {};
      return {
        data,
        model: M().id,
        stats: {
          promptTokens: u.prompt_tokens, completionTokens: u.completion_tokens,
          decodeTokPerSec: u.extra?.decode_tokens_per_s ? Math.round(u.extra.decode_tokens_per_s * 10) / 10 : null,
          prefillTokPerSec: u.extra?.prefill_tokens_per_s ? Math.round(u.extra.prefill_tokens_per_s) : null,
          ms: Math.round(performance.now() - t0),
        },
      };
    } catch (e) {
      const err = mapLocalError(e, signal);
      // a broken engine (GPU buffer/device errors, model unloaded) must be rebuilt on the next call
      if (/ModelNotLoaded|mapAsync|device|lost|unmapped/i.test(String(e?.message || e)) || err.code === 'gpu') await unload();
      throw err;
    } finally { signal?.removeEventListener('abort', onAbort); }
  });
  queue = job.catch(() => {});
  return job;
}

const local = {
  id: 'local',
  label: '기기 안 AI',
  capabilities,
  status: refresh,
  onStatus(cb) { listeners.add(cb); return () => listeners.delete(cb); },
  download,
  remove,
  run,
  unload,
  async isReady() { const s = await refresh(); return s.state === 'ready'; },
  async setModel(key) { if (!LOCAL_MODELS[key]) throw new Error('unknown local model ' + key); if (key !== modelKey) { await unload(); modelKey = key; caps = null; } return M(); },
  get modelInfo() { return { key: modelKey, ...M() }; },
};
export default local;
