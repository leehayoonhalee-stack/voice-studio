// 공용 오디오 하나 + 미니 플레이어 (모바일: 하단 탭바 위)
import { h, mount, formatTime } from './util.js';

export function createPlayer(ctx) {
  const audio = document.getElementById('audio');
  const root = document.getElementById('mini-player');
  const playBtn = h('button', { type: 'button', class: 'mp-play', 'aria-label': '재생' }, '▶');
  const title = h('div', { class: 'mp-title' });
  const sub = h('div', { class: 'mp-sub' });
  const seek = h('input', { type: 'range', class: 'mp-seek', min: '0', max: '1000', value: '0', step: '1', 'aria-label': '재생 위치' });
  const time = h('span', { class: 'mp-time' }, '0:00');
  const closeBtn = h('button', { type: 'button', class: 'icon-btn mp-close', 'aria-label': '플레이어 닫기' }, '✕');
  const aiBadge = h('span', { class: 'ai-badge', title: 'AI로 만든 음성이에요' }, 'AI 생성 음성');
  const body = h('div', { class: 'mp-body' }, h('div', { class: 'mp-meta' }, title, aiBadge, sub), h('div', { class: 'mp-line' }, seek, time));
  mount(root, playBtn, body, closeBtn);

  let current = null; // { key, owner, title, subtitle, url }
  let seeking = false;
  let collapseTimer = null;

  const setVisible = (on) => {
    root.hidden = !on;
    if (!on) setCollapsed(false);
    document.documentElement.classList.toggle('has-player', on);
    ctx.emit('layout');
  };
  /** 끝난 뒤에는 작은 알약으로 접는다(본문을 덜 가림) */
  function setCollapsed(on) {
    clearTimeout(collapseTimer);
    if (root.classList.contains('is-collapsed') === on) return;
    root.classList.toggle('is-collapsed', on);
    body.title = on ? '눌러서 펼치기' : '';
    ctx.emit('layout');
  }
  body.addEventListener('click', () => { if (root.classList.contains('is-collapsed')) setCollapsed(false); });

  const sync = () => {
    const playing = !audio.paused && !audio.ended;
    playBtn.textContent = playing ? '❚❚' : '▶';
    playBtn.setAttribute('aria-label', playing ? '일시정지' : '재생');
    const dur = Number.isFinite(audio.duration) ? audio.duration : 0;
    if (!seeking) seek.value = dur ? String(Math.round((audio.currentTime / dur) * 1000)) : '0';
    seek.style.setProperty('--fill', `${dur ? (audio.currentTime / dur) * 100 : 0}%`);
    time.textContent = `${formatTime(audio.currentTime)} / ${formatTime(dur)}`;
  };

  const emitState = () => ctx.emit('player', api.state());

  playBtn.addEventListener('click', () => api.toggle());
  closeBtn.addEventListener('click', () => api.stop(true));
  seek.addEventListener('input', () => {
    seeking = true;
    const dur = audio.duration;
    if (Number.isFinite(dur)) time.textContent = `${formatTime((seek.value / 1000) * dur)} / ${formatTime(dur)}`;
  });
  seek.addEventListener('change', () => {
    const dur = audio.duration;
    if (Number.isFinite(dur)) audio.currentTime = (seek.value / 1000) * dur;
    seeking = false;
  });

  audio.addEventListener('timeupdate', () => {
    sync();
    if (current) ctx.emit('player-time', { owner: current.owner, key: current.key, ms: audio.currentTime * 1000 });
  });
  for (const evt of ['play', 'pause', 'loadedmetadata', 'durationchange']) {
    audio.addEventListener(evt, () => { sync(); emitState(); });
  }
  audio.addEventListener('ended', () => {
    sync();
    clearTimeout(collapseTimer);
    collapseTimer = setTimeout(() => { if (current && (audio.ended || audio.paused)) setCollapsed(true); }, 3000);
    if (current) ctx.emit('player-ended', { owner: current.owner, key: current.key });
    emitState();
  });
  audio.addEventListener('error', () => {
    if (!current || !audio.getAttribute('src')) return;
    ctx.emit('player-error', current);
  });

  const api = {
    audio,
    get current() { return current; },
    state() {
      return { current, playing: Boolean(current) && !audio.paused && !audio.ended, ms: audio.currentTime * 1000 };
    },
    isPlaying(key) {
      return Boolean(current) && !audio.paused && !audio.ended && (key === undefined || current.key === key);
    },
    async play({ url, title: t = '', subtitle = '', owner = 'misc', key = url, startMs = 0 }) {
      if (!url) return;
      const same = current && current.url === url;
      current = { url, title: t, subtitle, owner, key };
      title.textContent = t || '재생 중';
      sub.textContent = subtitle || '';
      setCollapsed(false);
      setVisible(true);
      if (!same) {
        audio.src = url;
        audio.load();
      }
      try {
        if (startMs) await waitMeta(audio);
        if (startMs || same) audio.currentTime = startMs / 1000;
        await audio.play();
      } catch (err) {
        if (err?.name === 'AbortError') return;
        if (err?.name === 'NotAllowedError') {
          ctx.emit('toast', '재생하려면 ▶ 버튼을 한 번 눌러 주세요.');
          return;
        }
        throw err;
      } finally {
        emitState();
      }
    },
    toggle() {
      if (!current) return false;
      if (audio.paused || audio.ended) {
        setCollapsed(false);
        if (audio.ended) audio.currentTime = 0;
        audio.play().catch(() => {});
      } else {
        audio.pause();
      }
      return true;
    },
    pause() { if (!audio.paused) audio.pause(); },
    seekMs(ms) {
      if (!current) return;
      audio.currentTime = Math.max(0, ms / 1000);
      if (audio.paused) audio.play().catch(() => {});
    },
    stop(hide = false) {
      audio.pause();
      const prev = current;
      if (hide) {
        current = null;
        audio.removeAttribute('src');
        audio.load();
        setVisible(false);
        if (prev) ctx.emit('player-ended', { owner: prev.owner, key: prev.key, stopped: true });
      }
      emitState();
    },
    /** 화면을 옮길 때: 끝났으면 숨기고, 멈춰 있으면 접는다 */
    idle() {
      if (!current) return;
      if (audio.ended) api.stop(true);
      else if (audio.paused) setCollapsed(true);
    },
    /** 다른 곳에서 해제하려는 URL 이 지금 재생 중인지 */
    uses(url) { return current?.url === url; },
  };
  setVisible(false);
  return api;
}

function waitMeta(audio) {
  if (audio.readyState >= 1) return Promise.resolve();
  return new Promise((resolve) => {
    const done = () => { audio.removeEventListener('loadedmetadata', done); audio.removeEventListener('error', done); resolve(); };
    audio.addEventListener('loadedmetadata', done);
    audio.addEventListener('error', done);
    setTimeout(done, 3000);
  });
}
