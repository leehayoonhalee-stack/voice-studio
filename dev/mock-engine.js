// 개발용 가짜 엔진 — SPEC 의 엔진 API 를 흉내 낸다. 제품 코드에서는 절대 불러오지 않는다.
// 사용: index.html?mock=1  (옵션: &ready=1 기본 음성 준비됨, &clone=unsupported|ready, &keys=1 AI 키 연결됨(Claude·ElevenLabs), &keys=all (+GPT·Gemini),
//   &llm=unsupported|ready 기기 안 AI 상태, &fail=1 합성 실패)
const params = new URLSearchParams(location.search);
const P = 'vs_mock_';
const delay = (ms, signal) => new Promise((resolve, reject) => {
  const t = setTimeout(resolve, ms);
  signal?.addEventListener('abort', () => { clearTimeout(t); reject(new DOMException('취소했어요.', 'AbortError')); }, { once: true });
});
const load = (k, d) => { try { const v = localStorage.getItem(P + k); return v ? JSON.parse(v) : d; } catch { return d; } };
const save = (k, v) => { try { localStorage.setItem(P + k, JSON.stringify(v)); } catch { /* 무시 */ } };
const id = (p) => `${p}_${Math.random().toString(36).slice(2, 9)}`;

const listeners = new Map();
const emit = (evt, data) => (listeners.get(evt) || new Set()).forEach((cb) => { try { cb(data); } catch (e) { console.error(e); } });

const state = {
  supertonic: { state: params.get('ready') === '1' || load('st_ready', false) ? 'ready' : 'none', progress: 0, bytes: 0, total: 96 * 1024 * 1024 },
  cloneLocal: params.get('clone') === 'unsupported'
    ? { state: 'unsupported', progress: 0, bytes: 0, reason: '이 기기는 WebGPU 를 지원하지 않아요. PC·맥 크롬을 권장해요.' }
    : { state: params.get('clone') === 'ready' || load('cl_ready', false) ? 'ready' : 'none', progress: 0, bytes: 0, total: 1.5 * 1024 ** 3 },
  eleven: { state: 'no-key', online: navigator.onLine },
  device: { state: 'ready', koreanVoices: 1 },
  busy: false,
};
const setSub = (k, v) => { state[k] = { ...state[k], ...v }; emit('status', engine.status()); };

let settings = load('settings', {});
if (params.get('keys') === '1') settings = { ...settings, elevenApiKey: 'mock-eleven', anthropicApiKey: 'mock-claude' };
if (params.get('keys') === 'all') settings = { ...settings, elevenApiKey: 'mock-eleven', anthropicApiKey: 'mock-claude', openaiApiKey: 'mock-openai', geminiApiKey: 'mock-gemini' };

// ---------------------------------------------------------------- 기기 안 AI (가짜)
const LLM_SIZE = 2831e6;
const llmListeners = new Set();
let llm = params.get('llm') === 'unsupported'
  ? { state: 'unsupported', progress: 0, loaded: false, reason: '이 기기에서는 기기 안 AI 를 쓸 수 없어요. WebGPU 를 지원하는 컴퓨터(크롬·엣지)에서 써 주세요.' }
  : { state: params.get('llm') === 'ready' || load('llm_ready', false) ? 'ready' : 'none', progress: 0, loaded: false };
const llmSet = (patch) => { llm = { ...llm, ...patch, model: 'gemma-4-E2B-it-q4f16_1-MLC', label: 'Gemma 4 E2B', sizeBytes: LLM_SIZE }; llmListeners.forEach((cb) => { try { cb({ ...llm }); } catch (e) { console.error(e); } }); };
llmSet({});
const LABEL = { local: '기기 안 AI', claude: 'Claude', gpt: 'GPT', gemini: 'Gemini', rules: '간단 초안' };
const KEY_OF = { claude: 'anthropicApiKey', gpt: 'openaiApiKey', gemini: 'geminiApiKey' };
/** 실제 ai.js 처럼 누가 맡을지 고른다 → [provider, notice] */
function routeAi() {
  const pref = settings.aiProvider || 'auto';
  const online = navigator.onLine;
  if (pref !== 'auto') {
    if (pref === 'local') return llm.state === 'ready' ? ['local'] : ['rules', '기기 안 AI 모델이 아직 없어요. 대신 간단 초안을 만들었어요.'];
    if (!settings[KEY_OF[pref]]) return ['rules', `${LABEL[pref]} API 키가 없어요. 설정 → AI 연결에서 키를 넣어 주세요. 대신 간단 초안을 만들었어요.`];
    if (!online) return ['rules', '인터넷에 연결되어 있지 않아요. 대신 간단 초안을 만들었어요.'];
    return [pref];
  }
  if (llm.state === 'ready') return ['local'];
  if (online) for (const p of ['claude', 'gpt', 'gemini']) if (settings[KEY_OF[p]]) return [p];
  return ['rules', '인터넷·기기 안 AI 없이 만든 간단 초안이에요. 마음대로 고쳐 쓰세요.'];
}
const servedBy = (p) => ({ provider: p, label: LABEL[p], model: p === 'rules' ? null : `mock-${p}`, draft: p === 'rules' });
state.eleven.state = settings.elevenApiKey ? 'ready' : 'no-key';

// ---------------------------------------------------------------- 가짜 소리 (사인파 + 음절 엔벨로프 → WAV)
const STYLE_HZ = { F1: 230, F2: 260, F3: 210, F4: 245, F5: 200, M1: 120, M2: 140, M3: 110, M4: 130, M5: 100 };
function baseHz(voice) {
  if (voice?.engine === 'supertonic') return STYLE_HZ[voice.style] || 180;
  const s = String(voice?.id || voice?.voiceId || 'x');
  let h = 0;
  for (const ch of s) h = (h * 31 + ch.charCodeAt(0)) >>> 0;
  return 110 + (h % 150);
}
function tone(text, voice, spec = {}, sr = 24000) {
  const speed = spec.speed || 1;
  const sec = Math.min(8, Math.max(0.6, (String(text).length * 0.075) / speed));
  const n = Math.round(sec * sr);
  const pcm = new Float32Array(n);
  const f0 = baseHz(voice) * 2 ** ((spec.pitch || 0) / 12);
  const syl = 5.5 * speed;
  const vol = Math.min(1, (spec.volume || 1) * 0.35);
  for (let i = 0; i < n; i += 1) {
    const t = i / sr;
    const env = Math.max(0, Math.sin(Math.PI * ((t * syl) % 1))) ** 0.6;
    const vib = 1 + 0.01 * Math.sin(2 * Math.PI * 5 * t);
    const fade = Math.min(1, t * 20, (sec - t) * 20);
    pcm[i] = vol * env * fade * (Math.sin(2 * Math.PI * f0 * vib * t) * 0.7 + Math.sin(4 * Math.PI * f0 * t) * 0.2);
  }
  return pcm;
}
function wav(pcm, sr = 24000) {
  const buf = new ArrayBuffer(44 + pcm.length * 2);
  const v = new DataView(buf);
  const w = (o, s) => { for (let i = 0; i < s.length; i += 1) v.setUint8(o + i, s.charCodeAt(i)); };
  w(0, 'RIFF'); v.setUint32(4, 36 + pcm.length * 2, true); w(8, 'WAVE'); w(12, 'fmt ');
  v.setUint32(16, 16, true); v.setUint16(20, 1, true); v.setUint16(22, 1, true); v.setUint32(24, sr, true);
  v.setUint32(28, sr * 2, true); v.setUint16(32, 2, true); v.setUint16(34, 16, true); w(36, 'data'); v.setUint32(40, pcm.length * 2, true);
  for (let i = 0; i < pcm.length; i += 1) v.setInt16(44 + i * 2, Math.max(-1, Math.min(1, pcm[i])) * 0x7fff, true);
  return new Blob([buf], { type: 'audio/wav' });
}
function result(pcm, sr = 24000) {
  const blob = wav(pcm, sr);
  return { blob, url: URL.createObjectURL(blob), durationMs: Math.round((pcm.length / sr) * 1000), sampleRate: sr };
}
function needVoiceReady(voice) {
  if (params.get('fail') === '1') throw new Error('(가짜) 합성에 실패했어요.');
  if (voice?.engine === 'supertonic' && state.supertonic.state !== 'ready') {
    // 실제 엔진처럼 '모델 없음' 을 알려 주되, 개발 편의를 위해 소리는 낸다
    console.info('[mock] 기본 음성 모델 없이 가짜 소리를 냅니다.');
  }
  if ((voice?.engine === 'eleven' || voice?.engine === 'eleven-stock') && !navigator.onLine) throw new Error('ElevenLabs 목소리는 인터넷이 필요해요.');
}

// ---------------------------------------------------------------- 저장소
const kinds = { chats: load('chats', []), stories: load('stories', []), voices: load('voices', []) };
const persist = (kind) => save(kind, kind === 'voices' ? kinds.voices.map((v) => ({ ...v, refAudio: null })) : kinds[kind]);

// ---------------------------------------------------------------- 녹음
function fakeRecorder() {
  let levelCb = null;
  const start = Date.now();
  const timer = setInterval(() => levelCb?.(0.2 + Math.random() * 0.7), 90);
  return {
    level(cb) { levelCb = cb; },
    async stop() {
      clearInterval(timer);
      const sec = Math.max(1, (Date.now() - start) / 1000);
      const pcm = tone('가'.repeat(Math.round(sec * 13)), { engine: 'supertonic', style: 'F3' }, {});
      const warnings = sec < 10 ? ['(가짜) 녹음이 짧아요.'] : [];
      return { blob: wav(pcm), durationMs: Math.round(sec * 1000), warnings };
    },
  };
}

async function fakeDownload(key, total, onProgress, signal) {
  setSub(key, { state: 'downloading', progress: 0 });
  const steps = 20;
  for (let i = 1; i <= steps; i += 1) {
    await delay(params.get('fast') === '1' ? 20 : 150, signal);
    const loaded = Math.round((total * i) / steps);
    onProgress?.({ loaded, total, file: `model-part-${i}.onnx` });
    setSub(key, { progress: i / steps, bytes: loaded });
  }
  setSub(key, { state: 'ready', progress: 1, bytes: total });
  save(key === 'supertonic' ? 'st_ready' : 'cl_ready', true);
}

export const engine = {
  mock: true,
  on(evt, cb) { if (!listeners.has(evt)) listeners.set(evt, new Set()); listeners.get(evt).add(cb); return () => listeners.get(evt).delete(cb); },
  off(evt, cb) { listeners.get(evt)?.delete(cb); },
  async init() { await delay(80); return engine; },
  status() {
    return JSON.parse(JSON.stringify({ ...state, eleven: { ...state.eleven, online: navigator.onLine } }));
  },
  capabilities() { return { webgpu: !!navigator.gpu, wasmThreads: false, deviceTTS: 'speechSynthesis' in window, mediaRecorder: 'MediaRecorder' in window, isMobile: /Mobi/.test(navigator.userAgent), persistentStorage: !!navigator.storage?.persist }; },

  models: {
    async download(which, onProgress) {
      if (which === 'supertonic') return fakeDownload('supertonic', state.supertonic.total, onProgress);
      if (which === 'clone-local') {
        if (state.cloneLocal.state === 'unsupported') throw new Error(state.cloneLocal.reason);
        return fakeDownload('cloneLocal', state.cloneLocal.total, onProgress);
      }
      throw new Error(`알 수 없는 모델: ${which}`);
    },
    async remove(which) {
      await delay(200);
      if (which === 'supertonic') { setSub('supertonic', { state: 'none', progress: 0, bytes: 0 }); save('st_ready', false); }
      else { setSub('cloneLocal', { state: 'none', progress: 0, bytes: 0 }); save('cl_ready', false); }
      return true;
    },
    async estimate() {
      const used = (state.supertonic.state === 'ready' ? state.supertonic.total : 0) + (state.cloneLocal.state === 'ready' ? state.cloneLocal.total : 0) + 3e6;
      return { usage: used, quota: 8 * 1024 ** 3, persisted: load('persisted', false) };
    },
    async persist() { await delay(150); save('persisted', true); return true; },
  },

  async synthesize({ text, voice, spec } = {}, { signal } = {}) {
    if (!String(text || '').trim()) throw new Error('읽을 문장이 없어요.');
    needVoiceReady(voice);
    await delay(250 + Math.min(900, String(text).length * 6), signal);
    return result(tone(text, voice, spec));
  },

  async renderConversation({ cast = [], lines = [] } = {}, onProgress = () => {}, { signal } = {}) {
    const sr = 24000;
    const byId = new Map(cast.map((c) => [c.id, c]));
    const parts = [];
    const segments = [];
    let cursor = 0;
    onProgress({ done: 0, total: lines.length, lineId: lines[0]?.id || null });
    for (let i = 0; i < lines.length; i += 1) {
      const l = lines[i];
      const c = byId.get(l.castId);
      if (!c) throw new Error('출연진을 찾지 못한 대사가 있어요.');
      needVoiceReady(c.voice);
      await delay(params.get('fast') === '1' ? 30 : 180, signal);
      const pcm = tone(l.text, c.voice, c.spec, sr);
      const startMs = Math.round((cursor / sr) * 1000);
      parts.push(pcm);
      cursor += pcm.length;
      const endMs = Math.round((cursor / sr) * 1000);
      const pause = new Float32Array(Math.round(((l.pauseAfterMs || 0) / 1000) * sr));
      parts.push(pause);
      cursor += pause.length;
      segments.push({ lineId: l.id, castId: l.castId, startMs, endMs, url: null });
      onProgress({ done: i + 1, total: lines.length, lineId: lines[i + 1]?.id || l.id });
    }
    const all = new Float32Array(cursor);
    let o = 0;
    for (const p of parts) { all.set(p, o); o += p.length; }
    return { ...result(all, sr), segments };
  },

  async toMp3(blob) {
    await delay(300);
    return new Blob([await blob.arrayBuffer()], { type: 'audio/mpeg' }); // (가짜) 실제로는 WAV 데이터
  },

  recorder: {
    start() {
      if (params.get('nomic') === '1') throw Object.assign(new Error('마이크 권한이 없어요.'), { name: 'NotAllowedError' });
      return fakeRecorder();
    },
    async fromFile(file) {
      await delay(400);
      if (!file || !/^audio\//.test(file.type || 'audio/')) throw new Error('음성 파일이 아니에요.');
      const sec = Math.max(3, Math.min(60, file.size / 16000));
      const warnings = [];
      if (sec < 10) warnings.push('(가짜) 10초보다 짧아요.');
      if (sec > 30) warnings.push('(가짜) 30초가 넘어서 앞부분 30초만 써요.');
      return { blob: wav(tone('가'.repeat(Math.round(Math.min(sec, 30) * 13)), { engine: 'supertonic', style: 'M3' }, {})), durationMs: Math.round(Math.min(sec, 30) * 1000), warnings };
    },
  },

  clone: {
    async createLocal({ name, ref, meta = {} } = {}, { onProgress } = {}) {
      if (state.cloneLocal.state !== 'ready') throw new Error('오프라인 복제 모델을 먼저 받아 주세요.');
      for (let i = 1; i <= 10; i += 1) { await delay(120); onProgress?.({ loaded: i, total: 10 }); }
      const v = { id: id('v'), name, engine: 'clone-local', ...meta, createdAt: Date.now(), refAudio: ref?.blob || null, data: { mock: true }, spec: {} };
      kinds.voices.push(v); persist('voices');
      return v;
    },
    async createEleven({ name, ref, meta = {} } = {}) {
      if (!navigator.onLine) throw new Error('인터넷이 필요해요.');
      if (!settings.elevenApiKey) throw new Error('ElevenLabs 키를 먼저 넣어 주세요.');
      await delay(1200);
      const v = { id: id('v'), name, engine: 'eleven', ...meta, createdAt: Date.now(), refAudio: ref?.blob || null, data: { voiceId: id('el') }, spec: {} };
      kinds.voices.push(v); persist('voices');
      return v;
    },
  },

  voices: {
    async list() { return kinds.voices.slice(); },
    async get(vid) { return kinds.voices.find((v) => v.id === vid) || null; },
    async save(v) { kinds.voices = kinds.voices.filter((x) => x.id !== v.id); kinds.voices.push(v); persist('voices'); return v; },
    async remove(vid, { remote = false } = {}) { kinds.voices = kinds.voices.filter((v) => v.id !== vid); persist('voices'); console.info('[mock] voice removed', vid, { remote }); return { ok: true, remote }; },
  },

  store: {
    async list(kind) { return JSON.parse(JSON.stringify(kinds[kind] || [])); },
    async get(kind, oid) { return (kinds[kind] || []).find((x) => x.id === oid) || null; },
    async put(kind, obj) { kinds[kind] = (kinds[kind] || []).filter((x) => x.id !== obj.id); kinds[kind].push(JSON.parse(JSON.stringify(obj))); persist(kind); return obj; },
    async remove(kind, oid) { kinds[kind] = (kinds[kind] || []).filter((x) => x.id !== oid); persist(kind); return true; },
  },

  settings: {
    async get() { return { ...settings }; },
    async set(patch = {}) {
      settings = { ...settings, ...patch };
      save('settings', settings);
      setSub('eleven', { state: settings.elevenApiKey ? 'ready' : 'no-key' });
      return { ...settings };
    },
  },

  ai: {
    async status() {
      const [first] = routeAi();
      return {
        online: navigator.onLine, aiProvider: settings.aiProvider || 'auto',
        claude: Boolean(settings.anthropicApiKey), gpt: Boolean(settings.openaiApiKey), gemini: Boolean(settings.geminiApiKey), eleven: Boolean(settings.elevenApiKey),
        local: { state: llm.state, supported: llm.state !== 'unsupported', reason: llm.reason, label: llm.label, sizeBytes: llm.sizeBytes, progress: llm.progress },
        active: { provider: first, label: LABEL[first] },
      };
    },
    async testKey(which) {
      await delay(500);
      const k = { eleven: 'elevenApiKey', claude: 'anthropicApiKey', gpt: 'openaiApiKey', gemini: 'geminiApiKey' }[which];
      const key = settings[k];
      if (!key) throw new Error('키가 없어요.');
      if (String(key).length < 6) throw new Error('키가 올바르지 않아요. (가짜: 6자 이상)');
      return { ok: true, provider: which, model: `mock-${which}` };
    },
    async writeScript({ topic, mood, cast = [], count = 8 } = {}, { signal } = {}) {
      const [p, notice] = routeAi();
      await delay(p === 'rules' ? 200 : 900, signal);
      const people = cast.length ? cast.map((c) => ({ name: c.name })) : [
        { name: '하늘', gender: 'female', age: 24, persona: '밝고 수다스러운 대학생' },
        { name: '도현', gender: 'male', age: 27, persona: '조용하지만 재치 있는 직장인' },
      ];
      const lines = Array.from({ length: count }, (_, i) => ({
        castName: people[i % people.length].name,
        text: `(${mood || '보통'}) ${topic || '이야기'}에 대한 ${i + 1}번째 대사예요. <b>태그</b>는 글자로 보여야 해요.`,
      }));
      return { cast: cast.length ? [] : people, lines, servedBy: servedBy(p), draft: p === 'rules' || undefined, notice };
    },
    async writeLyrics({ topic, title } = {}, { signal } = {}) {
      const [p, notice] = routeAi();
      await delay(p === 'rules' ? 200 : 700, signal);
      const t = topic || title || '오늘';
      return { title: `${t}의 노래`, sections: [], text: `[1절]\n${t} 아침 햇살이 내려와\n작은 창문을 두드려\n\n[후렴]\n노래해 ${t}\n함께라서 좋아`, servedBy: servedBy(p), draft: p === 'rules' || undefined, notice };
    },
    async designVoice({ description = '', count = 3 } = {}, { signal } = {}) {
      const [p, notice] = routeAi();
      await delay(p === 'rules' ? 200 : 800, signal);
      const female = !/남자|남성|아저씨|할아버지/.test(description);
      const styles = female ? ['F1', 'F3', 'F5'] : ['M1', 'M3', 'M4'];
      const voices = Array.from({ length: count }, (_, i) => ({
        id: `dv_${Date.now().toString(36)}_${i}`,
        name: ['차분한 진행자 하린', '다정한 목소리 서윤', '또렷한 해설 지안'][i % 3],
        emoji: ['🎙️', '☕', '📖'][i % 3], color: ['#E5DBFF', '#FFE8CC', '#D0EBFF'][i % 3],
        persona: `${description.slice(0, 24)} · 후보 ${i + 1}`, description: `${description.slice(0, 40)}`,
        gender: female ? 'female' : 'male', age: '30s',
        voice: { engine: 'supertonic', style: styles[i % 3], mix: { [styles[i % 3]]: 0.7, [styles[(i + 1) % 3]]: 0.3 } },
        spec: { speed: 1 + (i - 1) * 0.04, pitch: i - 1, volume: 1, quality: 'normal', effects: { warmth: i, brightness: 0, polish: true } },
      }));
      return { voices, servedBy: servedBy(p), notice };
    },
    async saveDesignedVoice(args = {}) {
      await delay(300);
      if (args.design) {
        const d = args.design;
        const v = { id: id('v'), name: args.name || d.name, engine: 'supertonic', gender: d.gender, age: d.age, emoji: d.emoji, color: d.color, description: d.description || d.persona || '', createdAt: Date.now(),
          voice: { ...d.voice }, data: { style: d.voice.style, ...(d.voice.mix ? { mix: { ...d.voice.mix } } : {}), source: 'design', persona: d.persona || '', designedBy: args.servedBy || null }, spec: JSON.parse(JSON.stringify(d.spec)) };
        kinds.voices.push(v); persist('voices');
        return v;
      }
      const { previewId, name, description, meta = {} } = args;
      const v = { id: id('v'), name, engine: 'eleven', description, ...meta, createdAt: Date.now(), data: { voiceId: previewId }, spec: {} };
      kinds.voices.push(v); persist('voices');
      return v;
    },
    async designVoiceOnline({ description } = {}) {
      if (!settings.elevenApiKey) throw new Error('ElevenLabs 키를 먼저 넣어 주세요.');
      if (!navigator.onLine) throw new Error('인터넷이 필요해요.');
      await delay(900);
      return [0, 1, 2].map((i) => {
        const r = result(tone(`${description}${i}`.repeat(2), { engine: 'eleven', id: `d${i}` }, { pitch: i * 2 - 2 }));
        return { id: `prev_${i}_${Date.now()}`, audioUrl: r.url, durationMs: r.durationMs };
      });
    },
    async onlineVoices() {
      if (!settings.elevenApiKey) throw new Error('ElevenLabs 키를 먼저 넣어 주세요.');
      await delay(400);
      return ['Rachel', 'Adam', 'Bella', 'Antoni', 'Elli'].map((n, i) => ({ voiceId: `stock_${i}`, name: n, labels: { gender: i % 2 ? 'male' : 'female', accent: 'american' }, previewUrl: null }));
    },
    // 기기 안 AI
    async localStatus() { return { ...llm }; },
    async localCapabilities() {
      return llm.state === 'unsupported'
        ? { supported: false, reason: llm.reason, model: llm.model, sizeBytes: LLM_SIZE, vramMB: 3387 }
        : { supported: true, model: llm.model, sizeBytes: LLM_SIZE, vramMB: 3387 };
    },
    async localDownload(onProgress, { signal } = {}) {
      if (llm.state === 'unsupported') throw new Error(llm.reason);
      llmSet({ state: 'downloading', progress: 0 });
      try {
        for (let i = 1; i <= 20; i += 1) {
          await delay(params.get('fast') === '1' ? 40 : 200, signal);
          const loaded = Math.round((LLM_SIZE * i) / 20);
          llmSet({ progress: i / 20 });
          onProgress?.({ progress: i / 20, text: `가짜 받는 중 ${i}/20`, loaded, total: LLM_SIZE });
        }
      } catch (e) { llmSet({ state: 'none', progress: 0 }); throw e; }
      llmSet({ state: 'ready', progress: 1, loaded: true });
      save('llm_ready', true);
      return { ...llm };
    },
    async localRemove() { llmSet({ state: 'none', progress: 0, loaded: false }); save('llm_ready', false); return true; },
    async localUnload() { llmSet({ loaded: false }); },
    onLocalStatus(cb) { llmListeners.add(cb); return () => llmListeners.delete(cb); },
    cloneInfo() { return { eleven: { needsPaidPlan: true, minPlan: 'starter', notice: 'ElevenLabs 목소리 복제는 유료 Starter 요금제부터 돼요. 무료 요금제에서는 복제할 수 없어요.' } }; },
  },
};

// ---------------------------------------------------------------- 닮은 목소리 (가짜)
engine.clone.findLookalikes = async ({ ref } = {}, { onProgress, signal } = {}) => {
  if (!ref) throw new Error('목소리가 없어요.');
  for (let i = 1; i <= 5; i += 1) { await delay(params.get('fast') === '1' ? 30 : 160, signal); onProgress?.({ step: i < 2 ? 'analyze' : 'refine', progress: i / 5 }); }
  const mk = (style, mix, sim, speed, pitch) => ({ voice: { engine: 'supertonic', style, mix }, spec: { speed, pitch, volume: 1, quality: 'normal', effects: { polish: true } }, similarity: sim, distance: (100 - sim) / 30, gender: 'female' });
  return { features: { f0: 205, range: 9, rate: 4.6, centroid: 900, hnr: 13 }, candidates: [mk('F3', { F3: 0.7, F1: 0.3 }, 74, 1.02, 1), mk('F1', { F1: 0.6, F4: 0.4 }, 66, 0.98, 0), mk('F5', { F5: 1 }, 58, 1, -1)], refined: !!navigator.gpu, ms: 420 };
};
engine.clone.createLookalike = async ({ name, ref, meta = {} } = {}) => {
  if (meta.consent !== true) throw new Error('본인 목소리이거나 당사자의 동의를 받았다는 확인(동의 체크)이 필요해요.');
  const nm = String(name || '').trim();
  if (!nm) throw new Error('목소리 이름을 입력해 주세요.');
  const cand = meta.candidate || meta.found?.candidates?.[0];
  await delay(300);
  const v = { id: id('v'), name: /닮은/.test(nm) ? nm : `${nm} 닮은 목소리`, engine: 'supertonic', gender: cand.gender, age: meta.age || '30s', emoji: meta.emoji || '🪞', color: meta.color || '#E5DBFF',
    description: '녹음한 목소리와 높이·빠르기·음색이 닮은 오프라인 목소리예요. 똑같이 복제한 목소리는 아니에요.', createdAt: Date.now(), refAudio: ref?.blob || null,
    voice: { ...cand.voice }, data: { style: cand.voice.style, ...(cand.voice.mix ? { mix: { ...cand.voice.mix } } : {}), source: 'lookalike', similarity: cand.similarity, note: '닮은 목소리(정확한 복제 아님)' },
    spec: JSON.parse(JSON.stringify(cand.spec)), consent: { given: true, at: Date.now(), source: meta.source || 'unknown' } };
  kinds.voices.push(v); persist('voices');
  return v;
};

export default engine;
