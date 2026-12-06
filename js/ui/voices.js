// 🎭 목소리: 검색 + 필터 칩 한 줄, 내 목소리(+추가), 템플릿 2열 초상 카드
import { h, mount, openSheet, emptyState, lsGet, lsSet, toast, GENDER_LABEL } from './util.js';
import { data, filterTemplates, ageName, voiceRefOf } from './data.js';
import { screenHead, voiceCard, personaText } from './layout.js';
import { playButton } from './voice-common.js';

const PAGE = 24;
const FAV_KEY = 'vs_favs';
const TEST_LINE = '안녕하세요. 오늘 하루도 반가워요.';

export const favs = {
  list: () => lsGet(FAV_KEY, []),
  has: (id) => lsGet(FAV_KEY, []).includes(id),
  toggle(id) {
    const list = lsGet(FAV_KEY, []);
    const next = list.includes(id) ? list.filter((x) => x !== id) : [...list, id];
    lsSet(FAV_KEY, next);
    return next.includes(id);
  },
};

/** 내 목소리 삭제: 화면에서 바로 숨기고 5초 뒤 실제 삭제(되돌리기 가능) */
export function scheduleVoiceDelete(ctx, voice, { remote = false } = {}) {
  ctx.pendingDeletes = ctx.pendingDeletes || new Map();
  const run = async () => {
    if (!ctx.pendingDeletes.has(voice.id)) return;
    ctx.pendingDeletes.delete(voice.id);
    try {
      await ctx.call('voices.remove', voice.id, { remote });
    } catch (err) {
      toast(`삭제하지 못했어요: ${err?.message || err}`, 'error');
    }
    ctx.emit('voices-changed');
  };
  const timer = setTimeout(run, 5000);
  ctx.pendingDeletes.set(voice.id, { timer, run });
  ctx.emit('voices-changed');
  toast(`‘${voice.name}’ 목소리를 지웠어요.`, 'info', {
    duration: 5000,
    action: {
      label: '되돌리기',
      onClick: () => {
        const p = ctx.pendingDeletes.get(voice.id);
        if (p) clearTimeout(p.timer);
        ctx.pendingDeletes.delete(voice.id);
        ctx.emit('voices-changed');
        toast('되돌렸어요.', 'success');
      },
    },
  });
}

export function flushVoiceDeletes(ctx) {
  for (const [, p] of ctx.pendingDeletes || []) { clearTimeout(p.timer); p.run(); }
}

export async function visibleVoices(ctx) {
  const list = await ctx.listVoices();
  return list.filter((v) => v && v.id && !ctx.pendingDeletes?.has(v.id));
}

export function createVoicesTab(ctx, el) {
  const F = { q: '', gender: 'all', age: 'all', category: 'all', fav: false };
  let limit = PAGE;

  const search = h('input', { type: 'search', class: 'input search-input', placeholder: '목소리 검색 (예: 할머니, 뉴스, 동화)', 'aria-label': '목소리 검색', enterkeyhint: 'search' });
  search.addEventListener('input', () => { F.q = search.value; limit = PAGE; renderGrid(); renderMine(); });
  const chipRow = h('div', { class: 'chip-row', role: 'toolbar', 'aria-label': '필터' });
  const mineGrid = h('div');
  const gridHead = h('div', { class: 'section-head' });
  const grid = h('div', { class: 'card-grid' });
  const more = h('div', { class: 'more-row' });

  mount(el,
    h('div', { class: 'sticky-top' },
      screenHead(ctx, { title: '목소리', large: true }).el,
      h('div', { class: 'filter-bar' }, search, chipRow)),
    h('div', { class: 'screen-body' },
      h('section', null,
        h('div', { class: 'section-head' }, h('h2', { class: 'section-title' }, '내 목소리')),
        mineGrid),
      h('section', null, gridHead, grid, more)));

  function chip(label, active, onclick, extra = '') {
    return h('button', { type: 'button', class: `chip ${active ? 'is-active' : ''} ${extra}`, 'aria-pressed': String(active), onclick }, label);
  }

  function pickSheet(title, options, current, onPick) {
    const sheet = openSheet({
      title, size: 'sheet-sm',
      body: h('div', { class: 'chip-group chip-group-wrap' }, options.map((o) => chip(o.label, o.id === current, () => { sheet.close(); onPick(o.id); }))),
    });
  }

  function renderChips() {
    const ageLabel = F.age === 'all' ? '나이 ▾' : `${ageName(F.age)} ▾`;
    const cat = data.categories.find((c) => c.id === F.category);
    const catLabel = cat ? `${cat.emoji || ''} ${cat.name} ▾`.trim() : '분야 ▾';
    // 다시 그려도 누른 칩에 포커스가 남게 (키보드·화면낭독기)
    const focusIdx = Array.prototype.indexOf.call(chipRow.children, document.activeElement);
    const keepX = chipRow.scrollLeft;
    mount(chipRow,
      chip('전체', F.gender === 'all' && !F.fav && F.age === 'all' && F.category === 'all', () => { Object.assign(F, { gender: 'all', age: 'all', category: 'all', fav: false }); update(); }),
      chip('여성', F.gender === 'female', () => { F.gender = F.gender === 'female' ? 'all' : 'female'; update(); }),
      chip('남성', F.gender === 'male', () => { F.gender = F.gender === 'male' ? 'all' : 'male'; update(); }),
      chip('중성', F.gender === 'neutral', () => { F.gender = F.gender === 'neutral' ? 'all' : 'neutral'; update(); }),
      chip(ageLabel, F.age !== 'all', () => pickSheet('나이대', [{ id: 'all', label: '전체' }, ...data.ages.map((a) => ({ id: a.id, label: a.name }))], F.age, (v) => { F.age = v; update(); }), 'chip-drop'),
      chip(catLabel, F.category !== 'all', () => pickSheet('분야', [{ id: 'all', label: '전체' }, ...data.categories.map((c) => ({ id: c.id, label: `${c.emoji || ''} ${c.name}`.trim() }))], F.category, (v) => { F.category = v; update(); }), 'chip-drop'),
      chip('☆ 즐겨찾기', F.fav, () => { F.fav = !F.fav; update(); }));
    chipRow.scrollLeft = keepX;
    if (focusIdx >= 0) chipRow.children[focusIdx]?.focus({ preventScroll: true });
  }

  function update() { limit = PAGE; renderChips(); renderGrid(); renderMine(); }
  function clearFilters() {
    Object.assign(F, { q: '', gender: 'all', age: 'all', category: 'all', fav: false });
    search.value = '';
    update();
  }

  function templateCard(t) {
    const fav = favs.has(t.id);
    const card = voiceCard({
      href: `#voice/${encodeURIComponent(t.id)}`, person: t, name: t.name, sub: personaText(t),
      label: `${t.name}, ${GENDER_LABEL[t.gender] || ''} ${ageName(t.age)}${fav ? ', 즐겨찾기' : ''}`,
    });
    if (fav) card.append(h('span', { class: 'fav-mark', 'aria-hidden': 'true' }, '★'));
    return h('div', { class: 'voice-card-wrap' },
      card,
      playButton(ctx, { key: `tpl:${t.id}`, cls: 'card-play', title: `${t.name} 샘플 듣기`, getReq: () => ({ text: t.sample || TEST_LINE, voice: t.voice, spec: t.spec, title: t.name, subtitle: '샘플 듣기' }) }));
  }

  function renderGrid() {
    let items = filterTemplates(F);
    if (F.fav) { const f = favs.list(); items = items.filter((t) => f.includes(t.id)); }
    mount(gridHead, h('h2', { class: 'section-title' }, '목소리 템플릿'), h('span', { class: 'muted small' }, `${items.length}개`));
    if (!items.length) {
      const otherFilters = Boolean(F.q.trim()) || F.gender !== 'all' || F.age !== 'all' || F.category !== 'all';
      const clearBtn = h('button', { type: 'button', class: 'btn btn-secondary btn-sm', onclick: clearFilters }, '필터 지우기');
      if (F.fav && !favs.list().length) {
        mount(grid, emptyState('☆', '즐겨찾기한 목소리가 없어요', '목소리 상세 화면에서 ☆ 즐겨찾기를 눌러 보세요.'));
      } else if (F.fav && otherFilters) {
        mount(grid, emptyState('☆', '조건에 맞는 즐겨찾기가 없어요', `즐겨찾기 ${favs.list().length}개 중 지금 고른 조건(검색·성별·나이·분야)에 맞는 목소리가 없어요.`, clearBtn));
      } else {
        mount(grid, emptyState('🔍', '맞는 목소리가 없어요', '검색어나 필터를 바꿔 보세요.', clearBtn));
      }
      mount(more);
      return;
    }
    mount(grid, items.slice(0, limit).map(templateCard));
    mount(more, items.length > limit
      ? h('button', { type: 'button', class: 'btn btn-outline btn-block', onclick: () => { limit += PAGE; renderGrid(); } }, `더 보기 (${items.length - limit}개 남음)`)
      : null);
  }

  async function renderMine() {
    const all = await visibleVoices(ctx);
    const q = F.q.trim().toLowerCase();
    // 검색어가 있으면 내 목소리도 이름·설명으로 거른다
    const voices = q ? all.filter((v) => q.split(/\s+/).every((w) => [v.name, v.description].join(' ').toLowerCase().includes(w))) : all;
    const addBanner = h('a', { class: 'add-banner', href: '#add-voice' },
      h('span', { class: 'add-plus', 'aria-hidden': 'true' }, '＋'),
      h('span', null, h('strong', null, '내 목소리 추가'), h('small', null, '녹음 · 파일 · AI 설명 · 직접 조합')));
    const none = q && all.length && !voices.length ? h('p', { class: 'muted small' }, `‘${F.q.trim()}’에 맞는 내 목소리가 없어요.`) : null;
    mount(mineGrid, addBanner, none, voices.length ? h('div', { class: 'carousel', role: 'list', 'aria-label': '내 목소리' }, voices.map((v) => h('div', { class: 'carousel-item', role: 'listitem' },
      voiceCard({ href: `#voice/${encodeURIComponent(`my:${v.id}`)}`, person: v, name: v.name || '내 목소리' }),
      playButton(ctx, { key: `mine:${v.id}`, cls: 'card-play', title: `${v.name} 들어 보기`, getReq: () => ({ text: TEST_LINE, voice: voiceRefOf(v), spec: v.spec, title: v.name, subtitle: '내 목소리' }) })))) : null);
  }

  ctx.on('voices-changed', renderMine);
  // 상세 화면에서 즐겨찾기를 바꾸면 목록의 별·즐겨찾기 결과를 바로 맞춘다
  ctx.on('favs-changed', () => renderGrid());

  return {
    init() { renderChips(); renderGrid(); renderMine(); },
    show() { renderMine(); },
    refreshFavs() { renderGrid(); },
  };
}
