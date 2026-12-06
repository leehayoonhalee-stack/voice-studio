// js/engine/index.js — 목소리 스튜디오 엔진 공개 API (engine owner). Contract: SPEC.md "엔진 공개 API".
//
// ── Glue to modules owned by other workers (loaded with dynamic import() in init(); every import is in
//    try/catch, so the engine works — offline presets, device voice, store — even if a file is missing) ──
//   ./backends/clone-local.js  default: backend { id:'clone-local', status(), onStatus(cb), download(onProgress,{signal}),
//                                         remove(), synthesize(text, CustomVoice, {speed,signal}) → {pcm,sampleRate,speedApplied} }
//                              named:   createLocal(ctx, { name, ref, meta }) → CustomVoice   ctx = { saveVoice, onProgress }
//   ./backends/eleven.js       default: backend { id:'eleven', status(), synthesize(text, CustomVoice|{engine:'eleven-stock',voiceId}, {speed,signal}) }
//                              named:   setContext({ getSettings }), createEleven(ctx, { name, ref, meta }), removeRemote(voice)
//   ./recorder.js              default: { fromFile(file), start() }               → engine.recorder (same object)
//   ./ai.js                    default: { init(ctx), status(), testKey(), writeScript(), designVoice(), saveDesignedVoice(),
//                                         onlineVoices(), removeRemote() }       → engine.ai (methods bound; init called with
//                                         { getSettings, saveVoice })
//   engine.clone.createLocal(args) → cloneLocal.createLocal({ saveVoice, onProgress? }, args)
//   engine.clone.createEleven(args) → eleven.createEleven({ getSettings, saveVoice }, args)
//   ./lookalike.js            engine.clone.findLookalikes({ ref }, opts) / engine.clone.createLookalike({ name, ref, meta }) (offline 닮은 목소리)
//   ./music.js                 default: { init(ctx), status(), compose(), voiceEligibility(), … + data (archetypes …) }
//                              → engine.music (functions bound, data copied; init called with { getSettings, getVoice, synth, engineStatus };
//                                synth = synthPcm → the in-app singing engine sings with the same voice path)
//   engine.ai / engine.clone / engine.recorder exist (with methods) only after init() if their module loaded,
//   so `typeof engine.ai.writeScript === 'function'` is a valid feature check.
//
// ── Audio path ── text → sentence chunks → backend PCM (44.1 kHz; others resampled) → trim + short pauses
//   → applySpec (tempo residual, pitch resample, effects, -18 LUFS, volume, limiter) → 16-bit WAV.
//   Pitch shifts by resampling (formants move too); duration is compensated by asking the backend for
//   speed/ratio (Supertonic does this natively; other backends get WSOLA time-stretch when they can't).
//   Results are cached (memory + IndexedDB 'synth', 150 MB LRU) by sha256(text, voice, spec, ENGINE_VERSION).
//
// ── Deviations / additions to SPEC (documented) ──
//   • synthesize() with a device VoiceRef returns { blob:null, url:null, playOnly:true, durationMs (estimate),
//     sampleRate:0, play():Promise, stop() } — speechSynthesis cannot be recorded.
//   • renderConversation() throws Error{code:'DEVICE_NOT_RENDERABLE'} if a cast member uses a device voice.
//   • VoiceRef supertonic may carry mix: { F1: 0.6, F3: 0.4 } (style_ttl/style_dp linear mix, weights ≥0 renormalised).
//   • Korean text normalisation (text-ko.js: numbers/units/initialisms → Hangul) for supertonic + device voices.
//   • VoiceRef supertonic mix weights may be negative (style extrapolation, e.g. away from the male styles for children);
//     see backends/supertonic.js normalizeMix for the limits.
//   • VoiceSpec.texture { tremor, breathy } (optional): age texture for older voices (effects.js ageTexture), applied after pitch.
//   • VoiceSpec.formant (boolean, default false): formant-preserving pitch (cepstral envelope correction).
//     Pitch guidance: presets should use |pitch| ≤ 2 (children ≤ 3); larger resample shifts sound chipmunk/monster-like.
//   • segments also carry startSample/endSample; endMs - startMs equals each segment WAV's duration (±0.5 ms rounding).
//   • extras: engine.speak(), engine.stop(), engine.cache.{stats,clear,setCap}, engine.splitText(), engine.revoke(url),
//     engine.models.status(), engine.models.info(), engine.backends (for the dev test page).

import { store, settingsStore, synthCache } from './store.js';
import * as modelsLib from './models.js';
import { applySpec, normalizeSpec, pitchRatio, DEFAULT_SPEC, chunkText, planProsody, breathNoise, applyPronHints, roomTone } from './effects.js';
import { encodeWav, decodeAudio, concat, silence, resample, trimSilence, toMp3 as encodeMp3, sha256Hex, OUT_RATE, fnv1a } from './audio-utils.js';
import supertonic, { styleKey, normalizeMix } from './backends/supertonic.js';
import { normalizeKo } from './text-ko.js';
import device from './backends/device.js';

const ENGINE_VERSION = 'e8'; // bump when processing changes → invalidates the synth cache (e8: room tone -72 dBFS, darker; e6: room tone under polished speech and between chat lines; e5: signed style mixes, spec.texture, clauseMin, ~며 clause splits, softer/darker breaths)
const MAX_CHUNK = 120;       // chars per Supertonic call (official Korean limit)

const listeners = new Map();
const backends = { supertonic, device };
const mods = { cloneLocal: null, eleven: null, recorder: null, ai: null, music: null };
let settingsCache = {};
let inited = null;
let busyCount = 0;

const state = {
  supertonic: { state: 'none', progress: 0, bytes: 0 },
  cloneLocal: { state: 'unsupported', progress: 0, bytes: 0, reason: '복제 모듈이 없어요.' },
  eleven: { state: 'no-key', online: typeof navigator !== 'undefined' ? navigator.onLine : true },
  device: { state: 'unavailable', koreanVoices: 0 },
  busy: false,
};

function emit(evt, payload) {
  for (const cb of listeners.get(evt) || []) { try { cb(payload); } catch (e) { console.error(e); } }
}
function emitStatus() { emit('status', engine.status()); }
function setSub(key, patch) { state[key] = { ...state[key], ...patch }; emitStatus(); }
function busy(delta) { busyCount += delta; const b = busyCount > 0; if (b !== state.busy) { state.busy = b; emitStatus(); } }
const abortErr = () => Object.assign(new Error('취소됨'), { name: 'AbortError' });

// ───────────────────────── text chunking ─────────────────────────

/** Split text into synthesis chunks: [{ text, gapMs, kind, sent }] (gapMs = pause after the chunk at speed 1).
 *  opts.phraseChunking (from spec.prosody) also splits long sentences at commas / clause endings. Core: effects.chunkText. */
export function splitText(raw, maxLen = MAX_CHUNK, opts = {}) {
  return chunkText(raw, maxLen, opts);
}

// ───────────────────────── voice resolution ─────────────────────────

async function resolveVoice(voice) {
  const v = voice || { engine: 'supertonic', style: 'F1' };
  switch (v.engine) {
    case 'supertonic':
      return { backend: supertonic, target: { engine: 'supertonic', style: v.style || 'F1', mix: normalizeMix(v.mix) }, key: `st:${styleKey(v)}`, normalizeText: true };
    case 'device':
      return { backend: device, target: v, key: `dev:${v.name || ''}`, playOnly: true, normalizeText: true };
    case 'eleven-stock': {
      const b = backends.eleven;
      if (!b) throw Object.assign(new Error('ElevenLabs 연결 모듈을 불러오지 못했어요.'), { code: 'BACKEND_MISSING' });
      return { backend: b, target: v, key: `es:${v.voiceId}` };
    }
    case 'clone-local':
    case 'eleven': {
      const b = backends[v.engine];
      if (!b) throw Object.assign(new Error(v.engine === 'eleven' ? 'ElevenLabs 연결 모듈을 불러오지 못했어요.' : '오프라인 복제 모듈을 불러오지 못했어요.'), { code: 'BACKEND_MISSING' });
      const rec = v.data ? v : await store.get('voices', v.id);
      if (!rec) throw Object.assign(new Error('저장된 목소리를 찾을 수 없어요.'), { code: 'VOICE_NOT_FOUND' });
      return { backend: b, target: rec, key: `${v.engine}:${rec.id}:${rec.updatedAt || rec.createdAt || 0}`, record: rec };
    }
    default:
      throw Object.assign(new Error(`알 수 없는 음성 엔진: ${v.engine}`), { code: 'BAD_VOICE' });
  }
}

// ───────────────────────── core synthesis ─────────────────────────

/** text + voice + spec → processed PCM @44.1k (+ WAV blob), cached. */
async function synthPcm(text, voice, specIn, { signal, useCache = true } = {}) {
  const rv = await resolveVoice(voice);
  if (rv.playOnly) throw Object.assign(new Error('기기 내장 음성은 파일로 만들 수 없어요.'), { code: 'DEVICE_PLAY_ONLY' });
  const spec = normalizeSpec(specIn ?? rv.record?.spec ?? DEFAULT_SPEC);
  let prepared = rv.normalizeText ? normalizeKo(text) : text;
  if (rv.backend === supertonic) prepared = applyPronHints(prepared); // respellings for real ASR-confirmed misreads
  const chunks = splitText(prepared, MAX_CHUNK, { phraseChunking: !!spec.prosody?.phraseChunking, clauseMin: spec.prosody?.clauseMin });
  if (!chunks.length) throw Object.assign(new Error('읽을 글이 비어 있어요.'), { code: 'EMPTY_TEXT' });
  // timing plan (pauses, per-sentence tempo, breaths); legacy plan when spec.prosody is absent
  const plan = planProsody(chunks, spec.prosody, fnv1a(`${rv.key}|${prepared}`));
  const key = await sha256Hex(JSON.stringify([ENGINE_VERSION, chunks, rv.key, spec]));
  if (useCache) {
    const hit = await synthCache.get(key);
    if (hit?.blob) {
      const { pcm, sampleRate } = await decodeAudio(hit.blob);
      return { pcm, sampleRate, blob: hit.blob, cached: true };
    }
  }
  busy(+1);
  try {
    const ratio = pitchRatio(spec);
    const tempo = spec.speed / ratio; // tempo the raw voice must have before the pitch resample
    let reqSpeed = tempo;
    if (rv.backend.nativeSpeed) {
      const [lo, hi] = rv.backend.speedRange || [0.45, 2.1];
      reqSpeed = Math.min(hi, Math.max(lo, tempo));
    }
    const parts = [];
    let residual = 1;
    const [sLo, sHi] = rv.backend.speedRange || [0.45, 2.1];
    for (let i = 0; i < plan.length; i++) {
      if (signal?.aborted) throw abortErr();
      const sp = rv.backend.nativeSpeed && plan[i].speedMul !== 1 ? Math.min(sHi, Math.max(sLo, reqSpeed * plan[i].speedMul)) : reqSpeed;
      const r = await rv.backend.synthesize(plan[i].text, rv.target, { speed: sp, quality: spec.quality, signal });
      let pcm = r.pcm;
      if (r.sampleRate !== OUT_RATE) pcm = resample(pcm, r.sampleRate, OUT_RATE);
      pcm = trimSilence(pcm, OUT_RATE, { headMs: i === 0 ? 30 : 20, tailMs: 70 });
      parts.push(pcm);
      if (plan[i].gapMs) {
        const gapN = Math.round(OUT_RATE * plan[i].gapMs / tempo / 1000);
        const breathN = plan[i + 1]?.breath ? Math.min(Math.round(OUT_RATE * 0.24), gapN - Math.round(OUT_RATE * 0.08)) : 0;
        if (breathN > Math.round(OUT_RATE * 0.1)) {
          // soft inhale ending 60 ms before the next sentence, ~30 dB under the speech RMS at breath = 1 (e5: was 24 dB)
          let e = 0; for (let k = 0; k < pcm.length; k++) e += pcm[k] * pcm[k];
          const rms = Math.sqrt(e / (pcm.length || 1)) * 10 ** (-30 / 20) * spec.prosody.breath;
          const tail = Math.round(OUT_RATE * 0.06);
          parts.push(new Float32Array(gapN - breathN - tail), breathNoise(OUT_RATE, breathN * 1000 / OUT_RATE, rms, fnv1a(`breath|${i}|${plan[i + 1].text}`)), new Float32Array(tail));
        } else parts.push(new Float32Array(gapN));
      }
      residual = r.speedApplied ? tempo / reqSpeed : tempo;
    }
    if (signal?.aborted) throw abortErr();
    const raw = concat(parts);
    // voice polish is tuned for the offline voices; ElevenLabs audio is already mastered
    const pcm = await applySpec(raw, OUT_RATE, spec, { residualTempo: residual, polishAllowed: !String(voice?.engine || '').startsWith('eleven') });
    const blob = encodeWav(pcm, OUT_RATE);
    if (useCache) synthCache.put(key, { blob, durationMs: (pcm.length / OUT_RATE) * 1000, sampleRate: OUT_RATE }).catch(() => {});
    return { pcm, sampleRate: OUT_RATE, blob, cached: false };
  } finally { busy(-1); }
}

function estimateMs(text, spec) {
  const syl = [...String(text)].filter((c) => /[가-힣A-Za-z0-9]/.test(c)).length;
  return Math.round((syl / 6.6) * 1000 / (normalizeSpec(spec).speed || 1));
}

// ───────────────────────── public API ─────────────────────────

export const engine = {
  version: ENGINE_VERSION,
  backends,
  splitText,

  on(evt, cb) {
    if (!listeners.has(evt)) listeners.set(evt, new Set());
    listeners.get(evt).add(cb);
    return () => listeners.get(evt)?.delete(cb);
  },
  off(evt, cb) { listeners.get(evt)?.delete(cb); },

  status() {
    return {
      supertonic: { ...state.supertonic },
      cloneLocal: { ...state.cloneLocal },
      eleven: { ...state.eleven, online: typeof navigator !== 'undefined' ? navigator.onLine : true },
      device: { ...state.device },
      busy: state.busy,
    };
  },

  capabilities() {
    const nav = typeof navigator !== 'undefined' ? navigator : {};
    const ua = nav.userAgent || '';
    return {
      webgpu: !!nav.gpu,
      wasmThreads: !!(globalThis.crossOriginIsolated && typeof SharedArrayBuffer !== 'undefined'),
      deviceTTS: typeof speechSynthesis !== 'undefined',
      mediaRecorder: typeof MediaRecorder !== 'undefined',
      isMobile: /iPhone|iPad|iPod|Android|Mobile/i.test(ua) || (/Macintosh/.test(ua) && (nav.maxTouchPoints || 0) > 1),
      persistentStorage: !!nav.storage?.persist,
    };
  },

  init() {
    if (inited) return inited;
    inited = (async () => {
      await store.open();
      settingsCache = await settingsStore.get().catch(() => ({}));
      if (settingsCache.synthCacheMB) synthCache.cap = settingsCache.synthCacheMB * 1024 * 1024;
      if (settingsCache.supertonicBackend) supertonic.setPreference(settingsCache.supertonicBackend);
      supertonic.onStatus((s) => setSub('supertonic', s));
      // both are quick (Cache Storage lookups / voice list) — awaited so status() is accurate after init()
      await Promise.all([
        supertonic.status().then((s) => setSub('supertonic', s)).catch(() => {}),
        Promise.race([device.status().then((s) => setSub('device', s)), new Promise((r) => setTimeout(r, 1600))]).catch(() => {}),
      ]);
      setSub('eleven', { state: settingsCache.elevenApiKey ? 'ready' : 'no-key' });
      if (typeof addEventListener === 'function') {
        addEventListener('online', emitStatus);
        addEventListener('offline', emitStatus);
      }
      await loadOptionalModules();
      emitStatus();
      return engine;
    })();
    return inited;
  },

  models: {
    async download(id, onProgress, opts = {}) {
      const b = id === 'supertonic' ? supertonic : id === 'clone-local' ? backends['clone-local'] : null;
      if (!b) throw Object.assign(new Error(`모델을 받을 수 없어요: ${id}`), { code: 'BACKEND_MISSING' });
      return b.download(onProgress || (() => {}), opts);
    },
    async remove(id) {
      const b = id === 'supertonic' ? supertonic : id === 'clone-local' ? backends['clone-local'] : null;
      if (!b) return false;
      await b.remove();
      if (id === 'supertonic') setSub('supertonic', await supertonic.status());
      return true;
    },
    async status(id) {
      const b = id === 'supertonic' ? supertonic : backends[id];
      return b ? b.status() : null;
    },
    info() { return supertonic.info(); },
    estimate: modelsLib.estimate,
    persist: modelsLib.persist,
  },

  /** → { blob (audio/wav), url, durationMs, sampleRate } (device voice: see header) */
  async synthesize({ text, voice, spec } = {}, { signal, useCache = true } = {}) {
    if (voice?.engine === 'device') {
      const s = normalizeSpec(spec);
      return {
        blob: null, url: null, sampleRate: 0, playOnly: true, durationMs: estimateMs(text, s),
        play: (o = {}) => device.speak(normalizeKo(String(text || '')), voice, { speed: s.speed, pitch: s.pitch, volume: Math.min(1, s.volume), signal: o.signal || signal }),
        stop: () => device.stop(),
      };
    }
    const r = await synthPcm(text, voice, spec, { signal, useCache });
    return { blob: r.blob, url: URL.createObjectURL(r.blob), durationMs: (r.pcm.length / r.sampleRate) * 1000, sampleRate: r.sampleRate, cached: r.cached };
  },

  /** Play text with any voice (device voices speak directly; others synthesize then play). */
  async speak({ text, voice, spec } = {}, { signal } = {}) {
    if (voice?.engine === 'device') {
      const s = normalizeSpec(spec);
      return device.speak(normalizeKo(String(text || '')), voice, { speed: s.speed, pitch: s.pitch, volume: Math.min(1, s.volume), signal });
    }
    const r = await engine.synthesize({ text, voice, spec }, { signal });
    const a = new Audio(r.url);
    engine._audio = a;
    await new Promise((res, rej) => {
      a.onended = res; a.onerror = () => rej(new Error('재생 오류'));
      signal?.addEventListener('abort', () => { a.pause(); rej(abortErr()); }, { once: true });
      a.play().catch(rej);
    });
  },
  stop() { device.stop(); if (engine._audio) { engine._audio.pause(); engine._audio = null; } },

  /**
   * cast: [{ id, name, voice, spec }], lines: [{ id, castId, text, pauseAfterMs }]
   * → { blob, url, durationMs, sampleRate, segments: [{ lineId, castId, startMs, endMs, startSample, endSample, url }] }
   */
  async renderConversation({ cast = [], lines = [] } = {}, onProgress = () => {}, { signal } = {}) {
    const byId = new Map(cast.map((c) => [c.id, c]));
    const todo = lines.filter((l) => String(l?.text || '').trim());
    for (const l of todo) {
      const c = byId.get(l.castId);
      if (!c) throw Object.assign(new Error(`출연진을 찾을 수 없어요: ${l.castId}`), { code: 'CAST_NOT_FOUND', lineId: l.id });
      if (c.voice?.engine === 'device') {
        throw Object.assign(new Error(`'${c.name || c.id}'의 목소리가 기기 내장 음성이라 파일로 저장할 수 없어요. 다른 목소리를 골라 주세요.`), { code: 'DEVICE_NOT_RENDERABLE', castId: c.id });
      }
    }
    const sr = OUT_RATE;
    const parts = [];
    const segments = [];
    let offset = 0;
    onProgress({ done: 0, total: todo.length, lineId: null });
    for (let i = 0; i < todo.length; i++) {
      if (signal?.aborted) throw abortErr();
      const l = todo[i];
      const c = byId.get(l.castId);
      const r = await synthPcm(l.text, c.voice, c.spec, { signal });
      const start = offset;
      parts.push(r.pcm);
      offset += r.pcm.length;
      segments.push({
        lineId: l.id, castId: l.castId, startSample: start, endSample: offset,
        startMs: Math.round((start / sr) * 1000 * 10) / 10, endMs: Math.round((offset / sr) * 1000 * 10) / 10,
        url: URL.createObjectURL(r.blob),
      });
      if (i < todo.length - 1) {
        const pause = Number.isFinite(l.pauseAfterMs) ? Math.max(0, Math.min(10000, l.pauseAfterMs)) : 350;
        // e6: a quiet room between lines instead of digital silence (same level as the tone under each line)
        const gap = normalizeSpec(c.spec).effects.roomTone ? roomTone(silence(pause, sr).length, sr, fnv1a(`gap|${l.id}`)) : silence(pause, sr);
        parts.push(gap); offset += gap.length;
      }
      onProgress({ done: i + 1, total: todo.length, lineId: l.id });
    }
    if (!parts.length) throw Object.assign(new Error('대사가 없어요.'), { code: 'EMPTY_TEXT' });
    const pcm = concat(parts);
    const blob = encodeWav(pcm, sr);
    return { blob, url: URL.createObjectURL(blob), durationMs: (pcm.length / sr) * 1000, sampleRate: sr, segments };
  },

  /** WAV (or any decodable audio) Blob → audio/mpeg Blob, offline (lamejs). */
  async toMp3(blob, opts) { return encodeMp3(blob, opts); },

  revoke(url) { try { URL.revokeObjectURL(url); } catch { /* ignore */ } },

  voices: {
    list: () => store.list('voices'),
    get: (id) => store.get('voices', id),
    save: (v) => store.put('voices', v),
    async remove(id, { remote = false } = {}) {
      const v = await store.get('voices', id);
      let remoteResult = null;
      if (remote && v?.engine === 'eleven') {
        const fn = mods.ai?.removeRemote || mods.eleven?.removeRemote;
        if (fn) remoteResult = await fn(v);
      }
      await store.remove('voices', id);
      return { ok: true, remote: remoteResult };
    },
  },

  store: {
    list: (kind) => store.list(kind),
    get: (kind, id) => store.get(kind, id),
    put: (kind, obj) => store.put(kind, obj),
    remove: (kind, id) => store.remove(kind, id),
  },

  settings: {
    get: () => settingsStore.get(),
    async set(patch = {}) {
      settingsCache = await settingsStore.set(patch);
      if ('synthCacheMB' in patch && settingsCache.synthCacheMB) synthCache.cap = settingsCache.synthCacheMB * 1024 * 1024;
      if ('supertonicBackend' in patch) supertonic.setPreference(settingsCache.supertonicBackend);
      setSub('eleven', { state: settingsCache.elevenApiKey ? 'ready' : 'no-key' });
      emit('settings', { ...settingsCache, elevenApiKey: undefined, anthropicApiKey: undefined, openaiApiKey: undefined, geminiApiKey: undefined });
      return settingsCache;
    },
  },

  cache: {
    stats: () => synthCache.stats(),
    clear: () => synthCache.clear(),
    setCap(mb) { synthCache.cap = mb * 1024 * 1024; return synthCache.prune(); },
  },

  // filled by loadOptionalModules()
  recorder: {},
  clone: {},
  ai: {},
  music: {},
  cover: {}, // 내 노래로 부르기 (./cover/index.js): filled by loadOptionalModules()
};

async function loadOptionalModules() {
  const getSettings = () => settingsStore.get();
  const saveVoice = (v) => engine.voices.save(v);

  try {
    const m = await import('./backends/eleven.js');
    mods.eleven = m;
    backends.eleven = m.default;
    m.setContext?.({ getSettings });
    if (typeof m.createEleven === 'function') {
      engine.clone.createEleven = (args) => m.createEleven({ getSettings, saveVoice }, args);
    }
  } catch (e) { console.warn('[engine] eleven.js not loaded:', e?.message || e); }

  try {
    const m = await import('./backends/clone-local.js');
    mods.cloneLocal = m;
    const b = m.default;
    backends['clone-local'] = b;
    if (typeof m.createLocal === 'function') {
      engine.clone.createLocal = (args, opts = {}) => m.createLocal({ saveVoice, onProgress: opts.onProgress }, args);
    }
    const putClone = (s) => { if (s) { state.cloneLocal = { ...s }; emitStatus(); } };
    b.onStatus?.(putClone);
    Promise.resolve(b.status?.()).then(putClone).catch(() => {});
  } catch (e) {
    console.warn('[engine] clone-local.js not loaded:', e?.message || e);
    setSub('cloneLocal', { state: 'unsupported', reason: '오프라인 복제 모듈을 불러오지 못했어요.' });
  }

  try { // "내 목소리와 닮은 목소리 찾기" — free, offline, phone-friendly (lookalike.js, AI-layer engineer)
    const m = await import('./lookalike.js');
    const synth = (req, o) => engine.synthesize(req, o);
    engine.clone.findLookalikes = (args, opts = {}) => m.findLookalikes(args, { synthesize: synth, ...opts });
    engine.clone.createLookalike = (args, opts = {}) => m.createLookalike({ saveVoice, synthesize: synth, onProgress: opts.onProgress, signal: opts.signal }, args);
  } catch (e) { console.warn('[engine] lookalike.js not loaded:', e?.message || e); }

  try {
    const m = await import('./recorder.js');
    const r = m.default || {};
    mods.recorder = r;
    for (const k of Object.keys(r)) if (typeof r[k] === 'function') engine.recorder[k] = r[k].bind(r);
  } catch (e) { console.warn('[engine] recorder.js not loaded:', e?.message || e); }

  try {
    const m = await import('./ai.js');
    const a = m.default || {};
    mods.ai = a;
    a.init?.({ getSettings, saveVoice });
    for (const k of Object.keys(a)) if (typeof a[k] === 'function' && k !== 'init') engine.ai[k] = a[k].bind(a);
  } catch (e) { console.warn('[engine] ai.js not loaded:', e?.message || e); }

  try {
    const m = await import('./music.js');
    const mu = m.default || {};
    mods.music = mu;
    mu.init?.({ getSettings, getVoice: (id) => store.get('voices', id), synth: (text, voice, spec, o) => synthPcm(text, voice, spec, o), engineStatus: () => engine.status() });
    for (const k of Object.keys(mu)) if (k !== 'init') engine.music[k] = typeof mu[k] === 'function' ? mu[k].bind(mu) : mu[k];
  } catch (e) { console.warn('[engine] music.js not loaded:', e?.message || e); }

  try { // 내 노래로 부르기: reference song → separation (ORT) → melody → sung by an app/own voice (same synthPcm path)
    const m = await import('./cover/index.js');
    Object.assign(engine.cover, m.createCover({ synth: (text, voice, spec, o) => synthPcm(text, voice, spec, o), getVoice: (id) => store.get('voices', id), engineStatus: () => engine.status() }));
  } catch (e) { console.warn('[engine] cover not loaded:', e?.message || e); }
}

export default engine;
