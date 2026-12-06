// eleven.js — ElevenLabs online backend (user's own API key; owned by the clone engineer).
// Direct browser → https://api.elevenlabs.io calls (CORS verified: `access-control-allow-origin: *` on every
// endpoint used, incl. error responses). The key is sent only in the `xi-api-key` header and never logged.
//
// default export — backend object (SPEC "백엔드 인터페이스"):
//   id: 'eleven'
//   status()     → { state:'no-key'|'ready', online }
//   download()   → no-op (nothing to download);  remove() → no-op
//   synthesize(text, voice, { speed, signal, apiKey?, model?, previousText?, nextText? })
//        voice = CustomVoice (engine:'eleven', data.voiceId, data.stability?, data.similarityBoost?)
//              | VoiceRef { engine:'eleven-stock', voiceId } | { voiceId }
//        text may contain ElevenLabs audio tags ([laughs], [whispers], [sighs], …) — passed through as-is.
//        previousText / nextText → request stitching (renderConversation: neighbouring lines of the same
//        speaker) so the tone does not jump between separately rendered lines.
//        → { pcm: Float32Array, sampleRate: 24000, speedApplied: boolean, model, notice? }
//          eleven_v4 has no speed control → speedApplied:false (engine applies playback speed);
//          eleven_multilingual_v2 / eleven_flash_v2_5 apply speed 0.7–1.2 server-side → speedApplied:true.
//          notice = Korean sentence when it fell back from eleven_v4 to eleven_multilingual_v2 (show as a toast).
//   setContext(ctx)  ctx = { getSettings() → { elevenApiKey, elevenModel? } }  (ai.init() calls this too)
//
// named exports:
//   setContext(ctx)
//   testKey(apiKey?)                         → { ok:true, tier, characterCount, characterLimit, canClone, voiceSlotsUsed, voiceLimit }
//   createEleven(ctx, { name, ref, meta })   → CustomVoice (engine:'eleven', data:{ voiceId, requiresVerification, stability:0.5, similarityBoost:0.75 })
//                                              (meta.consent === true required; ctx: { getSettings?, apiKey?, saveVoice? })
//   designVoice({ description, sampleText }, { signal, apiKey? })  → [{ id, audioUrl, durationMs, mediaType, blob }]
//   saveDesignedVoice({ previewId, name, description, meta }, { apiKey?, saveVoice? }) → CustomVoice (engine:'eleven')
//   onlineVoices({ apiKey?, refresh? })      → [{ voiceId, name, labels, previewUrl, description, category }] (premade)
//   removeRemote(voiceIdOrVoice, { apiKey? })→ { ok:true, deleted:boolean }
//   stripAudioTags(text)                     → text without [laughs]/[whispers]/… (use for offline engines)
//   AUDIO_TAGS                               → [{ tag:'[laughs]', label:'웃음' }, …] (UI tag chips)
//   ELEVEN_MODELS                            → [{ id, label, note }] (settings choice; default eleven_v4)
//   ElevenError (class), DEFAULT_TTS_MODEL, FALLBACK_TTS_MODEL
// Persists nothing (voices are saved by the caller via ctx.saveVoice / engine.voices.save).

const API = 'https://api.elevenlabs.io';
export const DEFAULT_TTS_MODEL = 'eleven_v4';               // flagship multilingual model (Korean supported)
export const FALLBACK_TTS_MODEL = 'eleven_multilingual_v2'; // used automatically if the account can't use v4
const DESIGN_MODELS = ['eleven_ttv_v3', 'eleven_multilingual_ttv_v2'];
export const ELEVEN_MODELS = [
  { id: 'eleven_v4', label: '최고 품질 (eleven_v4)', note: '감정 표현·오디오 태그·복제 정확도가 가장 좋아요. 속도 조절은 앱에서 처리해요.' },
  { id: 'eleven_flash_v2_5', label: '빠르고 저렴 (eleven_flash_v2_5)', note: '응답이 빠르고 글자당 요금이 절반이에요.' },
  { id: 'eleven_multilingual_v2', label: '긴 낭독용 (eleven_multilingual_v2)', note: '아주 긴 글을 일정한 톤으로 읽을 때 안정적이에요.' },
];
const NO_SPEED_MODELS = new Set(['eleven_v4', 'eleven_v4_turbo', 'eleven_v3']);
const NO_LANG_MODELS = new Set(['eleven_multilingual_v2']);
const TAG_MODELS = new Set(['eleven_v4', 'eleven_v4_turbo', 'eleven_v3']); // understand [laughs]-style audio tags

// ElevenLabs audio tags (eleven_v4 / v3). Passed through to ElevenLabs; stripped for every other engine.
export const AUDIO_TAGS = [
  { tag: '[laughs]', label: '웃음' }, { tag: '[whispers]', label: '속삭임' }, { tag: '[sighs]', label: '한숨' },
  { tag: '[excited]', label: '신남' }, { tag: '[curious]', label: '궁금' }, { tag: '[sad]', label: '슬픔' },
  { tag: '[sarcastic]', label: '비꼼' }, { tag: '[surprised]', label: '놀람' },
];
const TAG_RE = /\[(?:[a-z][a-z _'-]{0,30})\]/gi;
/** Remove ElevenLabs-style audio tags ([laughs], [whispers] …) so offline engines never read them aloud. */
export function stripAudioTags(text) {
  return String(text ?? '').replace(TAG_RE, ' ').replace(/\s{2,}/g, ' ').replace(/\s+([,.!?])/g, '$1').trim();
}
const SAMPLE_RATE = 24000;
const KO_SAMPLE =
  '안녕하세요, 만나서 반가워요. 오늘은 제 목소리를 들려드리려고 해요. 아침에는 따뜻한 차를 한 잔 마시고, 오후에는 공원을 천천히 걸었어요. ' +
  '바람이 시원해서 기분이 정말 좋았답니다. 여러분은 오늘 하루 어떻게 보내셨나요? 편안한 저녁 되세요.';

export class ElevenError extends Error {
  constructor(message, { status = 0, code = 'eleven-error', detail } = {}) {
    super(message);
    this.name = 'ElevenError';
    this.status = status;
    this.code = code;
    if (detail) this.detail = detail;
  }
}

let context = { getSettings: async () => ({}) };
export function setContext(ctx) { if (ctx) context = { ...context, ...ctx }; }

async function resolveKey(explicit) {
  if (explicit) return String(explicit).trim();
  const s = (await context.getSettings?.()) || {};
  return String(s.elevenApiKey || '').trim();
}
async function resolveModel() {
  const s = (await context.getSettings?.()) || {};
  return s.elevenModel || DEFAULT_TTS_MODEL;
}
function requireKey(key) {
  if (!key) throw new ElevenError('ElevenLabs API 키가 없어요. 설정 → AI 연결에서 키를 입력해 주세요.', { code: 'no-key' });
  return key;
}

// ------------------------------------------------------------------ errors → Korean
function mapError(status, body) {
  const d = body && typeof body === 'object' ? body.detail : null;
  const st = (d && typeof d === 'object' && (d.status || d.code)) || '';
  const msg = (d && typeof d === 'object' && d.message) || (typeof d === 'string' ? d : '') || '';
  const S = String(st).toLowerCase();
  const M = String(msg).toLowerCase();
  const E = (m, code) => new ElevenError(m, { status, code, detail: msg || undefined });
  if (S === 'quota_exceeded' || M.includes('quota') || M.includes('credits')) return E('ElevenLabs 사용량(크레딧)이 부족해요. 요금제를 확인하거나 다음 충전 후 다시 시도해 주세요.', 'quota');
  if (S === 'invalid_api_key' || (status === 401 && !S)) return E('ElevenLabs API 키가 올바르지 않아요. 키를 다시 확인해 주세요.', 'invalid-key');
  if (S === 'missing_permissions') return E('이 ElevenLabs 키에는 이 기능을 쓸 권한이 없어요. ElevenLabs에서 키 권한(Text to Speech, Voices 쓰기 등)을 켜 주세요.', 'missing-permissions');
  if (S.includes('instant_voice_cloning') || M.includes('instant voice clon')) return E('현재 ElevenLabs 요금제(무료)로는 목소리 복제를 쓸 수 없어요. Starter(월 약 6달러) 이상이 필요해요.', 'plan');
  if (S === 'voice_limit_reached' || M.includes('voice limit') || M.includes('maximum amount of custom voices')) return E('ElevenLabs에 저장할 수 있는 목소리 개수를 다 썼어요. 안 쓰는 목소리를 지운 뒤 다시 시도해 주세요.', 'voice-limit');
  if (S === 'detected_unusual_activity') return E('ElevenLabs가 비정상 사용으로 판단해 무료 사용을 막았어요. 유료 요금제가 필요할 수 있어요.', 'unusual-activity');
  if (S === 'paid_plan_required') return E('이 목소리(보이스 라이브러리 목소리)는 ElevenLabs 유료 요금제에서만 쓸 수 있어요. 기본 목소리를 고르거나 요금제를 확인해 주세요.', 'paid-plan-required');
  if (status === 402 || S === 'payment_required' || S.includes('subscription')) return E('ElevenLabs 결제/요금제 문제로 요청이 거절됐어요. 계정의 요금제를 확인해 주세요.', 'payment');
  if (status === 429 || S === 'too_many_concurrent_requests' || S === 'system_busy') return E('ElevenLabs에 요청이 몰려 있어요. 잠시 후 다시 시도해 주세요.', 'rate-limit');
  if (status === 404 || S === 'voice_not_found') return E('ElevenLabs에서 이 목소리를 찾을 수 없어요(삭제되었을 수 있어요).', 'not-found');
  if (status === 400 || status === 422) {
    if (S.includes('model') || M.includes('model')) return E('선택한 ElevenLabs 모델을 이 계정에서 쓸 수 없어요.', 'model');
    if (S.includes('normaliz') || M.includes('normaliz')) return E('ElevenLabs가 숫자 읽기 보정(text normalization)을 이 모델에서 지원하지 않아요.', 'normalization');
    if (S.includes('text') || M.includes('text')) return E('ElevenLabs가 문장을 처리하지 못했어요(너무 길거나 비어 있어요).', 'bad-text');
    return E('ElevenLabs가 요청을 거절했어요' + (msg ? `: ${msg}` : '.'), 'bad-request');
  }
  if (status >= 500) return E('ElevenLabs 서버에 문제가 있어요. 잠시 후 다시 시도해 주세요.', 'server');
  return E(`ElevenLabs 오류(${status})` + (msg ? `: ${msg}` : ''), 'http-' + status);
}

async function request(path, { method = 'GET', key, json, form, query, signal, accept } = {}) {
  if (typeof navigator !== 'undefined' && navigator.onLine === false) {
    throw new ElevenError('인터넷에 연결되어 있지 않아요. ElevenLabs 기능은 온라인에서만 쓸 수 있어요.', { code: 'offline' });
  }
  const url = new URL(API + path);
  if (query) for (const [k, v] of Object.entries(query)) if (v != null) url.searchParams.set(k, String(v));
  const headers = {};
  if (key) headers['xi-api-key'] = key;
  if (accept) headers.accept = accept;
  let body;
  if (json) { headers['content-type'] = 'application/json'; body = JSON.stringify(json); }
  else if (form) body = form;
  let res;
  try {
    res = await fetch(url, { method, headers, body, signal, credentials: 'omit', mode: 'cors' });
  } catch (e) {
    if (e?.name === 'AbortError') throw new ElevenError('취소했어요.', { code: 'aborted' });
    throw new ElevenError('ElevenLabs에 연결하지 못했어요. 인터넷 연결을 확인해 주세요.', { code: 'network' });
  }
  if (!res.ok) {
    let b = null;
    try { b = await res.json(); } catch { /* not json */ }
    throw mapError(res.status, b);
  }
  return res;
}

// ------------------------------------------------------------------ key test
export async function testKey(apiKey) {
  const key = requireKey(await resolveKey(apiKey));
  try {
    const res = await request('/v1/user', { key });
    const u = await res.json();
    const s = u.subscription || {};
    return {
      ok: true,
      tier: s.tier || null,
      characterCount: s.character_count ?? null,
      characterLimit: s.character_limit ?? null,
      canClone: s.can_use_instant_voice_cloning ?? null,
      voiceSlotsUsed: s.voice_slots_used ?? null,
      voiceLimit: s.voice_limit ?? null,
    };
  } catch (e) {
    // A key restricted to TTS/voices (no user_read) is still a valid key.
    if (e.code === 'missing-permissions') {
      await request('/v1/voices', { key, query: { show_legacy: false } });
      return { ok: true, tier: null, limited: true, note: '키가 유효해요(사용자 정보 읽기 권한은 없음).' };
    }
    throw e;
  }
}

// ------------------------------------------------------------------ PCM helpers
function s16leToFloat32(buf) {
  const n = Math.floor(buf.byteLength / 2);
  const v = new DataView(buf, 0, n * 2);
  const out = new Float32Array(n);
  for (let i = 0; i < n; i++) out[i] = v.getInt16(i * 2, true) / 32768;
  return out;
}

function voiceIdOf(voice) {
  if (!voice) return '';
  if (typeof voice === 'string') return voice;
  return voice.data?.voiceId || voice.voiceId || (voice.engine === 'eleven-stock' ? voice.id : '') || '';
}

// ------------------------------------------------------------------ synthesis
function clamp01(x, d) { const n = Number(x); return Number.isFinite(n) ? Math.min(1, Math.max(0, n)) : d; }

async function synthesize(text, voice, { speed, signal, apiKey, model, previousText, nextText } = {}) {
  const key = requireKey(await resolveKey(apiKey));
  const voiceId = voiceIdOf(voice);
  if (!voiceId) throw new ElevenError('ElevenLabs 목소리 정보가 없어요.', { code: 'bad-voice' });
  const t = String(text || '').trim();
  if (!stripAudioTags(t)) throw new ElevenError('읽을 문장을 입력해 주세요.', { code: 'empty-text' });
  const sp = typeof speed === 'number' ? speed : 1;
  const stability = clamp01(voice?.data?.stability ?? voice?.stability, 0.5);
  const similarity = clamp01(voice?.data?.similarityBoost ?? voice?.similarityBoost, 0.75);
  const requested = model || (await resolveModel());

  const send = async (m, normalization) => {
    const speedOk = !NO_SPEED_MODELS.has(m) && sp >= 0.7 && sp <= 1.2;
    const b = {
      text: TAG_MODELS.has(m) ? t : stripAudioTags(t), // audio tags only on v3/v4
      model_id: m,
      apply_text_normalization: normalization,
      voice_settings: { stability, similarity_boost: similarity },
    };
    if (!NO_LANG_MODELS.has(m)) b.language_code = 'ko';
    if (speedOk && Math.abs(sp - 1) > 0.001) b.voice_settings.speed = Math.round(sp * 100) / 100;
    if (previousText) b.previous_text = stripAudioTags(previousText).slice(-1000);
    if (nextText) b.next_text = stripAudioTags(nextText).slice(0, 1000);
    const res = await request(`/v1/text-to-speech/${encodeURIComponent(voiceId)}`, {
      method: 'POST', key, signal, json: b, query: { output_format: 'pcm_24000' }, accept: 'audio/pcm',
    });
    return { res, speedApplied: speedOk };
  };
  const sendWithNormRetry = async (m) => {
    try { return await send(m, 'on'); } catch (e) {
      if (e.code === 'normalization') return send(m, 'auto');
      throw e;
    }
  };

  let modelId = requested, notice, out;
  try {
    out = await sendWithNormRetry(modelId);
  } catch (e) {
    const fallbackable = ['model', 'bad-request', 'bad-text'].includes(e.code) && modelId !== FALLBACK_TTS_MODEL;
    if (!fallbackable) throw e;
    modelId = FALLBACK_TTS_MODEL;
    out = await sendWithNormRetry(modelId);
    notice = `이 목소리 또는 요금제에서는 ${requested} 모델을 쓸 수 없어서 ${FALLBACK_TTS_MODEL} 모델로 읽었어요` +
      (e.detail ? ` (사유: ${String(e.detail).slice(0, 120)})` : '') + '.';
  }
  const { res, speedApplied } = out;
  const buf = await res.arrayBuffer();
  const ct = res.headers.get('content-type') || '';
  let pcm;
  if (/mpeg|mp3|wav|ogg|opus/.test(ct)) {
    // defensive: server ignored output_format → decode compressed audio
    const AC = globalThis.OfflineAudioContext || globalThis.webkitOfflineAudioContext;
    const ctx = new AC(1, 1, SAMPLE_RATE);
    const ab = await ctx.decodeAudioData(buf);
    pcm = new Float32Array(ab.getChannelData(0));
    if (ab.sampleRate !== SAMPLE_RATE) {
      const { resampleMono } = await import('../recorder.js');
      pcm = resampleMono(pcm, ab.sampleRate, SAMPLE_RATE);
    }
  } else {
    pcm = s16leToFloat32(buf);
  }
  const result = { pcm, sampleRate: SAMPLE_RATE, speedApplied, model: modelId };
  if (notice) result.notice = notice;
  return result;
}

// ------------------------------------------------------------------ voices
function newId() {
  const r = (globalThis.crypto?.randomUUID?.() || (Date.now().toString(36) + Math.random().toString(36).slice(2))).replace(/-/g, '');
  return 'v_' + r.slice(0, 12);
}
function customVoice({ name, meta = {}, voiceId, refAudio = null, extra = {} }) {
  return {
    id: newId(),
    name: String(name).trim(),
    engine: 'eleven',
    gender: meta.gender || 'neutral',
    age: meta.age || '30s',
    emoji: meta.emoji || '☁️',
    color: meta.color || '#2f80ed',
    description: meta.description || '',
    createdAt: Date.now(),
    refAudio,
    data: { voiceId, stability: clamp01(meta.stability, 0.5), similarityBoost: clamp01(meta.similarityBoost, 0.75), ...extra },
    spec: meta.spec || { speed: 1.0, pitch: 0, volume: 1.0, quality: 'normal', effects: {} },
  };
}

// LAST RESORT online cloning path: used only when offline Chatterbox (desktop WebGPU) is not possible.
// ElevenLabs Instant Voice Cloning needs a PAID plan (Starter or higher, about $6/month); the free plan cannot clone.
export const ELEVEN_CLONE_NOTICE = '온라인 복제(ElevenLabs)는 유료 요금제(Starter 이상, 월 약 6달러)가 있어야 쓸 수 있어요. 무료 요금제라면 무료·오프라인인 “내 목소리와 닮은 목소리 찾기”를 써 보세요.';
export const ELEVEN_CLONE_MIN_PLAN = 'starter';

export async function createEleven(ctx = {}, { name, ref, meta = {} } = {}) {
  if (!meta || meta.consent !== true) {
    throw new ElevenError('본인 목소리이거나 당사자의 동의를 받았다는 확인(동의 체크)이 필요해요.', { code: 'consent-required' });
  }
  if (!name || !String(name).trim()) throw new ElevenError('목소리 이름을 입력해 주세요.', { code: 'no-name' });
  const blob = ref instanceof Blob ? ref : ref?.blob;
  if (!(blob instanceof Blob) || !blob.size) throw new ElevenError('기준 음성(녹음 또는 파일)이 필요해요.', { code: 'no-ref' });
  if (ctx.getSettings) setContext({ getSettings: ctx.getSettings });
  const key = requireKey(await resolveKey(ctx.apiKey));
  const form = new FormData();
  form.append('name', String(name).trim());
  const ext = /wav/.test(blob.type) ? 'wav' : /mpeg|mp3/.test(blob.type) ? 'mp3' : /mp4|m4a|aac/.test(blob.type) ? 'm4a' : /webm/.test(blob.type) ? 'webm' : 'wav';
  form.append('files', blob, `reference.${ext}`);
  form.append('remove_background_noise', meta.removeBackgroundNoise ? 'true' : 'false');
  form.append('description', meta.description || '목소리 스튜디오에서 만든 복제 목소리 (동의 확인됨)');
  form.append('labels', JSON.stringify({ language: 'ko', ...(meta.gender ? { gender: meta.gender } : {}) }));
  let res;
  try {
    res = await request('/v1/voices/add', { method: 'POST', key, form, signal: ctx.signal });
  } catch (e) {
    // free plan → 401/402/403 with a plan/permission status: say up front that cloning needs Starter or higher
    if (['plan', 'payment', 'paid-plan-required', 'unusual-activity'].includes(e?.code) || e?.status === 402 || (e?.status === 403 && e?.code !== 'missing-permissions')) {
      throw new ElevenError(ELEVEN_CLONE_NOTICE, { status: e.status, code: 'clone-plan-required', detail: e.detail });
    }
    throw e;
  }
  const j = await res.json();
  if (!j.voice_id) throw new ElevenError('ElevenLabs가 목소리 ID를 돌려주지 않았어요.', { code: 'bad-response' });
  const v = customVoice({ name, meta, voiceId: j.voice_id, refAudio: blob, extra: { requiresVerification: !!j.requires_verification, source: 'ivc' } });
  v.consent = { given: true, at: Date.now(), source: meta.source || 'unknown' };
  return ctx.saveVoice ? (await ctx.saveVoice(v)) || v : v;
}

function padSample(text) {
  let t = String(text || '').replace(/\s+/g, ' ').trim();
  if (t.length < 100) t = (t ? t + ' ' : '') + KO_SAMPLE;
  if (t.length > 1000) t = t.slice(0, 1000);
  return t;
}
function b64ToBlob(b64, type) {
  const bin = atob(b64);
  const u8 = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) u8[i] = bin.charCodeAt(i);
  return new Blob([u8], { type: type || 'audio/mpeg' });
}

export async function designVoice({ description, sampleText } = {}, { signal, apiKey } = {}) {
  const key = requireKey(await resolveKey(apiKey));
  let desc = String(description || '').trim();
  if (!desc) throw new ElevenError('어떤 목소리인지 설명을 입력해 주세요(예: 차분한 30대 여성 아나운서).', { code: 'no-description' });
  if (!/한국|korean/i.test(desc)) desc += ' 한국어를 원어민처럼 자연스럽게 말하는 목소리.';
  if (desc.length < 20) desc += ' 또렷하고 자연스러운 발음.';
  if (desc.length > 1000) desc = desc.slice(0, 1000);
  const text = padSample(sampleText);
  let lastErr;
  for (const model_id of DESIGN_MODELS) {
    try {
      const res = await request('/v1/text-to-voice/design', {
        method: 'POST', key, signal, query: { output_format: 'mp3_44100_128' },
        json: { voice_description: desc, model_id, text, auto_generate_text: false },
      });
      const j = await res.json();
      return (j.previews || []).map((p) => {
        const blob = b64ToBlob(p.audio_base_64, p.media_type);
        return {
          id: p.generated_voice_id,
          audioUrl: URL.createObjectURL(blob),
          durationMs: Math.round((p.duration_secs || 0) * 1000),
          mediaType: p.media_type || 'audio/mpeg',
          blob,
          model: model_id,
          text: j.text || text,
          description: desc,
        };
      });
    } catch (e) {
      lastErr = e;
      if (e.code !== 'model') throw e;
    }
  }
  throw lastErr;
}

export async function saveDesignedVoice({ previewId, name, description, meta = {} } = {}, { apiKey, saveVoice, preview } = {}) {
  if (!previewId) throw new ElevenError('저장할 미리듣기를 골라 주세요.', { code: 'no-preview' });
  if (!name || !String(name).trim()) throw new ElevenError('목소리 이름을 입력해 주세요.', { code: 'no-name' });
  const key = requireKey(await resolveKey(apiKey));
  let desc = String(description || meta.description || '설명으로 만든 목소리').trim();
  if (desc.length < 20) desc = (desc + ' — 목소리 스튜디오에서 설명으로 만든 목소리').slice(0, 1000);
  const res = await request('/v1/text-to-voice', {
    method: 'POST', key,
    json: { voice_name: String(name).trim(), voice_description: desc, generated_voice_id: previewId, labels: { language: 'ko' } },
  });
  const j = await res.json();
  const v = customVoice({
    name, meta: { ...meta, description: meta.description || description || '' }, voiceId: j.voice_id,
    refAudio: preview?.blob || null, extra: { source: 'design', previewUrl: j.preview_url || null },
  });
  return saveVoice ? (await saveVoice(v)) || v : v;
}

let voicesCache = null;
export async function onlineVoices({ apiKey, refresh = false } = {}) {
  if (voicesCache && !refresh) return voicesCache;
  const key = await resolveKey(apiKey); // GET /v1/voices also works without a key (premade voices only)
  let res;
  try {
    res = await request('/v1/voices', { key: key || undefined, query: { show_legacy: false } });
  } catch (e) {
    if (!key || !['invalid-key', 'missing-permissions'].includes(e.code)) throw e;
    res = await request('/v1/voices', { query: { show_legacy: false } }); // premade list is public
  }
  const j = await res.json();
  voicesCache = (j.voices || [])
    .filter((v) => v.category === 'premade')
    .map((v) => ({
      voiceId: v.voice_id,
      name: v.name,
      labels: v.labels || {},
      previewUrl: v.preview_url || null,
      description: v.description || '',
      category: v.category,
    }));
  return voicesCache;
}

export async function removeRemote(voiceOrId, { apiKey } = {}) {
  const id = voiceIdOf(voiceOrId);
  if (!id) return { ok: true, deleted: false };
  const key = requireKey(await resolveKey(apiKey));
  try {
    await request(`/v1/voices/${encodeURIComponent(id)}`, { method: 'DELETE', key });
    return { ok: true, deleted: true };
  } catch (e) {
    if (e.code === 'not-found') return { ok: true, deleted: false };
    throw e;
  }
}

const backend = {
  id: 'eleven',
  async status() {
    const key = await resolveKey();
    return { state: key ? 'ready' : 'no-key', online: typeof navigator === 'undefined' ? true : navigator.onLine !== false };
  },
  async download() { return this.status(); },
  async remove() { /* nothing stored locally */ },
  synthesize,
  setContext,
  stripAudioTags,
  testKey,
  createEleven,
  designVoice,
  saveDesignedVoice,
  onlineVoices,
  removeRemote,
};

export default backend;
