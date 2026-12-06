// clone-local.js — offline voice cloning backend: Chatterbox Multilingual (Resemble AI, MIT) as ONNX,
// run with transformers.js v4 + onnxruntime-web on WebGPU inside ./clone-local.worker.js.
// Owned by the clone engineer.
//
// default export — backend object (SPEC "백엔드 인터페이스"):
//   id: 'clone-local'
//   status()                       → { state:'unsupported'|'none'|'downloading'|'ready'|'error', progress 0..1, bytes, total, reason?, error? }
//   download(onProgress, {signal}) → fetches the model files once from huggingface.co into Cache Storage
//                                    'voice-studio-clone-v1'; onProgress({ loaded, total, file }) with real byte counts.
//                                    Already-cached files are skipped (resumable per file).
//   remove()                       → deletes that cache and frees the worker
//   synthesize(text, voice, { speed, signal, exaggeration })
//                                  → { pcm: Float32Array, sampleRate: 24000, speedApplied: false }
//                                    `voice` = CustomVoice (engine:'clone-local') with data.cond, as returned by createLocal.
//                                    Speed is NOT applied here (Chatterbox has no speed input) → engine applies playback speed.
//                                    ElevenLabs audio tags ([laughs] …) are stripped. Measured RTF ≈ 1.1–2 on Apple M-series WebGPU.
//   capabilities()                 → { supported, reason?, webgpu, adapter?, ... }   (cached probe)
//   onStatus(cb)                   → unsubscribe; called whenever status() changes
//   dispose()                      → terminate the worker (model stays cached)
//
// named exports:
//   createLocal(ctx, { name, ref, meta })  → Promise<CustomVoice>  (meta.consent === true required)
//       ctx (all optional): { saveVoice?(v) → saved v, onProgress?(p) }
//       ref = recorder Ref ({ blob(wav), pcm?, durationMs }) or a Blob/File of audio.
//       meta: { consent:true (required), gender?, age?, emoji?, color?, description?, spec?,
//               refSeconds? (6–10, default 8: longer = closer timbre but slower), exaggeration? (0–1.5, default 0.5) }
//       First call per app session loads the model into the GPU (~60 s on an M-series Mac); call
//       backend.warmup() early (e.g. when the 내 목소리 tab opens) to hide it.
//       Computes Chatterbox's speaker conditioning once (speech encoder) and stores it in CustomVoice.data.cond,
//       so synthesis never re-processes the reference.
//   MODEL_FILES, MODEL_ID, MODEL_REVISION, CACHE_NAME, TOTAL_BYTES
//
// Persistence: only Cache Storage 'voice-studio-clone-v1' (model weights). Voices are persisted by the caller
// (ctx.saveVoice / engine.voices.save).

import { stripAudioTags } from './eleven.js';

export const MODEL_ID = 'onnx-community/chatterbox-multilingual-ONNX';
export const MODEL_REVISION = '452d3f434aa592098f1eedac9099f33642ab2da5';
export const CACHE_NAME = 'voice-studio-clone-v1';
const HF = 'https://huggingface.co';
const SAMPLE_RATE = 24000;
// Reference length fed to the speech encoder. Chatterbox uses ≤10 s (S3Gen) / 6 s (T3). Measured on an M-series Mac
// (WebGPU): the conditional decoder dominates synthesis time and scales with the reference length —
// 10 s ref → RTF ≈ 1.6–2.1, 6 s → RTF ≈ 1.1. Default 8 s; meta.refSeconds (6–10) overrides.
const DEFAULT_REF_SECONDS = 8;

// Exact sizes from the HF tree at MODEL_REVISION (WebGPU set: q4f16 language model, fp32 rest).
export const MODEL_FILES = [
  { path: 'tokenizer.json', size: 71798 },
  { path: 'tokenizer_config.json', size: 244 },
  { path: 'generation_config.json', size: 93 },
  { path: 'onnx/embed_tokens.onnx', size: 13286 },
  { path: 'onnx/embed_tokens.onnx_data', size: 68390912 },
  { path: 'onnx/language_model_q4f16.onnx', size: 229388 },
  { path: 'onnx/language_model_q4f16.onnx_data', size: 304737408 },
  { path: 'onnx/conditional_decoder.onnx', size: 6350448 },
  { path: 'onnx/conditional_decoder.onnx_data', size: 533970816 },
  { path: 'onnx/speech_encoder.onnx', size: 1184608 },
  { path: 'onnx/speech_encoder.onnx_data', size: 591274880 },
];
export const TOTAL_BYTES = MODEL_FILES.reduce((s, f) => s + f.size, 0); // 1,506,223,881 B ≈ 1.5 GB
const fileUrl = (p) => `${HF}/${MODEL_ID}/resolve/${MODEL_REVISION}/${p}`;

const MSG = {
  noWebGPU: '이 브라우저는 WebGPU를 지원하지 않아 오프라인 복제를 쓸 수 없어요. 맥·PC의 최신 Chrome/Edge(또는 Safari 26 이상)를 쓰거나 온라인 복제(ElevenLabs)를 이용해 주세요.',
  noAdapter: '그래픽 장치(GPU)를 사용할 수 없어 오프라인 복제를 쓸 수 없어요. 온라인 복제(ElevenLabs)를 이용해 주세요.',
  mobile: '휴대폰·태블릿은 메모리가 부족해 오프라인 복제(약 1.5GB 모델)를 지원하지 않아요. 온라인 복제(ElevenLabs)를 이용해 주세요.',
  lowMem: '이 기기는 메모리가 부족해(4GB 미만) 오프라인 복제를 쓸 수 없어요. 온라인 복제(ElevenLabs)를 이용해 주세요.',
  smallGpu: '그래픽 메모리 한도가 작아 오프라인 복제 모델을 올릴 수 없어요. 온라인 복제(ElevenLabs)를 이용해 주세요.',
  noCache: '이 브라우저는 모델 저장(Cache Storage)을 지원하지 않아요(사생활 보호 모드인지 확인해 주세요).',
  quota: '저장 공간이 부족해요. 오프라인 복제 모델은 약 1.5GB가 필요해요. 공간을 비운 뒤 다시 시도해 주세요.',
  offline: '인터넷에 연결되어 있지 않아 모델을 받을 수 없어요. 처음 한 번은 인터넷(와이파이 권장)이 필요해요.',
  notReady: '오프라인 복제 모델을 먼저 내려받아 주세요(설정 → 오프라인 준비).',
  consent: '본인 목소리이거나 당사자의 동의를 받았다는 확인(동의 체크)이 필요해요.',
  noName: '목소리 이름을 입력해 주세요.',
  noRef: '기준 음성(녹음 또는 파일)이 필요해요.',
  shortRef: '기준 음성이 너무 짧아요(최소 3초). 10~30초 정도 녹음해 주세요.',
  aborted: '취소했어요.',
  gpuLost: '그래픽 장치 오류로 합성이 중단됐어요. 다시 시도해 주세요(계속되면 앱을 새로고침해 주세요).',
  emptyText: '읽을 문장을 입력해 주세요.',
  badVoice: '이 목소리에는 오프라인 복제 정보가 없어요. 기준 음성으로 다시 만들어 주세요.',
};

const kerr = (message, code, cause) => Object.assign(new Error(message), { code, cause });

// ------------------------------------------------------------------ status
const state = {
  state: 'none', progress: 0, bytes: 0, total: TOTAL_BYTES, reason: undefined, error: undefined,
  device: null, loaded: false,
};
const statusListeners = new Set();
let checkedOnce = false;
function setState(patch) {
  Object.assign(state, patch);
  const s = publicStatus();
  for (const cb of statusListeners) { try { cb(s); } catch { /* ignore */ } }
}
function publicStatus() {
  const s = { state: state.state, progress: state.progress, bytes: state.bytes, total: state.total };
  if (state.reason) s.reason = state.reason;
  if (state.error) s.error = state.error;
  if (state.device) s.device = state.device;
  s.loaded = state.loaded;
  return s;
}

// ------------------------------------------------------------------ capability probe
let capsPromise = null;
function isMobileUA() {
  const ua = navigator.userAgent || '';
  const iPadOS = /Macintosh/.test(ua) && (navigator.maxTouchPoints || 0) > 1;
  return /Android|iPhone|iPad|iPod|Mobile/i.test(ua) || iPadOS || navigator.userAgentData?.mobile === true;
}
async function capabilities({ allowMobile = false } = {}) {
  if (!capsPromise) {
    capsPromise = (async () => {
      const caps = { supported: false, webgpu: !!navigator.gpu, isMobile: isMobileUA(), deviceMemory: navigator.deviceMemory || null };
      if (typeof caches === 'undefined') return { ...caps, reason: MSG.noCache, reasonCode: 'no-cache' };
      if (!navigator.gpu) return { ...caps, reason: MSG.noWebGPU, reasonCode: 'no-webgpu' };
      let adapter = null;
      try { adapter = await navigator.gpu.requestAdapter({ powerPreference: 'high-performance' }); } catch { adapter = null; }
      if (!adapter) return { ...caps, reason: MSG.noAdapter, reasonCode: 'no-adapter' };
      const info = adapter.info || {};
      caps.adapter = { vendor: info.vendor || '', architecture: info.architecture || '' };
      caps.maxBufferSize = Number(adapter.limits?.maxBufferSize || 0);
      caps.shaderF16 = !!adapter.features?.has?.('shader-f16');
      if (caps.isMobile && !allowMobile) return { ...caps, reason: MSG.mobile, reasonCode: 'mobile' };
      if (caps.deviceMemory && caps.deviceMemory < 4) return { ...caps, reason: MSG.lowMem, reasonCode: 'low-memory' };
      if (caps.maxBufferSize && caps.maxBufferSize < 256 * 1024 * 1024) return { ...caps, reason: MSG.smallGpu, reasonCode: 'small-gpu' };
      caps.supported = true;
      return caps;
    })();
  }
  return capsPromise;
}

// ------------------------------------------------------------------ cache helpers
async function cachedFiles() {
  if (typeof caches === 'undefined' || !(await caches.has(CACHE_NAME))) return new Map();
  const cache = await caches.open(CACHE_NAME);
  const out = new Map();
  await Promise.all(MODEL_FILES.map(async (f) => {
    const r = await cache.match(fileUrl(f.path));
    if (r) {
      const len = Number(r.headers.get('content-length') || r.headers.get('x-vs-size') || 0);
      if (!len || len === f.size) out.set(f.path, f.size);
    }
  }));
  return out;
}

async function refreshStatus() {
  const caps = await capabilities();
  if (!caps.supported) { setState({ state: 'unsupported', reason: caps.reason, progress: 0, bytes: 0 }); return publicStatus(); }
  if (state.state === 'downloading') return publicStatus();
  const have = await cachedFiles();
  const bytes = [...have.values()].reduce((s, n) => s + n, 0);
  const complete = have.size === MODEL_FILES.length;
  setState({ state: complete ? 'ready' : 'none', bytes, progress: bytes / TOTAL_BYTES, reason: undefined, error: complete ? undefined : state.error });
  return publicStatus();
}

// ------------------------------------------------------------------ download
let downloadPromise = null;
async function download(onProgress, { signal } = {}) {
  if (downloadPromise) return downloadPromise;
  downloadPromise = (async () => {
    const caps = await capabilities();
    if (!caps.supported) throw kerr(caps.reason, caps.reasonCode || 'unsupported');
    if (typeof navigator !== 'undefined' && navigator.onLine === false) throw kerr(MSG.offline, 'offline');
    try { await navigator.storage?.persist?.(); } catch { /* best effort */ }
    const est = await navigator.storage?.estimate?.().catch(() => null);
    const cache = await caches.open(CACHE_NAME);
    const have = await cachedFiles();
    const need = MODEL_FILES.filter((f) => !have.has(f.path));
    const needBytes = need.reduce((s, f) => s + f.size, 0);
    if (est && est.quota && est.quota - (est.usage || 0) < needBytes * 1.05) throw kerr(MSG.quota, 'quota');

    let done = [...have.values()].reduce((s, n) => s + n, 0);
    const emit = (file) => {
      setState({ state: 'downloading', bytes: done, progress: done / TOTAL_BYTES, error: undefined });
      try { onProgress?.({ loaded: done, total: TOTAL_BYTES, file }); } catch { /* ignore */ }
    };
    emit(need[0]?.path || null);

    for (const f of need) {
      if (signal?.aborted) throw kerr(MSG.aborted, 'aborted');
      const url = fileUrl(f.path);
      let res;
      try {
        res = await fetch(url, { signal, mode: 'cors', credentials: 'omit', cache: 'no-store' });
      } catch (e) {
        if (signal?.aborted) throw kerr(MSG.aborted, 'aborted', e);
        throw kerr(navigator.onLine === false ? MSG.offline : `모델 파일을 받지 못했어요(${f.path}). 인터넷 연결을 확인하고 다시 시도해 주세요.`, 'network', e);
      }
      if (!res.ok || !res.body) throw kerr(`모델 서버 응답 오류(${res.status}) — ${f.path}. 잠시 후 다시 시도해 주세요.`, 'http-' + res.status);
      const base = done;
      let got = 0, lastEmit = 0;
      const reader = res.body.getReader();
      const counted = new ReadableStream({
        async pull(controller) {
          const { done: end, value } = await reader.read();
          if (end) { controller.close(); return; }
          got += value.byteLength;
          done = base + got;
          const now = performance.now();
          if (now - lastEmit > 150) { lastEmit = now; emit(f.path); }
          controller.enqueue(value);
        },
        cancel(reason) { reader.cancel(reason); },
      });
      const headers = new Headers({
        'content-type': res.headers.get('content-type') || 'application/octet-stream',
        'content-length': String(f.size),
        'x-vs-size': String(f.size),
      });
      try {
        await cache.put(url, new Response(counted, { status: 200, headers }));
      } catch (e) {
        if (signal?.aborted) throw kerr(MSG.aborted, 'aborted', e);
        if (e?.name === 'QuotaExceededError') throw kerr(MSG.quota, 'quota', e);
        throw kerr(`모델 파일 저장 중 오류가 났어요(${f.path}): ${e?.message || e}`, 'cache-put', e);
      }
      if (got !== f.size) {
        await cache.delete(url);
        throw kerr(`모델 파일 크기가 맞지 않아요(${f.path}: ${got}/${f.size}). 다시 시도해 주세요.`, 'size-mismatch');
      }
      done = base + f.size;
      emit(f.path);
    }
    setState({ state: 'ready', bytes: TOTAL_BYTES, progress: 1, error: undefined });
    try { onProgress?.({ loaded: TOTAL_BYTES, total: TOTAL_BYTES, file: null }); } catch { /* ignore */ }
    return publicStatus();
  })();
  try {
    return await downloadPromise;
  } catch (e) {
    const aborted = e?.code === 'aborted';
    // keep fully-downloaded files; report what we have
    const have = await cachedFiles().catch(() => new Map());
    const bytes = [...have.values()].reduce((s, n) => s + n, 0);
    setState({ state: aborted ? 'none' : 'error', error: aborted ? undefined : e.message, bytes, progress: bytes / TOTAL_BYTES });
    throw e;
  } finally {
    downloadPromise = null;
  }
}

async function remove() {
  dispose();
  if (typeof caches !== 'undefined') await caches.delete(CACHE_NAME);
  setState({ state: 'none', bytes: 0, progress: 0, error: undefined, loaded: false, device: null });
  checkedOnce = false;
  await refreshStatus().catch(() => {});
}

// ------------------------------------------------------------------ worker RPC
let worker = null;
let seq = 0;
const pending = new Map();
const progressListeners = new Set();
function getWorker() {
  if (worker) return worker;
  worker = new Worker(new URL('./clone-local.worker.js', import.meta.url), { type: 'module', name: 'clone-local' });
  worker.addEventListener('message', (e) => {
    const m = e.data || {};
    if (m.type === 'progress') { for (const cb of progressListeners) { try { cb(m); } catch { /* ignore */ } } return; }
    const p = pending.get(m.id);
    if (!p) return;
    pending.delete(m.id);
    if (m.ok) p.resolve(m.result);
    else p.reject(Object.assign(new Error(m.error?.message || 'worker error'), { code: m.error?.code, workerStack: m.error?.stack }));
  });
  worker.addEventListener('error', (e) => {
    const err = kerr('오프라인 복제 작업자 오류: ' + (e.message || '알 수 없음'), 'worker-crash');
    for (const p of pending.values()) p.reject(err);
    pending.clear();
    worker = null; workerLoad = null;
    setState({ loaded: false, device: null });
  });
  return worker;
}
function call(type, payload = {}, transfer = []) {
  const w = getWorker();
  const id = ++seq;
  return new Promise((resolve, reject) => {
    pending.set(id, { resolve, reject });
    w.postMessage({ id, type, ...payload }, transfer);
  });
}
function dispose() {
  if (worker) { worker.terminate(); worker = null; }
  for (const p of pending.values()) p.reject(kerr(MSG.aborted, 'aborted'));
  pending.clear();
  workerLoad = null;
  setState({ loaded: false, device: null });
}

let workerLoad = null;
async function ensureLoaded() {
  if (state.state !== 'ready') await refreshStatus();
  if (state.state === 'unsupported') throw kerr(state.reason || MSG.noWebGPU, 'unsupported');
  if (state.state !== 'ready') throw kerr(MSG.notReady, 'not-downloaded');
  if (!workerLoad) {
    workerLoad = call('load', { device: 'webgpu' }).then((r) => { setState({ loaded: true, device: r.device }); return r; })
      .catch((e) => { workerLoad = null; throw kerr('오프라인 복제 모델을 불러오지 못했어요: ' + e.message, e.code || 'load-failed', e); });
  }
  return workerLoad;
}

// Serialise GPU jobs (one generation at a time) and support abort between jobs.
let queue = Promise.resolve();
function enqueue(job, signal) {
  const run = queue.then(async () => {
    if (signal?.aborted) throw kerr(MSG.aborted, 'aborted');
    return job();
  });
  queue = run.catch(() => {});
  if (!signal) return run;
  return new Promise((resolve, reject) => {
    const onAbort = () => reject(kerr(MSG.aborted, 'aborted'));
    signal.addEventListener('abort', onAbort, { once: true });
    run.then(resolve, reject).finally(() => signal.removeEventListener('abort', onAbort));
  });
}

// ------------------------------------------------------------------ audio helpers
async function refToPcm24k(ref) {
  if (ref?.pcm instanceof Float32Array && (ref.sampleRate || SAMPLE_RATE) === SAMPLE_RATE) return ref.pcm;
  const blob = ref instanceof Blob ? ref : ref?.blob;
  if (!(blob instanceof Blob)) throw kerr(MSG.noRef, 'no-ref');
  const { decodeToAudioBuffer, processAudioBuffer } = await import('../recorder.js');
  const ab = await decodeToAudioBuffer(await blob.arrayBuffer());
  return processAudioBuffer(ab).pcm;
}

/** Split very long text at sentence / comma boundaries (engine already splits sentences; this is a safety net). */
function splitText(text, max = 150) {
  const t = String(text || '').replace(/\s+/g, ' ').trim();
  if (t.length <= max) return t ? [t] : [];
  const sentences = t.match(/[^.!?。？！…]+[.!?。？！…]*\s*/g) || [t];
  const out = [];
  for (let s of sentences) {
    s = s.trim();
    while (s.length > max) {
      let cut = Math.max(s.lastIndexOf(',', max), s.lastIndexOf(' ', max));
      if (cut < max * 0.4) cut = max;
      out.push(s.slice(0, cut + 1).trim());
      s = s.slice(cut + 1).trim();
    }
    if (s) out.push(s);
  }
  return out;
}

function trimTail(pcm, sr) {
  // drop trailing near-silence beyond 120 ms (the decoder appends silence tokens)
  const thr = 0.003, keep = Math.round(0.12 * sr);
  let end = pcm.length;
  while (end > 0 && Math.abs(pcm[end - 1]) < thr) end--;
  return end + keep < pcm.length ? pcm.slice(0, end + keep) : pcm;
}

// ------------------------------------------------------------------ public API
function newId() {
  const r = (globalThis.crypto?.randomUUID?.() || (Date.now().toString(36) + Math.random().toString(36).slice(2))).replace(/-/g, '');
  return 'v_' + r.slice(0, 12);
}

export async function createLocal(ctx = {}, { name, ref, meta = {} } = {}) {
  if (!meta || meta.consent !== true) throw kerr(MSG.consent, 'consent-required');
  if (!name || !String(name).trim()) throw kerr(MSG.noName, 'no-name');
  if (!ref) throw kerr(MSG.noRef, 'no-ref');
  const pcmFull = await refToPcm24k(ref);
  if (pcmFull.length < 3 * SAMPLE_RATE) throw kerr(MSG.shortRef, 'ref-too-short');
  // Take the first refMax seconds of (already trimmed, pause-shortened) speech.
  const refMax = Math.min(10, Math.max(6, Number(meta.refSeconds) || DEFAULT_REF_SECONDS));
  const pcm = pcmFull.length > refMax * SAMPLE_RATE ? pcmFull.slice(0, refMax * SAMPLE_RATE) : new Float32Array(pcmFull);
  const refSeconds = Math.round((pcm.length / SAMPLE_RATE) * 10) / 10; // before the buffer is transferred
  ctx.onProgress?.({ phase: 'load' });
  await ensureLoaded();
  ctx.onProgress?.({ phase: 'encode' });
  const { cond, ms } = await enqueue(() => call('encode', { pcm }, [pcm.buffer]));
  const refBlob = ref instanceof Blob ? ref : ref.blob;
  const voice = {
    id: newId(),
    name: String(name).trim(),
    engine: 'clone-local',
    gender: meta.gender || 'neutral',
    age: meta.age || '30s',
    emoji: meta.emoji || '🎙️',
    color: meta.color || '#7c5cff',
    description: meta.description || '',
    createdAt: Date.now(),
    refAudio: refBlob || null,
    data: {
      model: MODEL_ID,
      revision: MODEL_REVISION,
      language: 'ko',
      exaggeration: typeof meta.exaggeration === 'number' ? meta.exaggeration : 0.5,
      cond, // { audio_features, audio_tokens, speaker_embeddings, speaker_features } as { type, dims, data }
      refSeconds,
      encodeMs: ms,
    },
    spec: meta.spec || { speed: 1.0, pitch: 0, volume: 1.0, quality: 'normal', effects: {} },
    consent: { given: true, at: Date.now(), source: meta.source || 'unknown' },
  };
  return ctx.saveVoice ? (await ctx.saveVoice(voice)) || voice : voice;
}

async function synthesize(text, voice, { speed, signal, exaggeration } = {}) {
  const cond = voice?.data?.cond;
  if (!cond) throw kerr(MSG.badVoice, 'bad-voice');
  const parts = splitText(stripAudioTags(text)); // ElevenLabs-style [laughs] tags must never be read aloud
  if (!parts.length) throw kerr(MSG.emptyText, 'empty-text');
  await ensureLoaded();
  const ex = typeof exaggeration === 'number' ? exaggeration : (voice.data.exaggeration ?? 0.5);
  const outs = [];
  for (const part of parts) {
    if (signal?.aborted) throw kerr(MSG.aborted, 'aborted');
    let r;
    try {
      r = await enqueue(() => call('generate', { text: part, cond, language: voice.data.language || 'ko', exaggeration: ex }), signal);
    } catch (e) {
      if (e.code === 'aborted') throw e;
      if (/device.*lost|GPUDevice|mapAsync/i.test(e.message)) { dispose(); throw kerr(MSG.gpuLost, 'gpu-lost', e); }
      throw e;
    }
    outs.push(trimTail(r.pcm, r.sampleRate));
  }
  const gap = Math.round(0.18 * SAMPLE_RATE);
  const total = outs.reduce((s, p) => s + p.length, 0) + gap * (outs.length - 1);
  const pcm = new Float32Array(total);
  let o = 0;
  outs.forEach((p, i) => { pcm.set(p, o); o += p.length + (i < outs.length - 1 ? gap : 0); });
  return { pcm, sampleRate: SAMPLE_RATE, speedApplied: false };
}

const backend = {
  id: 'clone-local',
  async status() {
    if (!checkedOnce || state.state === 'none' || state.state === 'error') { checkedOnce = true; return refreshStatus(); }
    return publicStatus();
  },
  download,
  remove,
  synthesize,
  capabilities,
  onStatus(cb) { statusListeners.add(cb); return () => statusListeners.delete(cb); },
  onWorkerProgress(cb) { progressListeners.add(cb); return () => progressListeners.delete(cb); },
  /** Preload the model into the GPU (optional; synthesize/createLocal do it lazily). */
  warmup: ensureLoaded,
  dispose,
  createLocal,
};

export default backend;
