// 템플릿 갤러리: 검색 + 성별/나이/카테고리 칩 + 카드(▶ 샘플, 선택)
import { h, mount, chipGroup, avatar, emptyState, GENDER_LABEL } from './util.js';
import { data, filterTemplates, ageName, categoryById } from './data.js';
import { playButton } from './voice-common.js';

const PAGE = 24;

export function createTemplateBrowser(ctx, { onPick, pickLabel = '선택', selectedId = null, compact = false } = {}) {
  const filters = { q: '', gender: 'all', age: 'all', category: 'all' };
  let limit = PAGE;

  const search = h('input', {
    type: 'search', class: 'input search-input', placeholder: '이름·분위기 검색 (예: 할머니, 뉴스, 동화)',
    'aria-label': '템플릿 검색', enterkeyhint: 'search',
  });
  search.addEventListener('input', () => { filters.q = search.value; limit = PAGE; renderList(); });

  const genderChips = chipGroup({
    label: '성별', small: true, value: 'all',
    options: [{ id: 'all', label: '전체' }, { id: 'female', label: '여성' }, { id: 'male', label: '남성' }, { id: 'neutral', label: '중성' }],
    onChange: (v) => { filters.gender = v; limit = PAGE; renderList(); },
  });
  const ageChips = chipGroup({
    label: '나이대', small: true, value: 'all',
    options: [{ id: 'all', label: '전체' }, ...data.ages.map((a) => ({ id: a.id, label: a.name }))],
    onChange: (v) => { filters.age = v; limit = PAGE; renderList(); },
  });
  const catChips = chipGroup({
    label: '카테고리', small: true, value: 'all',
    options: [{ id: 'all', label: '전체' }, ...data.categories.map((c) => ({ id: c.id, label: `${c.emoji || ''} ${c.name}`.trim() }))],
    onChange: (v) => { filters.category = v; limit = PAGE; renderList(); },
  });

  const count = h('span', { class: 'muted small' });
  const list = h('div', { class: compact ? 'tpl-list' : 'tpl-grid' });
  const more = h('div', { class: 'more-row' });

  const filterBox = h('div', { class: 'filters' },
    h('div', { class: 'filter-row' }, h('span', { class: 'filter-label' }, '성별'), genderChips.el),
    h('div', { class: 'filter-row' }, h('span', { class: 'filter-label' }, '나이'), ageChips.el),
    h('div', { class: 'filter-row' }, h('span', { class: 'filter-label' }, '분야'), catChips.el));

  const el = h('div', { class: 'tpl-browser' },
    h('div', { class: 'search-row' }, search),
    filterBox,
    h('div', { class: 'list-head' }, count),
    list,
    more);

  function card(t) {
    const cat = categoryById(t.category);
    const selected = t.id === selectedId;
    const pick = () => onPick?.(t);
    const node = h('article', { class: `tpl-card ${selected ? 'is-selected' : ''}`, dataset: { id: t.id } },
      h('div', { class: 'tpl-top' },
        avatar(t),
        h('div', { class: 'tpl-heading' },
          h('h3', { class: 'tpl-name' }, t.name),
          h('div', { class: 'badges' },
            h('span', { class: `badge badge-${t.gender}` }, GENDER_LABEL[t.gender] || ''),
            h('span', { class: 'badge' }, ageName(t.age)),
            cat ? h('span', { class: 'badge badge-subtle' }, `${cat.emoji || ''} ${cat.name}`.trim()) : null))),
      compact
        ? ((t.personality || t.nuance) ? h('p', { class: 'tpl-desc tpl-persona' }, [t.personality, t.nuance].filter(Boolean).join(' · ')) : null)
        : h('p', { class: 'tpl-desc' }, [t.description, t.personality ? `성격: ${t.personality}` : '', t.nuance ? `말투: ${t.nuance}` : '', t.pace ? `빠르기: ${t.pace}` : ''].filter(Boolean).join(' · ')),
      h('div', { class: 'tpl-actions' },
        playButton(ctx, {
          key: `tpl:${t.id}`,
          title: `${t.name} 샘플 듣기`,
          label: '▶',
          getReq: () => ({ text: t.sample || '안녕하세요. 반가워요.', voice: t.voice, spec: t.spec, title: t.name, subtitle: '샘플 듣기' }),
        }),
        h('button', { type: 'button', class: `btn btn-sm ${selected ? 'btn-primary' : 'btn-secondary'}`, 'aria-label': `${t.name} ${pickLabel}`, onclick: (e) => { e.stopPropagation(); pick(); } },
          selected ? '✓ 선택됨' : pickLabel)));
    node.addEventListener('click', (e) => {
      if (e.target.closest('button')) return;
      pick();
    });
    return node;
  }

  function renderList() {
    const items = filterTemplates(filters);
    count.textContent = `${items.length}개 목소리`;
    if (!items.length) {
      mount(list, emptyState('🔍', '맞는 목소리가 없어요', '검색어나 필터를 바꿔 보세요.',
        h('button', { type: 'button', class: 'btn btn-secondary btn-sm', onclick: reset }, '필터 초기화')));
      mount(more);
      return;
    }
    mount(list, items.slice(0, limit).map(card));
    mount(more, items.length > limit
      ? h('button', { type: 'button', class: 'btn btn-ghost btn-block', onclick: () => { limit += PAGE * 2; renderList(); } }, `더 보기 (${items.length - limit}개 남음)`)
      : null);
  }

  function reset() {
    Object.assign(filters, { q: '', gender: 'all', age: 'all', category: 'all' });
    search.value = '';
    genderChips.set('all'); ageChips.set('all'); catChips.set('all');
    limit = PAGE;
    renderList();
  }

  renderList();
  return {
    el,
    setSelected(id) { selectedId = id; renderList(); },
    refresh: renderList,
    focusSearch() { search.focus(); },
  };
}
