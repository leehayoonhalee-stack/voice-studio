// clone-local.worker.js — Chatterbox Multilingual (ONNX) inference worker (module worker).
// Owned by the clone engineer. Spawned only by ./clone-local.js:
//   new Worker(new URL('./clone-local.worker.js', import.meta.url), { type: 'module' })
//
// Protocol (request → response, all requests carry a numeric `id`):
//   { id, type:'probe' }                                   → { webgpu, adapter, maxBufferSize, shaderF16, reason? }
//   { id, type:'load', device:'webgpu'|'wasm' }            → { device, loadMs }
//   { id, type:'encode', pcm:Float32Array(24 kHz mono) }   → { cond }            (cond = serialisable tensors)
//   { id, type:'generate', text, cond, language, exaggeration, maxNewTokens } → { pcm:Float32Array, sampleRate, tokens, ms }
//   { id, type:'unload' }                                  → {}
//   { id, type:'debug', text, cond }                       → { prepared, inputIds, seq }   (diagnostics, dev page only)
// Responses: { id, ok:true, result } | { id, ok:false, error:{ message, code } }
// Progress events (no id): { type:'progress', phase, ... }
//
// Model files are read from Cache Storage (`CACHE_NAME`), filled by clone-local.js download(); clone-local.js
// only asks the worker to load after download() completed, so nothing is fetched from the network here.

import { env, PreTrainedTokenizer, ChatterboxModel, Tensor } from '../../../vendor/clone/transformers-chatterbox.js';

export const MODEL_ID = 'onnx-community/chatterbox-multilingual-ONNX';
export const MODEL_REVISION = '452d3f434aa592098f1eedac9099f33642ab2da5'; // pinned HF commit (2025-10-28)
export const CACHE_NAME = 'voice-studio-clone-v1';
const SAMPLE_RATE = 24000;
const STOP_SPEECH_TOKEN = 6562;
const START_SPEECH_TOKEN = 6561;
const EXAGGERATION_TOKEN = 6563;
const TEXT_BOS = 255; // [START]
const TEXT_EOS = 0;   // [STOP]

// The multilingual ONNX repo ships no config.json; this is the transformers.js config of the
// identical architecture (0.5B Llama T3 backbone, speech vocab 8194).
const CONFIG = {
  model_type: 'chatterbox',
  text_config: {
    architectures: ['LlamaForCausalLM'], attention_bias: false, attention_dropout: 0.0,
    bos_token_id: 1, eos_token_id: 2, head_dim: 64, hidden_act: 'silu', hidden_size: 1024,
    initializer_range: 0.02, intermediate_size: 4096, max_position_embeddings: 131072, mlp_bias: false,
    model_type: 'llama', num_attention_heads: 16, num_hidden_layers: 30, num_key_value_heads: 16,
    pretraining_tp: 1, rms_norm_eps: 1e-5,
    rope_scaling: { factor: 8.0, high_freq_factor: 4.0, low_freq_factor: 1.0, original_max_position_embeddings: 8192, rope_type: 'llama3' },
    rope_theta: 500000.0, tie_word_embeddings: false, torch_dtype: 'float32', use_cache: true, vocab_size: 8194,
  },
  'transformers.js_config': { use_external_data_format: true, kv_cache_dtype: { fp16: 'float16', q4f16: 'float16' } },
};

// Only the language model has quantised variants; the other three sessions are fp32 only.
const DTYPES = {
  webgpu: { embed_tokens: 'fp32', speech_encoder: 'fp32', language_model: 'q4f16', conditional_decoder: 'fp32' },
  wasm: { embed_tokens: 'fp32', speech_encoder: 'fp32', language_model: 'q4', conditional_decoder: 'fp32' },
};

const vendorBase = new URL('../../../vendor/clone/', import.meta.url).href;
env.allowLocalModels = false;
env.allowRemoteModels = true; // transformers.js refuses both=false; every file is served from CACHE_NAME first
env.useBrowserCache = true;
env.cacheKey = CACHE_NAME;
env.useWasmCache = false; // the ORT wasm is a same-origin app file (service worker / HTTP cache handles it)
if (env.backends?.onnx?.wasm) {
  env.backends.onnx.wasm.wasmPaths = {
    mjs: vendorBase + 'ort-wasm-simd-threaded.asyncify.mjs',
    wasm: vendorBase + 'ort-wasm-simd-threaded.asyncify.wasm',
  };
  env.backends.onnx.wasm.proxy = false;
}

// transformers.js' AutoTokenizer probes tokenizer_config.json at revision 'main' (ignores the pinned revision),
// which fails offline; so the tokenizer is built directly from the two cached JSON files.
async function cachedJSON(path) {
  const url = `https://huggingface.co/${MODEL_ID}/resolve/${MODEL_REVISION}/${path}`;
  const cache = await caches.open(CACHE_NAME);
  const res = await cache.match(url);
  if (!res) throw Object.assign(new Error('model file missing from cache: ' + path), { code: 'not-downloaded' });
  return res.json();
}
async function loadTokenizer() {
  const [json, config] = await Promise.all([cachedJSON('tokenizer.json'), cachedJSON('tokenizer_config.json')]);
  return new PreTrainedTokenizer(json, config);
}

let model = null;
let tokenizer = null;
let loadedDevice = null;
let loading = null;

const post = (msg, transfer) => self.postMessage(msg, transfer || []);
const progress = (phase, extra) => post({ type: 'progress', phase, ...extra });

async function probe() {
  const out = { webgpu: false, adapter: null, maxBufferSize: 0, shaderF16: false };
  if (!('gpu' in navigator) || !navigator.gpu) return { ...out, reason: 'no-webgpu' };
  try {
    const adapter = await navigator.gpu.requestAdapter({ powerPreference: 'high-performance' });
    if (!adapter) return { ...out, reason: 'no-adapter' };
    const info = adapter.info || {};
    return {
      webgpu: true,
      adapter: { vendor: info.vendor || '', architecture: info.architecture || '', description: info.description || '' },
      maxBufferSize: Number(adapter.limits?.maxBufferSize || 0),
      maxStorageBufferBindingSize: Number(adapter.limits?.maxStorageBufferBindingSize || 0),
      shaderF16: adapter.features?.has?.('shader-f16') || false,
    };
  } catch (e) {
    return { ...out, reason: 'adapter-error: ' + (e?.message || e) };
  }
}

async function load(device = 'webgpu') {
  if (model && loadedDevice === device) return { device, loadMs: 0 };
  if (loading) return loading;
  loading = (async () => {
    const t0 = performance.now();
    progress('load', { step: 'tokenizer' });
    tokenizer = await loadTokenizer();
    progress('load', { step: 'model' });
    model = await ChatterboxModel.from_pretrained(MODEL_ID, {
      revision: MODEL_REVISION,
      config: CONFIG,
      device,
      dtype: DTYPES[device] || DTYPES.wasm,
    });
    loadedDevice = device;
    return { device, loadMs: Math.round(performance.now() - t0) };
  })();
  try {
    return await loading;
  } catch (e) {
    model = null; tokenizer = null; loadedDevice = null;
    throw e;
  } finally {
    loading = null;
  }
}

// ---------- tensors <-> plain objects (structured-clone / IndexedDB friendly) ----------
function packTensor(t) {
  if (t.type === 'int64') {
    const src = t.data; // BigInt64Array
    const out = new Int32Array(src.length);
    for (let i = 0; i < src.length; i++) out[i] = Number(src[i]);
    return { type: 'int64', dims: [...t.dims], data: out };
  }
  return { type: t.type, dims: [...t.dims], data: new Float32Array(t.data) };
}
function unpackTensor(p) {
  if (p.type === 'int64') {
    const out = new BigInt64Array(p.data.length);
    for (let i = 0; i < p.data.length; i++) out[i] = BigInt(p.data[i]);
    return new Tensor('int64', out, p.dims);
  }
  return new Tensor(p.type, p.data instanceof Float32Array ? p.data : new Float32Array(p.data), p.dims);
}
const COND_KEYS = ['audio_features', 'audio_tokens', 'speaker_embeddings', 'speaker_features'];

async function encode(pcm) {
  if (!model) throw Object.assign(new Error('model not loaded'), { code: 'not-loaded' });
  const t0 = performance.now();
  const audio = new Tensor('float32', pcm, [1, pcm.length]);
  const out = await model.encode_speech(audio);
  const cond = {};
  for (const k of COND_KEYS) {
    if (!out[k]) throw new Error('speech encoder output missing: ' + k);
    cond[k] = packTensor(out[k]);
    out[k].dispose?.();
  }
  return { cond, ms: Math.round(performance.now() - t0) };
}

// ---------- text preparation (port of chatterbox mtl_tts punc_norm + MTLTokenizer for 'ko') ----------
export function puncNorm(text) {
  let t = String(text || '').replace(/\s+/g, ' ').trim();
  if (!t) return t;
  const reps = [
    ['...', ', '], ['…', ', '], [':', ','], [' - ', ', '], [';', ', '], ['—', '-'], ['–', '-'],
    [' ,', ','], ['“', '"'], ['”', '"'], ['‘', "'"], ['’', "'"], ['「', '"'], ['」', '"'], ['『', '"'], ['』', '"'],
    ['~', ','], ['～', ','],
  ];
  for (const [a, b] of reps) t = t.split(a).join(b);
  t = t.replace(/\s+/g, ' ').trim().replace(/,+$/, '');
  if (!/[.!?\-,。？！]$/.test(t)) t += '.';
  return t;
}
export function prepareText(text, language = 'ko') {
  // MTLTokenizer: lowercase + NFKD; NFKD turns Hangul syllables into conjoining Jamo (== korean_normalize)
  const t = puncNorm(text).toLowerCase().normalize('NFKD');
  return `[${language}]${t}`;
}

// The tokenizer.json post-processor template (<EXAGGERATION> <s> … </s> <START_SPEECH> <START_SPEECH>) refers to
// ids outside the text vocab; the JS tokenizer maps them to [UNK] (id 1). Build the sequence explicitly, exactly as
// the Python reference (HF tokenizers TemplateProcessing) does: [6563, 255, …text…, 0, 6561, 6561].
function buildInputs(prepared) {
  const enc = tokenizer(prepared, { add_special_tokens: false });
  const text = Array.from(enc.input_ids.data, Number);
  const ids = [EXAGGERATION_TOKEN, TEXT_BOS, ...text, TEXT_EOS, START_SPEECH_TOKEN, START_SPEECH_TOKEN];
  const n = ids.length;
  return {
    input_ids: new Tensor('int64', BigInt64Array.from(ids, BigInt), [1, n]),
    attention_mask: new Tensor('int64', new BigInt64Array(n).fill(1n), [1, n]),
  };
}

function estimateMaxTokens(text) {
  // ~25 speech tokens / second; Korean ≈ 6–7 syllables / second when read aloud.
  const syl = (text.match(/[가-힣]/g) || []).length;
  const other = text.replace(/[가-힣\s]/g, '').length;
  const sec = syl / 5 + other / 12 + 0.8;
  return Math.max(96, Math.min(1000, Math.ceil(sec * 25 * 1.6)));
}

async function generate({ text, cond, language = 'ko', exaggeration = 0.5, maxNewTokens }) {
  if (!model || !tokenizer) throw Object.assign(new Error('model not loaded'), { code: 'not-loaded' });
  const t0 = performance.now();
  const prepared = prepareText(text, language);
  const inputs = buildInputs(prepared);
  const speaker = {};
  for (const k of COND_KEYS) speaker[k] = unpackTensor(cond[k]);
  const max_new_tokens = maxNewTokens || estimateMaxTokens(text);
  const waveform = await model.generate({
    ...inputs,
    ...speaker,
    exaggeration,
    max_new_tokens,
    do_sample: false,
    repetition_penalty: 1.2,
    eos_token_id: STOP_SPEECH_TOKEN,
  });
  const pcm = new Float32Array(waveform.data);
  waveform.dispose?.();
  return { pcm, sampleRate: SAMPLE_RATE, maxNewTokens: max_new_tokens, ms: Math.round(performance.now() - t0) };
}

// Diagnostics only (dev page): returns the prepared text, input ids and the raw generated speech tokens.
async function debugGenerate({ text, cond, language = 'ko', exaggeration = 0.5, maxNewTokens, genOpts = {} }) {
  const prepared = prepareText(text, language);
  const inputs = buildInputs(prepared);
  const speaker = {};
  for (const k of COND_KEYS) speaker[k] = unpackTensor(cond[k]);
  const base = Object.getPrototypeOf(ChatterboxModel.prototype);
  const t0 = performance.now();
  const out = await base.generate.call(model, {
    ...inputs, ...speaker, exaggeration, max_new_tokens: maxNewTokens || estimateMaxTokens(text),
    do_sample: false, repetition_penalty: 1.2, eos_token_id: STOP_SPEECH_TOKEN, ...genOpts, return_dict_in_generate: true,
  });
  const seq = Array.from(out.sequences.data, Number);
  await out.past_key_values?.dispose?.();
  return { prepared, inputIds: Array.from(inputs.input_ids.data, Number), seq: seq.slice(inputs.input_ids.dims[1]), ms: Math.round(performance.now() - t0) };
}

async function unload() {
  try { await model?.dispose?.(); } catch { /* ignore */ }
  model = null; tokenizer = null; loadedDevice = null;
  return {};
}

self.addEventListener('message', async (e) => {
  const msg = e.data || {};
  const { id, type } = msg;
  try {
    let result;
    switch (type) {
      case 'probe': result = await probe(); break;
      case 'load': result = await load(msg.device); break;
      case 'encode': result = await encode(msg.pcm); break;
      case 'generate': result = await generate(msg); break;
      case 'unload': result = await unload(); break;
      case 'debug': result = await debugGenerate(msg); break;
      default: throw new Error('unknown message type: ' + type);
    }
    const transfer = [];
    if (result?.pcm?.buffer) transfer.push(result.pcm.buffer);
    if (result?.cond) for (const k of COND_KEYS) transfer.push(result.cond[k].data.buffer);
    post({ id, ok: true, result }, transfer);
  } catch (err) {
    post({ id, ok: false, error: { message: String(err?.message || err), code: err?.code || null, stack: String(err?.stack || '') } });
  }
});
