// 목소리 스튜디오 — 앱 시작, 화면 이동(해시), 전역 상태(오프라인·다운로드·단축키)
// 기본은 실제 엔진('./engine/index.js'). 개발용 가짜 엔진은 주소에 ?mock=1 을 붙일 때만 불러온다.
import { toast, toastError, closeTopSheet, isSheetOpen, isTypingTarget, $ } from './ui/util.js';
import { createCtx } from './ui/ctx.js';
import { loadData } from './ui/data.js';
import { createPlayer } from './ui/player.js';
import { installPlayButtonSync } from './ui/voice-common.js';
import { createHome } from './ui/home.js';
import { createVoicesTab, flushVoiceDeletes } from './ui/voices.js';
import { createVoiceDetail } from './ui/voice-detail.js';
import { createAddVoice } from './ui/add-voice.js';
import { createRead } from './ui/read.js';
import { createChat } from './ui/chat.js';
import { createWorks } from './ui/works.js';
import { createSettings } from './ui/settings.js';
import { createMusic } from './ui/music.js';
import { requireUnlock } from './gate.js';

const params = new URLSearchParams(location.search);
const USE_MOCK = params.has('mock');

async function loadEngine() {
  try {
    const mod = USE_MOCK ? await import('../dev/mock-engine.js') : await import('./engine/index.js');
    const engine = mod.engine || mod.default;
    if (!engine) throw new Error('엔진 모듈에 engine 이 없어요.');
    return { engine, error: null };
  } catch (err) {
    console.warn('엔진을 불러오지 못했어요', err);
    return { engine: {}, error: err?.message || String(err) };
  }
}

// 해시 → 화면
const ROUTES = {
  home: { screen: 'home', tab: 'home' },
  voices: { screen: 'voices', tab: 'voices' },
  voice: { screen: 'voice', tab: 'voices', pushed: true },
  'add-voice': { screen: 'add-voice', tab: 'voices', pushed: true },
  read: { screen: 'read', tab: 'home', pushed: true },
  music: { screen: 'music', tab: 'home', pushed: true },
  chat: { screen: 'chat', tab: 'chat' },
  'chat-room': { screen: 'chat-room', tab: 'chat', pushed: true },
  works: { screen: 'works', tab: 'works' },
  settings: { screen: 'settings', tab: 'settings' },
};

function parseHash(hash = location.hash) {
  const raw = String(hash || '').replace(/^#\/?/, '');
  const [name, ...rest] = raw.split('/');
  const param = rest.join('/') || null;
  if (name === 'chat' && param) return { name: 'chat-room', param };
  if (ROUTES[name]) return { name, param };
  return { name: 'home', param: null };
}

async function boot() {
  await requireUnlock(); // 비밀번호(가벼운 잠금)를 풀어야 시작한다
  const { engine, error } = await loadEngine();
  const ctx = createCtx(engine, { mock: USE_MOCK, engineError: error });
  window.__vs = ctx; // 디버깅용

  try {
    await ctx.call('init');
  } catch (err) {
    if (!err?.notReady) {
      console.warn('engine.init', err);
      ctx.engineError = ctx.engineError || err?.message || String(err);
    }
  }
  await Promise.all([loadData(), ctx.loadSettings()]);
  await ctx.refreshAi();

  ctx.player = createPlayer(ctx);
  installPlayButtonSync(ctx);
  ctx.on('toast', (msg) => toast(msg));

  // 모델 다운로드(홈·설정·등록 화면이 같은 상태를 본다)
  ctx.downloads = {};
  ctx.downloadModel = async (id) => {
    if (ctx.downloads[id]?.active) return;
    if (!ctx.has('models.download')) { ctx.notReadyToast('모델 받기'); return; }
    ctx.downloads[id] = { active: true, loaded: 0, total: 0 };
    ctx.emit('download', { id });
    let last = 0;
    try {
      await ctx.call('models.download', id, (p) => {
        const d = ctx.downloads[id];
        if (!d) return;
        d.loaded = Number(p?.loaded) || 0;
        d.total = Number(p?.total) || d.total;
        const now = Date.now();
        if (now - last > 150) { last = now; ctx.emit('download', { id }); }
      });
      toast(id === 'supertonic' ? '오프라인 음성 준비 완료! 이제 인터넷 없이 쓸 수 있어요.' : '오프라인 복제 모델을 받았어요.', 'success');
    } catch (err) {
      toastError(err, '모델을 받지 못했어요: ');
    } finally {
      if (ctx.downloads[id]) ctx.downloads[id].active = false;
      ctx.emit('download', { id });
      ctx.emit('status', ctx.status());
    }
  };

  // 화면 만들기
  const sec = (id) => document.getElementById(`scr-${id}`);
  const screens = {};
  screens.home = createHome(ctx, sec('home'));
  screens.voices = createVoicesTab(ctx, sec('voices'));
  screens.voice = createVoiceDetail(ctx, sec('voice'));
  screens['add-voice'] = createAddVoice(ctx, sec('add-voice'));
  screens.read = createRead(ctx, sec('read'));
  screens.music = createMusic(ctx, sec('music'));
  const chat = createChat(ctx, sec('chat'), sec('chat-room'));
  ctx.chat = chat;
  screens.chat = { show: () => chat.showList() };
  screens['chat-room'] = { show: (param) => chat.showRoom(decodeURIComponent(param || '')), hide: () => chat.hideRoom() };
  screens.works = createWorks(ctx, sec('works'));
  screens.settings = createSettings(ctx, sec('settings'));

  for (const s of Object.values(screens)) {
    try { s.init?.(); } catch (err) { console.error(err); }
  }
  try { await chat.init(); } catch (err) { console.error(err); }

  // ------------------------------------------------------------ 라우터
  history.scrollRestoration = 'manual';
  const scrollPos = new Map();
  const stack = [];
  let currentHash = null;
  let currentName = null;

  let replacing = false;
  ctx.back = (fallback = '#home') => {
    if (stack.length > 1) history.back();
    else location.hash = fallback;
  };
  /** 기록을 쌓지 않고 이동(등록 마법사 → 저장한 목소리 상세: 뒤로가기가 마법사로 돌아가지 않게) */
  ctx.replace = (hash) => {
    if (location.hash === hash) return;
    replacing = true;
    location.replace(hash);
  };

  // 고정 영역(하단 바·미니 플레이어·오프라인 배너·상단 고정 헤더)의 실제 높이 → CSS 변수
  const rootStyle = document.documentElement.style;
  const playerEl = document.getElementById('mini-player');
  const bannerEl = document.getElementById('offline-banner');
  const nearBottom = () => document.documentElement.scrollHeight > window.innerHeight + 40
    && window.innerHeight + window.scrollY >= document.documentElement.scrollHeight - 60;
  const footObserver = typeof ResizeObserver === 'function' ? new ResizeObserver(() => measureFoot()) : null;
  function measureFoot() {
    const wasNearBottom = nearBottom();
    const active = document.querySelector('.screen.is-active');
    const foot = active?.querySelector('.screen-foot');
    const sticky = active?.querySelector('.sticky-top');
    const footH = foot && !foot.hidden ? foot.offsetHeight : 0;
    const prevPlayer = parseFloat(rootStyle.getPropertyValue('--player-h')) || 0;
    const playerH = playerEl && !playerEl.hidden ? playerEl.offsetHeight + 8 : 0;
    rootStyle.setProperty('--foot-h', `${footH}px`);
    rootStyle.setProperty('--player-h', `${playerH}px`);
    rootStyle.setProperty('--banner-h', `${bannerEl && !bannerEl.hidden ? bannerEl.offsetHeight : 0}px`);
    rootStyle.setProperty('--sticky-h', `${sticky ? sticky.offsetHeight : 0}px`);
    document.documentElement.classList.toggle('has-foot', footH > 0);
    // 미니 플레이어가 새로 생기면 맨 아래 내용이 가려지지 않게 바닥에 맞춘다
    if (playerH > prevPlayer && wasNearBottom) requestAnimationFrame(() => window.scrollTo(0, document.documentElement.scrollHeight));
  }
  ctx.on('layout', () => requestAnimationFrame(measureFoot));
  if (footObserver) { footObserver.observe(playerEl); footObserver.observe(bannerEl); }

  async function route() {
    const hash = location.hash || '#home';
    const { name, param } = parseHash(hash);
    const cfg = ROUTES[name];
    if (currentHash) scrollPos.set(currentHash, window.scrollY);
    const isBack = !replacing && stack.length > 1 && stack[stack.length - 2] === hash;
    if (replacing) { stack.pop(); replacing = false; }
    if (isBack) stack.pop();
    else if (stack[stack.length - 1] !== hash) stack.push(hash);
    if (stack.length > 50) stack.splice(0, stack.length - 50);

    if (currentName && currentName !== name) screens[currentName]?.hide?.();
    if (currentHash && currentHash !== hash) {
      // 녹음·등록 화면에서는 재생기를 치우고, 다른 화면에서는 끝난 재생기를 접거나 숨긴다
      if (name === 'add-voice') ctx.player.stop(true);
      else ctx.player.idle();
    }
    currentHash = hash;
    currentName = name;
    ctx.route = name;

    document.querySelectorAll('.screen').forEach((s) => {
      const on = s.id === `scr-${cfg.screen}`;
      s.classList.toggle('is-active', on);
      s.hidden = !on;
    });
    document.documentElement.classList.toggle('is-pushed', Boolean(cfg.pushed));
    document.querySelectorAll('.tab').forEach((t) => {
      const on = t.dataset.tab === cfg.tab;
      t.classList.toggle('is-active', on);
      if (on) t.setAttribute('aria-current', 'page'); else t.removeAttribute('aria-current');
    });
    const foot = document.querySelector('.screen.is-active .screen-foot');
    const sticky = document.querySelector('.screen.is-active .sticky-top');
    footObserver?.disconnect();
    if (foot) footObserver?.observe(foot);
    if (sticky) footObserver?.observe(sticky);
    footObserver?.observe(playerEl);
    footObserver?.observe(bannerEl);
    measureFoot();

    let handledScroll = false;
    try {
      await screens[name]?.show?.(param);
      if (name === 'chat-room' && !isBack) {
        handledScroll = true;
        requestAnimationFrame(() => window.scrollTo(0, document.documentElement.scrollHeight));
      }
    } catch (err) { toastError(err); }
    measureFoot();
    if (!handledScroll) {
      const y = isBack ? (scrollPos.get(hash) || 0) : 0;
      requestAnimationFrame(() => window.scrollTo(0, y));
    }
    const title = { home: '목소리 스튜디오', voices: '목소리', voice: '목소리 상세', 'add-voice': '내 목소리 등록', read: '텍스트 읽기', music: '노래 만들기', chat: '대화방', 'chat-room': '대화방', works: '내 작품', settings: '설정' }[name];
    document.title = name === 'home' ? '목소리 스튜디오' : `${title} · 목소리 스튜디오`;
  }
  window.addEventListener('hashchange', route);

  // ------------------------------------------------------------ 오프라인 표시
  const banner = $('#offline-banner');
  const syncOnline = () => {
    ctx.online = navigator.onLine;
    banner.hidden = navigator.onLine;
    document.documentElement.classList.toggle('is-offline', !navigator.onLine);
    measureFoot();
    ctx.refreshAi().then(() => ctx.emit('online', navigator.onLine));
  };
  window.addEventListener('online', () => { syncOnline(); toast('인터넷에 다시 연결됐어요.'); });
  window.addEventListener('offline', () => { syncOnline(); toast('오프라인 모드예요. 받은 기본 음성은 그대로 쓸 수 있어요.'); });
  banner.hidden = navigator.onLine;
  document.documentElement.classList.toggle('is-offline', !navigator.onLine);
  measureFoot();

  // ------------------------------------------------------------ 설치 안내
  window.addEventListener('beforeinstallprompt', (e) => {
    e.preventDefault();
    ctx.installPrompt = e;
    ctx.emit('install');
  });
  window.addEventListener('appinstalled', () => { ctx.installPrompt = null; ctx.emit('install'); });

  // ------------------------------------------------------------ 단축키
  document.addEventListener('keydown', (e) => {
    if (e.key === 'Escape' && isSheetOpen()) { e.preventDefault(); closeTopSheet(); return; }
    if (e.key === 'Enter' && (e.ctrlKey || e.metaKey) && !e.isComposing) {
      if (isSheetOpen()) return;
      if (ctx.route === 'read') { e.preventDefault(); screens.read.read(); }
      else if (ctx.route === 'chat-room') { e.preventDefault(); chat.playAll(); }
      return;
    }
    if ((e.key === ' ' || e.code === 'Space') && !e.ctrlKey && !e.metaKey && !e.altKey) {
      const t = e.target;
      if (isTypingTarget(t) || isSheetOpen()) return;
      if (t && (t.closest?.('button, a, [role="button"], input, select, summary'))) return;
      if (ctx.player.current) { e.preventDefault(); ctx.player.toggle(); }
    }
  });
  document.addEventListener('vs:close-sheets', () => { while (closeTopSheet()) { /* 모두 닫기 */ } });

  // 상태 바뀌면 다시 그리기 + 지연 삭제 마무리
  window.addEventListener('pagehide', () => flushVoiceDeletes(ctx));

  document.documentElement.classList.remove('is-booting');
  await route();
  if (ctx.engineError && !USE_MOCK) {
    toast(`음성 엔진을 불러오지 못했어요. 일부 기능이 동작하지 않아요. (${ctx.engineError})`, 'error', { duration: 8000 });
  }
}

boot().catch((err) => {
  console.error(err);
  const box = document.getElementById('boot-error');
  if (box) { box.hidden = false; box.textContent = `앱을 시작하지 못했어요: ${err?.message || err}`; }
});
