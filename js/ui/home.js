// 🏠 홈: 큰 제목 + 파형, 오프라인 준비 상태, 2x2 큰 타일, 목소리 둘러보기, 최근 작업
import { h, mount, formatBytes, formatDate, toastError, avatar } from './util.js';
import { data } from './data.js';
import { bigTile, voiceCard, personaText } from './layout.js';
import { playButton } from './voice-common.js';

export function createHome(ctx, el) {
  const statusSlot = h('div', { class: 'home-status' });
  const carousel = h('div', { class: 'carousel', role: 'list', 'aria-label': '목소리 둘러보기' });
  const recent = h('div', { class: 'row-list' });

  mount(el,
    h('div', { class: 'screen-body home' },
      h('div', { class: 'home-hero' },
        h('h1', { class: 'home-title' }, '목소리 스튜디오'),
        waveform()),
      statusSlot,
      h('div', { class: 'tile-grid' },
        bigTile({ icon: '💬', title: '대화방 만들기', sub: '여러 목소리로 대화', color: 'violet', href: '#chat' }),
        bigTile({ icon: '🎧', title: '텍스트 읽기', sub: '텍스트를 오디오로', color: 'orange', href: '#read' }),
        bigTile({ icon: '🎙️', title: '내 목소리 등록', sub: '녹음 · 파일 · AI', color: 'sky', href: '#add-voice' }),
        bigTile({ icon: '🎵', title: '노래 만들기', sub: '가사 → 내 목소리 노래', color: 'pink', href: '#music' })),
      h('section', { class: 'home-section' },
        h('div', { class: 'section-head' }, h('h2', { class: 'section-title' }, '목소리 둘러보기'), h('a', { class: 'link-btn', href: '#voices' }, '전체 보기 ›')),
        carousel),
      h('section', { class: 'home-section' },
        h('div', { class: 'section-head' }, h('h2', { class: 'section-title' }, '최근 작업'), h('a', { class: 'link-btn', href: '#works' }, '내 작품 ›')),
        recent)));

  function renderStatus() {
    const s = ctx.status().supertonic;
    const dl = ctx.downloads?.supertonic;
    const size = formatBytes(s.total || s.totalBytes || dl?.total || s.bytes);
    if (s.state === 'ready') {
      mount(statusSlot, h('a', { class: 'status-bar is-ok', href: '#settings' }, h('span', null, '✅ 인터넷 없이 사용 가능'), h('span', { class: 'status-more' }, '설정 ›')));
      return;
    }
    if (s.state === 'downloading' || dl?.active) {
      const ratio = dl?.total ? dl.loaded / dl.total : (s.progress || 0);
      const pct = Math.round(ratio * 100);
      const bar = h('span', { class: 'status-progress' }, h('span', { class: 'status-progress-fill', style: { width: `${pct}%` } }));
      mount(statusSlot, h('div', { class: 'status-bar is-busy', role: 'status' },
        h('span', null, `⬇️ 오프라인 음성 받는 중 ${pct}%`), bar,
        h('small', null, '받는 동안에도 앱을 쓸 수 있어요.')));
      return;
    }
    const failed = s.state === 'error';
    const btn = h('button', { type: 'button', class: `status-bar ${failed ? 'is-error' : 'is-warn'}` },
      h('span', null, failed ? '⚠️ 다시 받기 — 오프라인 음성' : '📥 오프라인 음성 준비하기'),
      h('small', null, failed ? (s.error || '받다가 멈췄어요. 눌러서 다시 시도') : `${size ? `약 ${size} · ` : ''}와이파이 권장 · 한 번만 받으면 인터넷 없이 사용`));
    btn.addEventListener('click', () => ctx.downloadModel('supertonic').catch(toastError));
    mount(statusSlot, btn);
  }

  function renderCarousel() {
    // 성별 × 나이대마다 하나씩 + 중성 몇 개
    const seen = new Set();
    const picks = [];
    for (const t of data.templates) {
      const k = `${t.gender}-${t.age}`;
      if (seen.has(k)) continue;
      seen.add(k);
      picks.push(t);
    }
    mount(carousel, picks.slice(0, 16).map((t) => h('div', { class: 'carousel-item', role: 'listitem' },
      voiceCard({ href: `#voice/${encodeURIComponent(t.id)}`, person: t, name: t.name, sub: personaText(t) }),
      playButton(ctx, { key: `tpl:${t.id}`, cls: 'card-play', title: `${t.name} 샘플 듣기`, getReq: () => ({ text: t.sample, voice: t.voice, spec: t.spec, title: t.name, subtitle: '샘플 듣기' }) }))));
  }

  async function renderRecent() {
    const items = [];
    try {
      const chats = (await ctx.store.list('chats')) || [];
      for (const c of chats) items.push({ kind: 'chat', at: c.updatedAt || 0, c });
    } catch { /* 무시 */ }
    try {
      const stories = (await ctx.store.list('stories')) || [];
      for (const s of stories) items.push({ kind: 'story', at: Number(new Date(s.createdAt)) || 0, s });
    } catch { /* 무시 */ }
    items.sort((a, b) => b.at - a.at);
    if (!items.length) {
      mount(recent, h('p', { class: 'muted' }, '아직 작업이 없어요. 위의 큰 버튼으로 시작해 보세요.'));
      return;
    }
    mount(recent, items.slice(0, 3).map((it) => {
      if (it.kind === 'chat') {
        const c = it.c;
        return h('a', { class: 'row-item clickable', href: `#chat/${encodeURIComponent(c.id)}` },
          h('div', { class: 'avatar-stack' }, (c.cast || []).slice(0, 3).map((p) => avatar(p, 'avatar-sm'))),
          h('div', { class: 'row-main' }, h('div', { class: 'row-title' }, `💬 ${c.title || '대화방'}`), h('div', { class: 'row-sub' }, `대사 ${(c.lines || []).length}개 · ${formatDate(c.updatedAt)}`)),
          h('span', { class: 'chev', 'aria-hidden': 'true' }, '›'));
      }
      const s = it.s;
      return h('a', { class: 'row-item clickable', href: '#read', onclick: () => ctx.openStory?.(s) },
        avatar({ emoji: s.voiceEmoji || '🎧', color: s.voiceColor || '#FFE8CC' }, 'avatar-sm'),
        h('div', { class: 'row-main' }, h('div', { class: 'row-title' }, `🎧 ${s.title || '읽기'}`), h('div', { class: 'row-sub' }, `${s.voiceName || ''} · ${formatDate(s.createdAt)}`)),
        h('span', { class: 'chev', 'aria-hidden': 'true' }, '›'));
    }));
  }

  ctx.on('status', renderStatus);
  ctx.on('download', renderStatus);

  return {
    init() { renderStatus(); renderCarousel(); renderRecent(); },
    show() { renderStatus(); renderRecent(); },
  };
}

function waveform() {
  // 여러 색이 섞인 파형 (CSS 애니메이션)
  const ns = 'http://www.w3.org/2000/svg';
  const svg = document.createElementNS(ns, 'svg');
  svg.setAttribute('viewBox', '0 0 240 40');
  svg.setAttribute('preserveAspectRatio', 'none');
  svg.setAttribute('class', 'waveform');
  svg.setAttribute('aria-hidden', 'true');
  const defs = document.createElementNS(ns, 'defs');
  const grad = document.createElementNS(ns, 'linearGradient');
  grad.setAttribute('id', 'wf-grad');
  grad.setAttribute('gradientUnits', 'userSpaceOnUse');
  grad.setAttribute('x1', '0'); grad.setAttribute('y1', '0'); grad.setAttribute('x2', '240'); grad.setAttribute('y2', '0');
  [['0', '#7c3aed'], ['0.35', '#ec4899'], ['0.65', '#f59e0b'], ['1', '#0ea5e9']].forEach(([o, c]) => {
    const stop = document.createElementNS(ns, 'stop');
    stop.setAttribute('offset', o);
    stop.setAttribute('stop-color', c);
    grad.append(stop);
  });
  defs.append(grad);
  svg.append(defs);
  const bars = 48;
  for (let i = 0; i < bars; i += 1) {
    const x = 2 + i * 5;
    const amp = 4 + Math.abs(Math.sin(i * 0.9) * Math.cos(i * 0.31)) * 16;
    const line = document.createElementNS(ns, 'rect');
    line.setAttribute('x', String(x));
    line.setAttribute('y', String(20 - amp));
    line.setAttribute('width', '2.4');
    line.setAttribute('height', String(amp * 2));
    line.setAttribute('rx', '1.2');
    line.setAttribute('fill', 'url(#wf-grad)');
    line.setAttribute('style', `animation-delay:${(i % 12) * -0.11}s`);
    svg.append(line);
  }
  return svg;
}
