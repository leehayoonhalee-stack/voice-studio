// 화면 공용 조각: 상단 헤더(뒤로), 초상 이미지, 큰 타일, 하단 고정 바
import { h, sanitizeColor, GENDER_LABEL, AGE_LABEL } from './util.js';

const PORTRAIT_AGES = ['child', 'teen', '20s', '30s', '40s', '50s', '60s'];

export function portraitUrl(gender, age, person = null) {
  if (['male', 'female'].includes(gender) && PORTRAIT_AGES.includes(age)) return `icons/portraits/${gender}-${age}.jpg`;
  const hay = [person?.name, person?.description, ...(Array.isArray(person?.tags) ? person.tags : [])].join(' ');
  if (/로봇|AI|인공지능|외계|우주선|안드로이드|robot/i.test(hay)) return 'icons/portraits/robot.jpg';
  if (/요정|fairy|정령/i.test(hay)) return 'icons/portraits/fairy.jpg';
  return null;
}

/**
 * 초상: 이미지가 없거나 못 불러오면 색 타일 + 큰 이모지.
 * person: { gender, age, emoji, color, name }
 */
export function portrait(person, cls = '') {
  const color = sanitizeColor(person?.color);
  const el = h('div', { class: `portrait ${cls}`, 'aria-hidden': 'true' },
    h('span', { class: 'portrait-emoji' }, person?.emoji || '🙂'));
  el.style.setProperty('--tint', color);
  const url = portraitUrl(person?.gender, person?.age, person);
  if (url) {
    const img = h('img', { src: url, alt: '', loading: 'lazy', decoding: 'async', draggable: 'false' });
    img.addEventListener('error', () => { img.remove(); el.classList.remove('has-img'); });
    img.addEventListener('load', () => el.classList.add('has-img'));
    el.append(img);
  }
  return el;
}

export function personBadge(person) {
  const parts = [GENDER_LABEL[person?.gender], AGE_LABEL[person?.age]].filter(Boolean);
  if (!parts.length) return null;
  // 같은 초상이 반복돼도 구분되게: 이모지 + 인물 색
  const badge = h('span', { class: 'mini-badge' }, person?.emoji ? h('span', { class: 'mini-emoji', 'aria-hidden': 'true' }, person.emoji) : null, h('span', { class: 'mini-badge-text' }, parts.join(' · ')));
  if (person?.color) badge.style.setProperty('--chip', sanitizeColor(person.color));
  return badge;
}

/** 초상 카드(목소리 탭·홈 둘러보기·내 목소리) */
export function voiceCard({ href, person, name, label, sub = '' }) {
  const card = h('a', { class: 'voice-card', href, 'aria-label': label || name },
    portrait(person, 'card-portrait'),
    personBadge(person),
    h('span', { class: 'voice-card-text' },
      h('span', { class: 'voice-card-name' }, name),
      sub ? h('span', { class: 'voice-card-sub' }, sub) : null));
  card.style.setProperty('--stripe', sanitizeColor(person?.color));
  return card;
}

/** 템플릿의 성격·말투·빠르기(있을 때만) */
export function personaText(t) {
  return t?.personality || t?.nuance || '';
}

/** 화면 상단 헤더. back 이 있으면 ← 버튼, right 는 오른쪽 노드 */
export function screenHead(ctx, { title, back = null, right = null, large = false, sub = null }) {
  const titleEl = h('h1', { class: 'screen-title' }, title || '');
  const el = h('header', { class: `screen-head ${large ? 'is-large' : ''} ${back ? 'has-back' : ''}` },
    back ? h('button', { type: 'button', class: 'icon-btn back-btn', 'aria-label': '뒤로', onclick: () => ctx.back(back) }, '←') : null,
    h('div', { class: 'screen-titles' }, titleEl, sub ? h('p', { class: 'screen-sub' }, sub) : null),
    right ? h('div', { class: 'screen-head-right' }, right) : null);
  return { el, setTitle(t) { titleEl.textContent = t; } };
}

/** 하단 고정 바(주 버튼·입력창) */
export function screenFoot(...children) {
  return h('div', { class: 'screen-foot' }, h('div', { class: 'screen-foot-inner' }, children));
}

/** 홈·등록 화면의 큰 색 타일 */
export function bigTile({ icon, title, sub, color = 'violet', href, onclick, disabled = false, note = '', cls = '', flag = '' }) {
  const tag = href && !disabled ? 'a' : 'button';
  const attrs = { class: `big-tile tile-${color} ${disabled ? 'is-disabled' : ''} ${cls}` };
  if (tag === 'a') attrs.href = href; else { attrs.type = 'button'; attrs.disabled = disabled; }
  if (onclick) attrs.onclick = onclick;
  return h(tag, attrs,
    h('span', { class: 'tile-icon', 'aria-hidden': 'true' }, icon),
    h('span', { class: 'tile-title' }, title),
    sub ? h('span', { class: 'tile-sub' }, sub) : null,
    note ? h('span', { class: 'tile-note' }, note) : null,
    flag ? h('span', { class: 'tile-flag' }, flag) : null,
    h('span', { class: 'tile-deco', 'aria-hidden': 'true' }));
}

/** 둥근 큰 동작 버튼(상세 화면의 ▶ 샘플 / 💬 대화방에 넣기 같은 것) */
export function roundAction({ icon, label, note = '', onclick, filled = false, disabled = false, reason = '', pressed = undefined }) {
  const btn = h('button', { type: 'button', class: `round-action ${filled ? 'is-filled' : ''}`, disabled, onclick, title: disabled && reason ? reason : '', 'aria-pressed': pressed === undefined ? null : String(pressed) },
    h('span', { class: 'round-icon', 'aria-hidden': 'true' }, icon),
    h('span', { class: 'round-label' }, label));
  return h('div', { class: 'round-action-wrap' }, btn, (note || reason) ? h('small', { class: `round-note ${disabled ? 'is-warn' : ''}` }, disabled && reason ? reason : note) : null);
}
