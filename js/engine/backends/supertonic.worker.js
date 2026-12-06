// supertonic.worker.js — Supertonic 3 TTS inference (onnxruntime-web) in a module Web Worker. Engine owner.
// Pipeline (same as github.com/supertone-inc/supertonic web/py helpers, MIT):
//   text → NFKD + cleanup + <ko>…</ko> → unicode_indexer ids
//   duration_predictor(text_ids, style_dp, mask) → seconds / speed
//   text_encoder(text_ids, style_ttl, mask) → text_emb
//   x ~ N(0,1) [1,144,L] (seeded mulberry32 + Box-Muller, identical to tools/st_ref.py)
//   repeat `steps`: x = vector_estimator(x, text_emb, style_ttl, masks, step, steps)
//   vocoder(x) → 44.1 kHz waveform, trimmed to duration
//
// Protocol: request { id, type, ... } → response { id, ok, result | error }
//   probe                                   → { webgpu, adapter }
//   init { modelBase, vendorBase, files, cacheNames, prefer:'auto'|'webgpu'|'wasm' } → { ep, loadMs, threads }
//   synth { text, style, mix?, steps, speed, seed, lang }   mix = { F1: 0.6, F3: 0.4 } (normalised) → { pcm (transferred), sampleRate, durationSec, ms: {...} }
//   cancel { target }                       → stops a running synth between denoising steps
//   dispose                                 → releases sessions
// Model bytes come from Cache Storage (filled by js/engine/models.js); network fetch is the fallback.

let ort = null;
let S = null;           // { dp, te, ve, vo }
let cfg = null, indexer = null, ep = 'wasm', gpuLatent = false;
let base = null, cacheNames = [];
const styles = new Map();
const cancelled = new Set();

const EMOJI = /[\u{1F600}-\u{1F64F}\u{1F300}-\u{1F5FF}\u{1F680}-\u{1F6FF}\u{1F700}-\u{1F77F}\u{1F780}-\u{1F7FF}\u{1F800}-\u{1F8FF}\u{1F900}-\u{1F9FF}\u{1FA00}-\u{1FA6F}\u{1FA70}-\u{1FAFF}\u{2600}-\u{26FF}\u{2700}-\u{27BF}\u{1F1E6}-\u{1F1FF}]+/gu;
const REPL = [['–', '-'], ['‑', '-'], ['—', '-'], ['_', ' '], ['“', '"'], ['”', '"'], ['‘', "'"], ['’', "'"],
  ['´', "'"], ['`', "'"], ['[', ' '], [']', ' '], ['|', ' '], ['/', ' '], ['#', ' '], ['→', ' '], ['←', ' ']];

export function preprocess(text, lang = 'ko') {
  let t = text.normalize('NFKD').replace(EMOJI, '');
  for (const [k, v] of REPL) t = t.replaceAll(k, v);
  t = t.replace(/[♥☆♡©\\]/g, '');
  t = t.replaceAll('@', ' at ').replaceAll('e.g.,', 'for example, ').replaceAll('i.e.,', 'that is, ');
  t = t.replace(/ ,/g, ',').replace(/ \./g, '.').replace(/ !/g, '!').replace(/ \?/g, '?').replace(/ ;/g, ';').replace(/ :/g, ':').replace(/ '/g, "'");
  while (t.includes('""')) t = t.replace('""', '"');
  while (t.includes("''")) t = t.replace("''", "'");
  t = t.replace(/\s+/g, ' ').trim();
  if (!/[.!?;:,'"')\]}…。」』】〉》›»]$/.test(t)) t += '.';
  return `<${lang}>${t}</${lang}>`;
}

function mulberry32(seed) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6D2B79F5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1) >>> 0;
    t = (t ^ ((t + (Math.imul(t ^ (t >>> 7), t | 61) >>> 0)) >>> 0)) >>> 0;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function gaussNoise(seed, n) {
  const r = mulberry32(seed);
  const out = new Float32Array(n);
  for (let i = 0; i < n; i++) {
    const u1 = Math.max(0.0001, r()), u2 = r();
    out[i] = Math.sqrt(-2.0 * Math.log(u1)) * Math.cos(2.0 * Math.PI * u2);
  }
  return out;
}

async function getBytes(url) {
  for (const name of cacheNames) {
    try {
      const c = await caches.open(name);
      const r = await c.match(url);
      if (r) return new Uint8Array(await r.arrayBuffer());
    } catch { /* Cache Storage unavailable */ }
  }
  const r = await fetch(url);
  if (!r.ok) throw new Error(`모델 파일을 불러오지 못했어요 (${r.status}): ${url.split('/').pop()}`);
  return new Uint8Array(await r.arrayBuffer());
}
const getJson = async (url) => JSON.parse(new TextDecoder().decode(await getBytes(url)));

async function probe() {
  try {
    if (!self.navigator?.gpu) return { webgpu: false };
    const a = await navigator.gpu.requestAdapter();
    if (!a) return { webgpu: false };
    const info = a.info || {};
    return { webgpu: true, adapter: `${info.vendor || ''} ${info.architecture || info.description || ''}`.trim() };
  } catch (e) { return { webgpu: false, reason: String(e?.message || e) }; }
}

async function init({ modelBase, vendorBase, files, cacheNames: cn, prefer = 'auto' }) {
  const t0 = performance.now();
  base = modelBase; cacheNames = cn || [];
  const p = prefer === 'wasm' ? { webgpu: false } : await probe();
  const wantGpu = p.webgpu && prefer !== 'wasm';
  ort = await import(vendorBase + (wantGpu ? 'ort.webgpu.min.mjs' : 'ort.wasm.min.mjs'));
  ort.env.wasm.wasmPaths = vendorBase;
  ort.env.wasm.proxy = false;
  const threads = self.crossOriginIsolated ? Math.min(4, navigator.hardwareConcurrency || 2) : 1;
  ort.env.wasm.numThreads = threads;
  // Load the wasm binary from the model cache when present (offline even if the SW is not in control yet).
  const wasmFile = wantGpu ? 'ort-wasm-simd-threaded.asyncify.wasm' : 'ort-wasm-simd-threaded.wasm';
  try {
    for (const name of cacheNames) {
      const r = await (await caches.open(name)).match(vendorBase + wasmFile);
      if (r) { ort.env.wasm.wasmBinary = await r.arrayBuffer(); break; }
    }
  } catch { /* ignore */ }

  cfg = await getJson(base + 'tts.json');
  indexer = await getJson(base + 'unicode_indexer.json');
  const names = ['dp', 'te', 've', 'vo'];
  const bytes = {};
  for (const n of names) bytes[n] = await getBytes(base + files[n]);
  const make = async (provider) => {
    const out = {};
    for (const n of names) {
      const opts = { executionProviders: [provider], graphOptimizationLevel: 'all' };
      if (provider === 'webgpu' && n === 've') opts.preferredOutputLocation = 'gpu-buffer';
      out[n] = await ort.InferenceSession.create(bytes[n], opts);
    }
    return out;
  };
  if (wantGpu) {
    try { S = await make('webgpu'); ep = 'webgpu'; gpuLatent = true; }
    catch (e) {
      console.warn('[supertonic] WebGPU session failed, falling back to WASM:', e?.message || e);
      S = null;
    }
  }
  if (!S) { S = await make('wasm'); ep = 'wasm'; gpuLatent = false; }
  return { ep, loadMs: Math.round(performance.now() - t0), threads, adapter: p.adapter || null };
}

async function loadPreset(name) {
  const key = 'p:' + name;
  if (styles.has(key)) return styles.get(key);
  if (!/^[FM][1-5]$/.test(name)) throw new Error(`알 수 없는 기본 목소리: ${name}`);
  const j = await getJson(`${base}voice_styles/${name}.json`);
  const p = { ttl: Float32Array.from(j.style_ttl.data.flat(Infinity)), ttlDims: j.style_ttl.dims,
    dp: Float32Array.from(j.style_dp.data.flat(Infinity)), dpDims: j.style_dp.dims };
  styles.set(key, p);
  return p;
}

/** style tensors for a preset or a weighted mix { F1: 0.6, F3: 0.4 } (weights already normalised; may be negative = extrapolation). */
async function getStyle(name, mix) {
  const entries = mix ? Object.entries(mix).filter(([, w]) => Number.isFinite(w) && Math.abs(w) >= 1e-6).sort(([a], [b]) => a.localeCompare(b)) : [[name, 1]];
  const key = 'm:' + entries.map(([k, w]) => `${k}=${w.toFixed(4)}`).join(',');
  if (styles.has(key)) return styles.get(key);
  let ttl = null, dp = null, dims = null;
  for (const [k, w] of entries) {
    const p = await loadPreset(k);
    if (!ttl) { ttl = new Float32Array(p.ttl.length); dp = new Float32Array(p.dp.length); dims = p; }
    for (let i = 0; i < ttl.length; i++) ttl[i] += w * p.ttl[i];
    for (let i = 0; i < dp.length; i++) dp[i] += w * p.dp[i];
  }
  const st = { ttl: new ort.Tensor('float32', ttl, dims.ttlDims), dp: new ort.Tensor('float32', dp, dims.dpDims) };
  styles.set(key, st);
  return st;
}

async function synth({ id, text, style, mix = null, steps = 8, speed = 1.05, seed = 1234, lang = 'ko' }) {
  if (!S) throw new Error('모델이 아직 준비되지 않았어요.');
  const T = performance.now();
  const ms = {};
  const st = await getStyle(style, mix);
  const t = preprocess(text, lang);
  const idsArr = [];
  for (const ch of t) {
    const cp = ch.codePointAt(0);
    const v = cp < indexer.length ? indexer[cp] : -1;
    if (v >= 0) idsArr.push(BigInt(v));
  }
  const len = idsArr.length;
  const textIds = new ort.Tensor('int64', BigInt64Array.from(idsArr), [1, len]);
  const textMask = new ort.Tensor('float32', new Float32Array(len).fill(1), [1, 1, len]);
  let t0 = performance.now();
  const dpOut = await S.dp.run({ text_ids: textIds, style_dp: st.dp, text_mask: textMask });
  const dur = dpOut.duration.data[0] / speed;
  const teOut = await S.te.run({ text_ids: textIds, style_ttl: st.ttl, text_mask: textMask });
  ms.text = performance.now() - t0;
  const sr = cfg.ae.sample_rate;
  const chunk = cfg.ae.base_chunk_size * cfg.ttl.chunk_compress_factor;
  const D = cfg.ttl.latent_dim * cfg.ttl.chunk_compress_factor;
  const wavLen = Math.floor(dur * sr);
  const L = Math.max(1, Math.floor((wavLen + chunk - 1) / chunk));
  let xt = new ort.Tensor('float32', gaussNoise(seed >>> 0, D * L), [1, D, L]);
  const latentMask = new ort.Tensor('float32', new Float32Array(L).fill(1), [1, 1, L]);
  const total = new ort.Tensor('float32', new Float32Array([steps]), [1]);
  t0 = performance.now();
  for (let s = 0; s < steps; s++) {
    if (cancelled.has(id)) { cancelled.delete(id); if (xt.location === 'gpu-buffer') xt.dispose(); throw Object.assign(new Error('취소됨'), { name: 'AbortError' }); }
    const out = await S.ve.run({
      noisy_latent: xt, text_emb: teOut.text_emb, style_ttl: st.ttl, latent_mask: latentMask,
      text_mask: textMask, current_step: new ort.Tensor('float32', new Float32Array([s]), [1]), total_step: total,
    });
    if (xt.location === 'gpu-buffer') xt.dispose();
    xt = out.denoised_latent;
  }
  ms.denoise = performance.now() - t0;
  t0 = performance.now();
  const voOut = await S.vo.run({ latent: xt });
  if (xt.location === 'gpu-buffer') xt.dispose();
  const wavT = voOut.wav_tts;
  const data = wavT.location === 'cpu' || !wavT.location ? wavT.data : await wavT.getData(true);
  const pcm = new Float32Array(data.subarray(0, Math.min(wavLen, data.length)));
  ms.vocoder = performance.now() - t0;
  ms.total = performance.now() - T;
  return { pcm, sampleRate: sr, durationSec: pcm.length / sr, ms, ep };
}

self.onmessage = async (e) => {
  const { id, type } = e.data || {};
  try {
    let result;
    if (type === 'probe') result = await probe();
    else if (type === 'init') result = await init(e.data);
    else if (type === 'synth') {
      result = await synth(e.data);
      self.postMessage({ id, ok: true, result }, [result.pcm.buffer]);
      return;
    } else if (type === 'cancel') { cancelled.add(e.data.target); result = true; }
    else if (type === 'dispose') {
      if (S) for (const s of Object.values(S)) { try { await s.release(); } catch { /* ignore */ } }
      S = null; styles.clear(); result = true;
    } else throw new Error(`unknown message ${type}`);
    self.postMessage({ id, ok: true, result });
  } catch (err) {
    self.postMessage({ id, ok: false, error: { message: String(err?.message || err), name: err?.name || 'Error' } });
  }
};
