// ai.js — AI layer (owned by the AI-layer engineer). Offline-first provider router.
//
// Principle (user): do everything possible in the app; go online only for what the device really can't do.
// Providers: 'local' (기기 안 AI, WebLLM on desktop WebGPU) · 'claude' · 'gpt' · 'gemini' · 'rules' (간단 초안, always works).
// Setting aiProvider = 'auto' | 'local' | 'claude' | 'gpt' | 'gemini' (default 'auto').
//   auto: local if downloaded + supported + the task fits a small model → else first online provider with a key
//         (Claude → GPT → Gemini) → else local even for a big task → else rules. Availability failures
//         (offline / no key / not downloaded / network / server) fall through to the next one; a refusal is final.
//   explicit provider: only that one; if it is unavailable (offline, no key, not downloaded) the rules draft is
//         returned with a Korean notice instead of an error. Other errors (bad key, billing, refusal) are thrown.
// Every result carries servedBy: { provider, label, model, draft, fallbackModel? } and optional notice (Korean).
// Keys (anthropicApiKey, openaiApiKey, geminiApiKey, elevenApiKey) are read from settings at call time,
// sent only to their own provider, never logged, never returned.
//
// default export (bound onto engine.ai by index.js; init called with { getSettings, saveVoice }):
//   init(ctx)
//   status() → { online, aiProvider, claude, gpt, gemini, eleven (bool: key set), local: { state, supported, reason?, label, sizeBytes, progress },
//                active: { provider, label } (who would serve a typical task right now) }
//   plan(kind) → [{ provider, label }]   order that would be tried for 'script'|'lyrics'|'voice'|'polish'
//   testKey('claude'|'gpt'|'gemini'|'eleven')  → { ok, provider, model, ... }  (free metadata calls)
//   writeScript({ topic, mood, cast, count, continueFrom }, { signal, provider? }) → { cast?, lines, servedBy, notice?, draft? }
//   writeLyrics({ topic, mood, genre, lengthSec, title?, style? }, { signal, provider? }) → { title, sections, text, servedBy, notice?, draft? }
//   designVoice({ description, count=3 }, { signal, provider? }) → { voices: DesignedVoice[], servedBy, notice? }
//        DesignedVoice = { id, name, emoji, color, persona, description, gender, age,
//                          voice: { engine:'supertonic', style, mix? }, spec: VoiceSpec }   ← synthesize offline as-is
//   saveDesignedVoice({ design, name? }) → CustomVoice (engine:'supertonic') saved via ctx.saveVoice
//        (legacy ElevenLabs path still works: saveDesignedVoice({ previewId, name, description, meta }))
//   polishScript({ text }, { signal, provider? }) → { text, servedBy, notice? }
//   designVoiceOnline({ description, sampleText }) → ElevenLabs Voice Design previews (optional extra, needs key)
//   local.*: localStatus(), localCapabilities(), localDownload(onProgress, { signal }), localRemove(), localUnload(), onLocalStatus(cb)
//   cloneInfo() → { eleven: { needsPaidPlan, minPlan, notice } }
//   onlineVoices(), removeRemote()   (ElevenLabs, unchanged)
// named exports: SCRIPT_MODEL, PROVIDER_LABEL, buildTask, pickOrder

import elevenBackend, * as eleven from './backends/eleven.js';
import { TASKS, voiceTraitsTask } from './llm/tasks.js';
import { PROVIDERS, ONLINE_ORDER, CLAUDE_MODEL, GPT_MODEL, GEMINI_MODEL, isOnline } from './llm/providers.js';
import { designVoiceRules, scriptDraft, lyricsDraft, polishRules } from './llm/rules.js';
import local, { LLM_CACHE_PREFIX } from './llm/local.js';

export const SCRIPT_MODEL = CLAUDE_MODEL;
export const MODELS = { claude: CLAUDE_MODEL, gpt: GPT_MODEL, gemini: GEMINI_MODEL };
export { LLM_CACHE_PREFIX };
export const PROVIDER_LABEL = { local: '기기 안 AI', claude: 'Claude', gpt: 'GPT', gemini: 'Gemini', rules: '간단 초안' };
const PROVIDER_IDS = ['auto', 'local', 'claude', 'gpt', 'gemini'];
const DATA_URL = (f) => new URL(`../../data/${f}`, import.meta.url).href;

let ctx = { getSettings: async () => ({}), saveVoice: null };
const previewCache = new Map(); // ElevenLabs generated_voice_id → preview (legacy design path)
const designCache = new Map(); // DesignedVoice id → DesignedVoice (so saveDesignedVoice({ id }) works too)

function init(c = {}) {
  ctx = { ...ctx, ...c };
  eleven.setContext({ getSettings: ctx.getSettings });
  return api;
}
async function settings() { return (await ctx.getSettings?.()) || {}; }
const key = (s, p) => String(s?.[PROVIDERS[p].settingKey] || '').trim();

// grounding data (cached)
const jsonCache = {};
async function loadJson(name) {
  if (!jsonCache[name]) {
    jsonCache[name] = fetch(DATA_URL(name)).then((r) => (r.ok ? r.json() : null)).catch(() => null);
  }
  const v = await jsonCache[name];
  if (!v) delete jsonCache[name];
  return v;
}

/** Build the task object for a kind (exported for tests). */
export async function buildTask(kind, params = {}) {
  const make = TASKS[kind];
  if (!make) throw new Error('알 수 없는 AI 작업: ' + kind);
  if (kind === 'voice') return make({ ...params, baseVoices: params.baseVoices || (await loadJson('base-voices.json')) });
  return make(params);
}

/** Order of providers to try. Exported for tests. */
export function pickOrder({ pref = 'auto', task, s = {}, online = true, localReady = false, localSupported = false }) {
  const withKey = ONLINE_ORDER.filter((p) => key(s, p));
  if (pref && pref !== 'auto' && PROVIDER_IDS.includes(pref)) return [pref, 'rules'];
  const order = [];
  if (localReady && task?.localFit !== false) order.push('local');
  if (online) order.push(...withKey);
  if (localReady && !order.includes('local')) order.push('local'); // beyond its comfort zone, but better than a template
  order.push('rules');
  return order;
}

const AVAILABILITY = new Set(['no-key', 'offline', 'not-downloaded', 'unsupported', 'network', 'server', 'overloaded', 'rate-limit', 'gpu', 'local-error', 'bad-json', 'max-tokens', 'quota']);

async function localState() {
  try {
    const s = await local.status();
    return { ready: s.state === 'ready', supported: s.state !== 'unsupported', s };
  } catch { return { ready: false, supported: false, s: { state: 'unsupported' } }; }
}

function servedBy(provider, model, extra = {}) {
  return { provider, label: PROVIDER_LABEL[provider], model: model || null, draft: provider === 'rules', ...extra };
}

function rulesFor(kind, params, extra) {
  switch (kind) {
    case 'script': return scriptDraft(params);
    case 'lyrics': return lyricsDraft(params);
    case 'polish': return polishRules(params);
    case 'voice': return designVoiceRules(params, extra);
    default: throw new Error('no rules for ' + kind);
  }
}

/** local traits → { voices:[raw voice] } in the same shape the voice task's finalize() expects */
async function traitsToVoices(traits, params) {
  const templates = (await loadJson('templates.json'))?.templates || [];
  const baseVoices = await loadJson('base-voices.json');
  const voices = [];
  traits.forEach((t, i) => {
    const pace = t.pace === '빠름' ? ' 빠른' : t.pace === '느림' ? ' 느린' : '';
    const text = `${params.description || ''} ${t.traits.join(' ')}${pace}`;
    const r = designVoiceRules({ description: text, count: 1, override: { gender: t.gender, age: t.age, name: t.name, emoji: t.emoji, persona: t.persona } }, { templates, baseVoices });
    const v = r.voices[0];
    if (i > 0 && voices.some((x) => JSON.stringify(x.voice) === JSON.stringify(v.voice))) {
      // identical mix → nudge so candidates differ audibly
      v.spec.effects.warmth = Math.min(3, v.spec.effects.warmth + (i % 2 ? 1 : -0.5));
      v.spec.speed = Math.round((v.spec.speed + (i % 2 ? -0.03 : 0.03)) * 100) / 100;
    }
    voices.push({
      name: v.name, emoji: v.emoji, persona: v.persona, description: v.persona,
      gender: v.gender, age: v.age, styles: Object.entries(v.voice.mix || { [v.voice.style]: 1 }).map(([id, weight]) => ({ id, weight })),
      speed: v.spec.speed, pitch: v.spec.pitch, warmth: v.spec.effects.warmth, brightness: v.spec.effects.brightness, robot: !!v.spec.effects.robot,
    });
  });
  return { voices };
}

/** Core router. */
async function route(kind, params = {}, { signal, provider: forced } = {}) {
  const s = await settings();
  const pref = forced || s.aiProvider || 'auto';
  const task = await buildTask(kind, params);
  const online = isOnline();
  const ls = await localState();
  const order = pickOrder({ pref, task, s, online, localReady: ls.ready, localSupported: ls.supported });
  const failures = [];
  for (const p of order) {
    if (signal?.aborted) throw Object.assign(new Error('취소했어요.'), { code: 'aborted' });
    if (p === 'rules') {
      const extra = kind === 'voice' ? { templates: (await loadJson('templates.json'))?.templates || [], baseVoices: await loadJson('base-voices.json') } : undefined;
      const r = rulesFor(kind, params, extra);
      const { parsed, ...rest } = r;
      const out = { ...rest, servedBy: servedBy('rules', null) };
      out.draft = true;
      const labels = [...new Set(failures.map((f) => PROVIDER_LABEL[f.provider] || f.provider))].join('·');
      const instead = kind === 'polish' ? '대신 띄어쓰기·문장부호만 간단히 손봤어요.' : kind === 'voice' ? '대신 설명 속 낱말로 간단히 골랐어요.' : '대신 간단 초안을 만들었어요.';
      out.notice = failures.length === 1
        ? `${failures[0].message} ${instead}`
        : failures.length > 1
        ? `${labels}로 만들지 못했어요(${failures[failures.length - 1].message}) ${instead}`
        : (kind === 'voice' ? '인터넷·기기 안 AI 없이 설명 속 낱말로 고른 간단 설정이에요.' : kind === 'polish' ? '인터넷·기기 안 AI 없이 띄어쓰기·문장부호만 간단히 손봤어요.' : '인터넷·기기 안 AI 없이 만든 간단 초안이에요. 마음대로 고쳐 쓰세요.');
      return out;
    }
    try {
      let res;
      if (p === 'local') {
        if (!ls.ready) throw Object.assign(new Error(ls.supported ? '기기 안 AI 모델이 아직 없어요.' : (ls.s.reason || '이 기기에서는 기기 안 AI를 쓸 수 없어요.')), { code: ls.supported ? 'not-downloaded' : 'unsupported', provider: 'local' });
        if (kind === 'voice') {
          // small model: labels only → parameters via the curated rule table (see tasks.voiceTraitsTask)
          const tt = voiceTraitsTask(params);
          res = await local.run(tt, { signal });
          res.data = await traitsToVoices(tt.finalize(res.data).traits, params);
        } else {
          res = await local.run(task, { signal });
        }
      } else {
        res = await PROVIDERS[p].run(task, { apiKey: key(s, p), signal });
      }
      const out = task.finalize(res.data);
      const extra = {};
      if (p === 'claude' && res.model && res.model !== CLAUDE_MODEL) extra.fallbackModel = res.model; // server-side fallback answered
      if (res.stats) extra.stats = res.stats;
      out.servedBy = servedBy(p, res.model, extra);
      if (failures.length) out.notice = `${failures.map((f) => `${PROVIDER_LABEL[f.provider] || f.provider}: ${f.message}`).join(' / ')} → ${PROVIDER_LABEL[p]}(으)로 대신 만들었어요.`;
      return out;
    } catch (e) {
      if (e?.code === 'aborted' || signal?.aborted) throw Object.assign(new Error('취소했어요.'), { code: 'aborted' });
      const isAuto = pref === 'auto';
      const err = { provider: p, code: e?.code, message: e?.message || String(e) };
      // explicit choice: only availability problems fall back to the rules draft; everything else is the user's to fix
      // (a weak/broken model output — bad JSON, cut off, rewrote too much — is never the user's fault either)
      const modelFault = ['bad-json', 'max-tokens', 'changed-too-much', 'empty', 'local-error', 'gpu'].includes(e?.code);
      if (!isAuto && !modelFault && !['no-key', 'offline', 'not-downloaded', 'unsupported', 'network'].includes(e?.code)) throw e;
      // auto: a refusal or a bad request is final (another model shouldn't be used to get around it)
      if (isAuto && ['refusal', 'bad-request', 'empty-input'].includes(e?.code)) throw e;
      if (isAuto && !modelFault && !AVAILABILITY.has(e?.code) && !['invalid-key', 'permission', 'billing', 'not-found', 'region', 'api', 'unknown'].includes(e?.code)) throw e;
      failures.push(err);
    }
  }
  throw Object.assign(new Error('AI로 만들지 못했어요.'), { code: 'no-provider', failures });
}

// ------------------------------------------------------------------ tasks
const writeScript = (params, opts) => route('script', params, opts);
const writeLyrics = (params, opts) => route('lyrics', params, opts);
const polishScript = (params, opts) => route('polish', params, opts);

async function designVoice(params = {}, opts = {}) {
  const r = await route('voice', { description: params.description, count: params.count ?? 3 }, opts);
  for (const v of r.voices || []) designCache.set(v.id, v);
  return r;
}

/** DesignedVoice → CustomVoice (offline Supertonic record, same shape the UI's voiceRefOf() understands). */
function customFromDesign(d, { name, servedBy: sb } = {}) {
  const now = Date.now();
  return {
    id: `v_${now.toString(36)}${Math.random().toString(36).slice(2, 7)}`,
    name: String(name || d.name || '새 목소리').trim().slice(0, 30),
    engine: 'supertonic',
    gender: d.gender, age: d.age, emoji: d.emoji, color: d.color,
    description: d.description || d.persona || '',
    createdAt: now,
    voice: { ...d.voice },
    data: { style: d.voice.style, ...(d.voice.mix ? { mix: { ...d.voice.mix } } : {}), source: 'design', persona: d.persona || '', designedBy: sb || null },
    spec: JSON.parse(JSON.stringify(d.spec)),
  };
}

async function saveDesignedVoice(args = {}) {
  const design = args.design || (args.id && designCache.get(args.id)) || (args.previewId && designCache.get(args.previewId));
  if (design) {
    const v = customFromDesign(design, { name: args.name, servedBy: args.servedBy });
    return ctx.saveVoice ? (await ctx.saveVoice(v)) || v : v;
  }
  // legacy: ElevenLabs Voice Design preview (optional online extra)
  const preview = previewCache.get(args.previewId);
  return eleven.saveDesignedVoice({ previewId: args.previewId, name: args.name, description: args.description, meta: args.meta || {} }, { saveVoice: ctx.saveVoice, preview });
}

// ------------------------------------------------------------------ status / keys
async function status() {
  const s = await settings();
  const ls = await localState();
  const online = isOnline();
  const pref = PROVIDER_IDS.includes(s.aiProvider) ? s.aiProvider : 'auto';
  const order = pickOrder({ pref, task: { localFit: true }, s, online, localReady: ls.ready, localSupported: ls.supported });
  // ‘지금 맡을 곳’ = 실제로 쓸 수 있는 첫 번째(키 없음·오프라인·모델 미설치는 건너뜀)
  const usable = (p) => p === 'rules' || (p === 'local' ? ls.ready : online && !!key(s, p));
  const first = order.find(usable) || 'rules';
  return {
    online,
    aiProvider: pref,
    claude: !!key(s, 'claude'),
    gpt: !!key(s, 'gpt'),
    gemini: !!key(s, 'gemini'),
    eleven: !!String(s.elevenApiKey || '').trim(),
    local: { state: ls.s.state, supported: ls.supported, reason: ls.s.reason, label: ls.s.label, model: ls.s.model, sizeBytes: ls.s.sizeBytes, progress: ls.s.progress, loaded: !!ls.s.loaded },
    active: { provider: first, label: PROVIDER_LABEL[first] },
    models: { ...MODELS, local: ls.s.model || null },
  };
}

async function plan(kind = 'script') {
  const s = await settings();
  const ls = await localState();
  const task = kind === 'script' ? { localFit: true } : await buildTask(kind, kind === 'voice' ? { description: '-' } : kind === 'polish' ? { text: '-' } : {}).catch(() => ({ localFit: true }));
  return pickOrder({ pref: s.aiProvider || 'auto', task, s, online: isOnline(), localReady: ls.ready, localSupported: ls.supported })
    .map((p) => ({ provider: p, label: PROVIDER_LABEL[p] }));
}

async function testKey(kind) {
  const k = String(kind || '').toLowerCase();
  const map = { claude: 'claude', anthropic: 'claude', gpt: 'gpt', openai: 'gpt', gemini: 'gemini', google: 'gemini' };
  if (map[k]) {
    const p = map[k];
    return PROVIDERS[p].testKey(key(await settings(), p));
  }
  if (k === 'eleven' || k === 'elevenlabs') return eleven.testKey();
  throw new Error('알 수 없는 연결 종류: ' + kind);
}

// ------------------------------------------------------------------ public object
const api = {
  init,
  status,
  plan,
  testKey,
  writeScript,
  writeLyrics,
  designVoice,
  saveDesignedVoice,
  polishScript,
  // optional online extra: ElevenLabs Voice Design (needs an ElevenLabs key; previews are ElevenLabs voices)
  async designVoiceOnline({ description, sampleText } = {}, opts = {}) {
    const previews = await eleven.designVoice({ description, sampleText }, opts);
    for (const p of previews) previewCache.set(p.id, p);
    return previews;
  },
  // 기기 안 AI (on-device LLM)
  localStatus: () => local.status(),
  localCapabilities: () => local.capabilities(),
  localDownload: (onProgress, opts) => local.download(onProgress, opts),
  localRemove: () => local.remove(),
  localUnload: () => local.unload(),
  onLocalStatus: (cb) => local.onStatus(cb),
  cloneInfo() {
    return { eleven: { needsPaidPlan: true, minPlan: eleven.ELEVEN_CLONE_MIN_PLAN || 'starter', notice: eleven.ELEVEN_CLONE_NOTICE } };
  },
  onlineVoices(opts) { return eleven.onlineVoices(opts); },
  removeRemote(voiceOrId) { return eleven.removeRemote(voiceOrId); },
  eleven: elevenBackend,
  local,
};

export default api;
