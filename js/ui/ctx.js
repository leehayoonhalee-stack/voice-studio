// 앱 공용 컨텍스트: 엔진 안전 호출, 상태, 이벤트, 저장소 래퍼
import { lsGet, lsSet, toast, h, openSheet, progressBar, formatBytes } from './util.js';

const DEFAULT_STATUS = {
  supertonic: { state: 'none', progress: 0, bytes: 0 },
  cloneLocal: { state: 'none', progress: 0, bytes: 0 },
  eleven: { state: 'no-key', online: typeof navigator !== 'undefined' ? navigator.onLine : true },
  device: { state: 'unavailable', koreanVoices: 0 },
  busy: false,
};

/** 화면·상태·로그에 절대 남기지 않는 설정 키(AI 서비스 키) */
export const SECRET_KEYS = ['elevenApiKey', 'anthropicApiKey', 'openaiApiKey', 'geminiApiKey'];
const stripSecrets = (obj) => { const o = { ...(obj || {}) }; for (const k of SECRET_KEYS) delete o[k]; return o; };

export class NotReadyError extends Error {
  constructor(feature) {
    super(`${feature ? `${feature} 기능은 ` : '이 기능은 '}아직 준비 중이에요. 다음 업데이트를 기다려 주세요.`);
    this.name = 'NotReadyError';
    this.notReady = true;
  }
}

export function createCtx(engine, { mock = false, engineError = null } = {}) {
  const listeners = new Map();
  const ctx = {
    engine,
    mock,
    engineError,
    online: navigator.onLine,
    ai: { online: navigator.onLine, eleven: false, claude: false, gpt: false, gemini: false, local: { state: 'none' }, active: { provider: 'rules', label: '간단 초안' } },
    settings: {},
    installPrompt: null,
    tab: 'chat',

    on(evt, fn) {
      if (!listeners.has(evt)) listeners.set(evt, new Set());
      listeners.get(evt).add(fn);
      return () => listeners.get(evt)?.delete(fn);
    },
    emit(evt, payload) {
      for (const fn of listeners.get(evt) || []) {
        try { fn(payload); } catch (err) { console.error(err); }
      }
    },

    /** 'clone.createLocal' 같은 경로의 엔진 함수를 찾는다. 없으면 null */
    fn(path) {
      let obj = engine;
      const parts = path.split('.');
      for (let i = 0; i < parts.length - 1; i += 1) {
        obj = obj?.[parts[i]];
        if (!obj) return null;
      }
      const f = obj?.[parts[parts.length - 1]];
      return typeof f === 'function' ? f.bind(obj) : null;
    },
    has(path) { return Boolean(ctx.fn(path)); },
    async call(path, ...args) {
      const f = ctx.fn(path);
      if (!f) throw new NotReadyError(FEATURE_NAME[path] || '');
      if (usesBaseModel(path, args[0])) await ctx.ensureBaseModel();
      return f(...args);
    },

    /**
     * 기본 음성 모델을 받기 전이면, 처음 합성할 때 안내 시트를 띄워 먼저 받는다.
     * (받지 않은 채 인터넷으로 큰 모델을 매번 읽지 않게. 한 번 받으면 오프라인)
     */
    ensureBaseModel() {
      const st = ctx.status().supertonic;
      if (st.state === 'ready' || !ctx.has('models.download') || !ctx.downloadModel) return Promise.resolve();
      if (ctx.baseModelGate) return ctx.baseModelGate;
      ctx.baseModelGate = new Promise((resolve, reject) => {
        let done = false;
        const size = formatBytes(st.total || st.totalBytes || st.bytes) || '약 144MB';
        const bar = progressBar(0, '');
        const note = h('p', { class: 'muted small', 'aria-live': 'polite' });
        const cancel = h('button', { type: 'button', class: 'btn btn-ghost' }, '취소');
        const go = h('button', { type: 'button', class: 'btn btn-primary' }, `📥 받고 계속하기 (${size})`);
        const paint = () => {
          const d = ctx.downloads?.supertonic;
          const s = ctx.status().supertonic;
          const busy = Boolean(d?.active) || s.state === 'downloading';
          const ratio = d?.total ? d.loaded / d.total : s.progress || 0;
          bar.el.hidden = !busy;
          bar.set(ratio, busy ? `${Math.round(ratio * 100)}%${d?.total ? ` · ${formatBytes(d.loaded)} / ${formatBytes(d.total)}` : ''}` : '');
          go.disabled = busy;
          go.textContent = busy ? '받는 중…' : s.state === 'error' ? '다시 받기' : `📥 받고 계속하기 (${size})`;
          note.textContent = navigator.onLine ? '' : '지금은 오프라인이에요. 인터넷에 연결되면 받을 수 있어요.';
          if (s.state === 'ready' && !done) finish(true);
        };
        const off1 = ctx.on('download', paint);
        const off2 = ctx.on('status', paint);
        const sheet = openSheet({
          title: '기본 음성을 먼저 받을게요',
          size: 'sheet-sm',
          body: h('div', { class: 'stack' },
            h('p', null, `목소리를 만들려면 기본 음성 모델(${size})이 필요해요. 한 번만 받으면 그다음부터는 인터넷 없이 바로 만들어져요.`),
            h('p', { class: 'muted small' }, '📶 와이파이에서 받는 걸 권장해요. 받는 동안 이 창을 닫지 않아도 돼요.'),
            bar.el, note),
          footer: [cancel, go],
          onClose: () => { if (!done) finish(false); },
        });
        function finish(ok) {
          done = true;
          off1(); off2();
          ctx.baseModelGate = null;
          sheet.close();
          if (ok) resolve();
          else reject(Object.assign(new Error('취소했어요.'), { name: 'AbortError' }));
        }
        cancel.addEventListener('click', () => sheet.close());
        go.addEventListener('click', async () => {
          if (!navigator.onLine) { paint(); return; }
          await ctx.downloadModel('supertonic');
          paint();
        });
        paint();
      });
      return ctx.baseModelGate;
    },

    status() {
      let s = null;
      try { s = ctx.fn('status')?.() || null; } catch { s = null; }
      return {
        ...DEFAULT_STATUS,
        ...(s || {}),
        supertonic: { ...DEFAULT_STATUS.supertonic, ...(s?.supertonic || {}) },
        cloneLocal: { ...DEFAULT_STATUS.cloneLocal, ...(s?.cloneLocal || {}) },
        eleven: { ...DEFAULT_STATUS.eleven, ...(s?.eleven || {}), online: navigator.onLine },
        device: { ...DEFAULT_STATUS.device, ...(s?.device || {}) },
      };
    },

    capabilities() {
      try { return ctx.fn('capabilities')?.() || {}; } catch { return {}; }
    },

    async refreshAi() {
      const s = ctx.status();
      let next = { online: navigator.onLine, eleven: s.eleven.state === 'ready', claude: false, gpt: false, gemini: false, local: { state: 'none' }, active: { provider: 'rules', label: '간단 초안' } };
      try {
        const f = ctx.fn('ai.status');
        if (f) next = { ...next, ...(await f()) };
      } catch { /* 엔진이 아직 준비 안 됨 */ }
      next.online = navigator.onLine && next.online !== false;
      ctx.ai = next;
      ctx.emit('ai', next);
      return next;
    },

    /**
     * ElevenLabs(선택 추가 기능)를 지금 쓸 수 있는지와 못 쓰면 그 이유.
     * (대본·가사·목소리 설명 같은 AI 작업은 기기 안 AI → Claude → GPT → Gemini → 간단 초안 순서로 늘 대신할 길이 있어 막지 않는다)
     */
    aiGate() {
      if (!navigator.onLine) return { ok: false, reason: '인터넷에 연결되면 쓸 수 있어요.' };
      if (!ctx.has('ai.status') && !ctx.has('clone.createEleven')) return { ok: false, reason: 'ElevenLabs 연결은 준비 중이에요.' };
      if (!ctx.ai.eleven) return { ok: false, reason: '설정 → AI 연결 → 선택 추가 기능에서 ElevenLabs 키를 넣어 주세요.' };
      return { ok: true, reason: '' };
    },

    /** 지금 AI 작업을 맡을 쪽 이름 (예: ‘기기 안 AI’, ‘Claude’, ‘간단 초안’) */
    aiActiveLabel() {
      return ctx.ai?.active?.label || '간단 초안';
    },

    async loadSettings() {
      try {
        const f = ctx.fn('settings.get');
        const all = (f ? await f() : lsGet('vs_settings_fallback', {})) || {};
        ctx.settings = stripSecrets(all);
      } catch { ctx.settings = {}; }
      return ctx.settings;
    },
    async saveSettings(patch) {
      const f = ctx.fn('settings.set');
      if (f) await f(patch);
      else lsSet('vs_settings_fallback', { ...lsGet('vs_settings_fallback', {}), ...patch });
      // 키 값은 메모리에도 남기지 않는다
      ctx.settings = { ...ctx.settings, ...stripSecrets(patch) };
      ctx.emit('settings', ctx.settings);
    },

    // 저장소: 엔진 store 가 없을 때만 localStorage 로 대신한다(대화방·기록용)
    store: {
      async list(kind) {
        const f = ctx.fn('store.list');
        if (f) return (await f(kind)) || [];
        return lsGet(`vs_fallback_${kind}`, []);
      },
      async get(kind, id) {
        const f = ctx.fn('store.get');
        if (f) return f(kind, id);
        return lsGet(`vs_fallback_${kind}`, []).find((x) => x.id === id) || null;
      },
      async put(kind, obj) {
        const f = ctx.fn('store.put');
        if (f) return f(kind, obj);
        const list = lsGet(`vs_fallback_${kind}`, []).filter((x) => x.id !== obj.id);
        list.push(obj);
        lsSet(`vs_fallback_${kind}`, list);
        return obj;
      },
      async remove(kind, id) {
        const f = ctx.fn('store.remove');
        if (f) return f(kind, id);
        lsSet(`vs_fallback_${kind}`, lsGet(`vs_fallback_${kind}`, []).filter((x) => x.id !== id));
        return true;
      },
    },

    async listVoices() {
      try {
        const f = ctx.fn('voices.list');
        return f ? ((await f()) || []) : [];
      } catch (err) {
        console.warn('voices.list', err);
        return [];
      }
    },

    notReadyToast(feature) {
      toast(new NotReadyError(feature).message, 'info');
    },
  };

  // 엔진 상태 이벤트 → 앱 이벤트
  try {
    ctx.fn('on')?.('status', (s) => ctx.emit('status', s));
  } catch { /* 이벤트 미지원 */ }

  return ctx;
}

/** 이 호출이 기본 음성(Supertonic) 모델을 쓰는가 */
function usesBaseModel(path, req) {
  const isSt = (v) => !v || v.engine === 'supertonic';
  if (path === 'synthesize') return isSt(req?.voice);
  if (path === 'renderConversation') return (req?.cast || []).some((c) => isSt(c.voice));
  // 닮은 목소리: 후보는 기본 음성(Supertonic) 조합이라, 찾기 전에 기본 음성을 받아 둔다(비교 합성·미리 듣기에 필요)
  if (path === 'clone.findLookalikes' || path === 'clone.createLookalike') return true;
  return false;
}

const FEATURE_NAME = {
  synthesize: '음성 합성',
  renderConversation: '대화 이어 만들기',
  toMp3: 'MP3 저장',
  'recorder.start': '녹음',
  'recorder.fromFile': '파일 올리기',
  'clone.createLocal': '오프라인 복제',
  'clone.createEleven': '온라인 복제',
  'ai.writeScript': 'AI 대본 쓰기',
  'ai.designVoice': '설명으로 목소리 만들기',
  'ai.designVoiceOnline': 'ElevenLabs로 목소리 만들기',
  'ai.writeLyrics': 'AI 가사 쓰기',
  'ai.localDownload': '기기 안 AI 받기',
  'ai.localRemove': '기기 안 AI 삭제',
  'clone.findLookalikes': '닮은 목소리 찾기',
  'clone.createLookalike': '닮은 목소리 저장',
  'ai.saveDesignedVoice': '설명으로 목소리 만들기',
  'ai.onlineVoices': '온라인 목소리',
  'ai.testKey': '연결 테스트',
  'models.download': '모델 받기',
  'models.remove': '모델 삭제',
  'models.persist': '저장공간 유지',
  'voices.save': '목소리 저장',
  'voices.remove': '목소리 삭제',
};
