// 공통 도우미: DOM 빌더(자동 이스케이프), 토스트, 시트(모달), 포맷터, VoiceSpec 정규화
// 모든 사용자/템플릿 텍스트는 h() 의 문자열 자식(textContent) 또는 esc() 로만 넣는다.

export const $ = (sel, root = document) => root.querySelector(sel);
export const $$ = (sel, root = document) => Array.from(root.querySelectorAll(sel));

export function esc(value) {
  return String(value ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

/**
 * h('button', { class: 'btn', onclick: fn, dataset: { id } }, '텍스트', childNode)
 * 문자열/숫자 자식은 텍스트 노드로 들어가므로 HTML 로 해석되지 않는다.
 */
export function h(tag, attrs, ...children) {
  const el = document.createElement(tag);
  let pendingValue;
  if (attrs && (typeof attrs !== 'object' || attrs instanceof Node || Array.isArray(attrs))) {
    children.unshift(attrs);
    attrs = null;
  }
  if (attrs) {
    for (const [key, val] of Object.entries(attrs)) {
      if (val === undefined || val === null || val === false) continue;
      if (key === 'class') el.className = val;
      else if (key === 'text') el.textContent = val;
      else if (key === 'value') pendingValue = String(val);
      else if (key === 'dataset') Object.assign(el.dataset, val);
      else if (key === 'style' && typeof val === 'object') Object.assign(el.style, val);
      else if (key.startsWith('on') && typeof val === 'function') el.addEventListener(key.slice(2), val);
      else if (key in el && typeof val !== 'string' && key !== 'list') el[key] = val;
      else if (val === true) el.setAttribute(key, '');
      else el.setAttribute(key, String(val));
    }
  }
  appendChildren(el, children);
  if (pendingValue !== undefined) el.value = pendingValue;
  return el;
}

function appendChildren(el, children) {
  for (const child of children.flat(Infinity)) {
    if (child === null || child === undefined || child === false) continue;
    el.append(child instanceof Node ? child : document.createTextNode(String(child)));
  }
}

export function clear(el) {
  while (el && el.firstChild) el.removeChild(el.firstChild);
  return el;
}

export function mount(el, ...children) {
  clear(el);
  appendChildren(el, children);
  return el;
}

// ---------------------------------------------------------------- 숫자·문자 포맷
export function clamp(val, min, max, fallback) {
  const n = Number(val);
  if (!Number.isFinite(n)) return fallback;
  return Math.min(max, Math.max(min, n));
}

export function makeId(prefix = 'id') {
  return `${prefix}_${Math.random().toString(36).slice(2, 8)}${Date.now().toString(36).slice(-4)}`;
}

export function sanitizeColor(color, fallback = '#E0E7FF') {
  const str = String(color ?? '').trim();
  return /^#[0-9a-fA-F]{3,8}$/.test(str) ? str : fallback;
}

export function formatTime(seconds) {
  if (!Number.isFinite(seconds) || seconds < 0) return '0:00';
  const s = Math.floor(seconds);
  return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`;
}

export function formatBytes(bytes) {
  const n = Number(bytes);
  if (!Number.isFinite(n) || n <= 0) return '';
  if (n >= 1024 ** 3) return `${(n / 1024 ** 3).toFixed(1)}GB`;
  if (n >= 1024 ** 2) return `${Math.round(n / 1024 ** 2)}MB`;
  if (n >= 1024) return `${Math.round(n / 1024)}KB`;
  return `${n}B`;
}

export function formatDate(value) {
  if (!value) return '';
  const d = new Date(value);
  if (Number.isNaN(d.getTime())) return '';
  return d.toLocaleString('ko-KR', { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' });
}

export function formatSigned(num, digits = 0) {
  const n = Number(num) || 0;
  const str = digits ? n.toFixed(digits).replace(/\.?0+$/, '') : String(Math.round(n));
  return `${n > 0 ? '+' : ''}${str}`;
}

export function sanitizeFilename(name, fallback = '목소리스튜디오') {
  const cleaned = String(name || '').trim().replace(/[\\/?%*:|"<>]/g, '_').replace(/\s+/g, '_').slice(0, 60);
  return cleaned || fallback;
}

export function debounce(fn, ms) {
  let t = null;
  const wrapped = (...args) => {
    clearTimeout(t);
    t = setTimeout(() => { t = null; fn(...args); }, ms);
  };
  wrapped.flush = (...args) => { if (t) { clearTimeout(t); t = null; fn(...args); } };
  return wrapped;
}

export function errMsg(err) {
  if (!err) return '알 수 없는 문제가 생겼어요.';
  if (err.name === 'AbortError') return '취소했어요.';
  const msg = err.message || String(err);
  return msg || '알 수 없는 문제가 생겼어요.';
}

export const lsGet = (key, fallback) => {
  try {
    const raw = localStorage.getItem(key);
    return raw === null ? fallback : JSON.parse(raw);
  } catch { return fallback; }
};
export const lsSet = (key, value) => {
  try { localStorage.setItem(key, JSON.stringify(value)); } catch { /* 저장 불가 무시 */ }
};

// ---------------------------------------------------------------- VoiceSpec
export const SPEC_DEFAULT = Object.freeze({
  speed: 1, pitch: 0, volume: 1, quality: 'normal',
  effects: Object.freeze({ warmth: 0, brightness: 0, vibrato: 0, tremolo: 0, reverb: 0, echo: 0, chorus: 0,
    telephone: false, radio: false, robot: false, whisper: false, polish: true }),
});

export function normalizeSpec(partial) {
  const src = partial && typeof partial === 'object' ? partial : {};
  const fx = src.effects && typeof src.effects === 'object' ? src.effects : {};
  const r2 = (n) => Math.round(n * 100) / 100;
  return {
    speed: r2(clamp(src.speed, 0.7, 1.5, 1)),
    pitch: r2(clamp(src.pitch, -8, 8, 0)),
    volume: r2(clamp(src.volume, 0.3, 2, 1)),
    quality: ['fast', 'normal', 'high'].includes(src.quality) ? src.quality : 'normal',
    effects: {
      warmth: r2(clamp(fx.warmth, -6, 8, 0)),
      brightness: r2(clamp(fx.brightness, -6, 8, 0)),
      vibrato: r2(clamp(fx.vibrato, 0, 1, 0)),
      tremolo: r2(clamp(fx.tremolo, 0, 1, 0)),
      reverb: r2(clamp(fx.reverb, 0, 1, 0)),
      echo: r2(clamp(fx.echo, 0, 1, 0)),
      chorus: r2(clamp(fx.chorus, 0, 1, 0)),
      telephone: Boolean(fx.telephone),
      radio: Boolean(fx.radio),
      robot: Boolean(fx.robot),
      whisper: Boolean(fx.whisper),
      // 자연스러운 다듬기(엔진 기본 켜짐). 명시적으로 false 일 때만 끈다.
      polish: fx.polish === undefined || fx.polish === null ? true : Boolean(fx.polish),
    },
    // 사람 같은 쉼·속도(템플릿 목소리). UI 는 손대지 않고 그대로 넘긴다.
    ...(src.prosody && typeof src.prosody === 'object' ? { prosody: cloneJson(src.prosody) } : {}),
  };
}

export function cloneJson(obj) {
  return obj === undefined ? undefined : JSON.parse(JSON.stringify(obj));
}

export const GENDER_LABEL = { female: '여성', male: '남성', neutral: '중성' };
export const AGE_LABEL = { child: '어린이', teen: '10대', '20s': '20대', '30s': '30대', '40s': '40대', '50s': '50대', '60s': '60대+' };
export const EMOJIS = ['🙂', '😀', '😎', '🥰', '🤓', '😴', '🤖', '👽', '🐱', '🐶', '🦊', '🐻', '👧', '👦', '👩', '👨', '👵', '👴', '🧑‍🚀', '🧙', '🦸', '🎤', '📻', '🌙'];
export const COLORS = ['#FFE0E9', '#FFE8CC', '#FFF3BF', '#D3F9D8', '#C5F6FA', '#D0EBFF', '#E5DBFF', '#F3D9FA', '#E9ECEF'];
export const COLOR_NAMES = { '#FFE0E9': '분홍색', '#FFE8CC': '살구색', '#FFF3BF': '노란색', '#D3F9D8': '연두색', '#C5F6FA': '민트색', '#D0EBFF': '하늘색', '#E5DBFF': '보라색', '#F3D9FA': '연보라색', '#E9ECEF': '회색' };

/** 색 견본 줄: 선택 표시(is-active·aria-pressed)와 한국어 이름 */
export function swatchRow(current, onPick) {
  const row = h('div', { class: 'swatches', role: 'group', 'aria-label': '색' });
  const paint = (val) => row.querySelectorAll('.swatch').forEach((b) => {
    const on = b.dataset.color === val;
    b.classList.toggle('is-active', on);
    b.setAttribute('aria-pressed', String(on));
  });
  COLORS.forEach((col) => {
    const b = h('button', { type: 'button', class: 'swatch', 'aria-label': COLOR_NAMES[col] || `색 ${col}`, dataset: { color: col }, onclick: () => { paint(col); onPick(col); } });
    b.style.background = col;
    row.append(b);
  });
  paint(current);
  return row;
}

// ---------------------------------------------------------------- 아바타
export function avatar(person, size = '') {
  const el = h('span', { class: `avatar ${size}`, 'aria-hidden': 'true' }, person?.emoji || '🙂');
  el.style.background = sanitizeColor(person?.color);
  return el;
}

// ---------------------------------------------------------------- 토스트
export function toast(message, type = 'info', opts = {}) {
  const box = document.getElementById('toasts');
  if (!box) return () => {};
  const el = h('div', { class: `toast toast-${type}`, role: type === 'error' ? 'alert' : 'status' },
    h('span', { class: 'toast-msg' }, String(message ?? '')));
  let done = false;
  const close = () => { if (done) return; done = true; el.classList.add('is-leaving'); setTimeout(() => el.remove(), 180); };
  if (opts.action) {
    el.append(h('button', { type: 'button', class: 'toast-action', onclick: () => { close(); opts.action.onClick(); } }, opts.action.label));
  }
  el.append(h('button', { type: 'button', class: 'toast-close', 'aria-label': '알림 닫기', onclick: close }, '✕'));
  box.append(el);
  while (box.children.length > 2) box.firstElementChild.remove();
  setTimeout(close, opts.duration ?? (type === 'error' ? 5200 : 3000));
  return close;
}

export function toastError(err, prefix = '') {
  if (err?.name === 'AbortError') { toast('취소했어요.'); return; }
  toast(`${prefix}${errMsg(err)}`, 'error');
}

export async function withLoading(btn, task, busyLabel) {
  if (!btn) return task();
  if (btn.classList.contains('is-loading')) return undefined;
  const wasDisabled = btn.disabled;
  const prevHtml = Array.from(btn.childNodes).map((n) => n.cloneNode(true));
  btn.disabled = true;
  btn.classList.add('is-loading');
  if (busyLabel) mount(btn, h('span', { class: 'spinner', 'aria-hidden': 'true' }), busyLabel);
  else btn.prepend(h('span', { class: 'spinner', 'aria-hidden': 'true' }));
  try {
    return await task();
  } finally {
    mount(btn, prevHtml);
    btn.classList.remove('is-loading');
    btn.disabled = wasDisabled;
  }
}

// ---------------------------------------------------------------- 시트(모바일 하단 시트 / 데스크톱 모달)
const sheetStack = [];
const FOCUSABLE = 'a[href], button:not([disabled]), input:not([disabled]):not([type="hidden"]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"]), audio[controls]';

export function isSheetOpen() { return sheetStack.length > 0; }

/** 맨 위 시트만 조작할 수 있게: 앱 본문과 아래 시트에 inert (토스트는 되돌리기를 위해 남김) */
function syncInert() {
  const open = sheetStack.length > 0;
  for (const id of ['main', 'mini-player']) {
    const node = document.getElementById(id);
    if (node) node.inert = open;
  }
  document.querySelectorAll('.app-header, .offline-banner, .skip-link').forEach((n) => { n.inert = open; });
  sheetStack.forEach((s, i) => { s.backdrop.inert = i !== sheetStack.length - 1; });
  document.documentElement.classList.toggle('has-sheet', open);
}

function focusables(panel) {
  return Array.from(panel.querySelectorAll(FOCUSABLE)).filter((n) => !n.closest('[hidden]') && n.offsetParent !== null);
}

export function openSheet({ title, subtitle, body, footer, size = '', onClose } = {}) {
  const root = document.getElementById('sheets');
  const prevFocus = document.activeElement;
  const titleId = makeId('sheet_t');
  const closeBtn = h('button', { type: 'button', class: 'icon-btn sheet-close', 'aria-label': '닫기' }, '✕');
  const panel = h('div', { class: `sheet ${size}`, role: 'dialog', 'aria-modal': 'true', 'aria-labelledby': titleId, tabindex: '-1' },
    h('div', { class: 'sheet-grip', 'aria-hidden': 'true' }),
    h('div', { class: 'sheet-head' },
      h('div', { class: 'sheet-titles' },
        h('h2', { class: 'sheet-title', id: titleId }, title || ''),
        subtitle ? h('p', { class: 'sheet-sub' }, subtitle) : null),
      closeBtn),
    h('div', { class: 'sheet-body' }, body || null),
    footer ? h('div', { class: 'sheet-foot' }, footer) : null);
  const backdrop = h('div', { class: 'sheet-backdrop' }, panel);
  let closed = false;
  const api = {
    el: panel,
    backdrop,
    body: panel.querySelector('.sheet-body'),
    close() {
      if (closed) return;
      closed = true;
      const idx = sheetStack.indexOf(api);
      if (idx >= 0) sheetStack.splice(idx, 1);
      backdrop.classList.add('is-leaving');
      backdrop.inert = true;
      setTimeout(() => backdrop.remove(), 180);
      syncInert();
      try { onClose?.(); } catch (e) { console.warn(e); }
      const top = sheetStack[sheetStack.length - 1];
      if (prevFocus && prevFocus.focus && prevFocus.isConnected && !prevFocus.closest('[inert]')) prevFocus.focus({ preventScroll: true });
      else if (top) top.el.focus({ preventScroll: true });
    },
    setFooter(...nodes) {
      let foot = panel.querySelector('.sheet-foot');
      if (!foot) { foot = h('div', { class: 'sheet-foot' }); panel.append(foot); }
      mount(foot, nodes);
    },
  };
  // Tab 이 시트 밖으로 나가지 않게 (처음 ↔ 끝 순환)
  panel.addEventListener('keydown', (e) => {
    if (e.key !== 'Tab') return;
    const list = focusables(panel);
    if (!list.length) { e.preventDefault(); panel.focus(); return; }
    const first = list[0];
    const last = list[list.length - 1];
    const active = document.activeElement;
    if (e.shiftKey && (active === first || active === panel)) { e.preventDefault(); last.focus(); }
    else if (!e.shiftKey && active === last) { e.preventDefault(); first.focus(); }
    else if (!panel.contains(active)) { e.preventDefault(); first.focus(); }
  });
  closeBtn.addEventListener('click', () => api.close());
  backdrop.addEventListener('mousedown', (e) => { if (e.target === backdrop) api.close(); });
  root.append(backdrop);
  sheetStack.push(api);
  syncInert();
  requestAnimationFrame(() => {
    const first = panel.querySelector('[autofocus]');
    (first || panel).focus({ preventScroll: true });
  });
  return api;
}

export function closeTopSheet() {
  const top = sheetStack[sheetStack.length - 1];
  if (top) { top.close(); return true; }
  return false;
}

export function confirmSheet({ title, message, okLabel = '확인', cancelLabel = '취소', danger = false, extra = null }) {
  return new Promise((resolve) => {
    let result = false;
    const ok = h('button', { type: 'button', class: `btn ${danger ? 'btn-danger' : 'btn-primary'}` }, okLabel);
    const cancel = h('button', { type: 'button', class: 'btn btn-ghost' }, cancelLabel);
    const sheet = openSheet({
      title,
      size: 'sheet-sm',
      body: h('div', { class: 'stack' }, message ? h('p', { class: 'muted' }, message) : null, extra),
      footer: [cancel, ok],
      onClose: () => resolve(result),
    });
    ok.addEventListener('click', () => { result = true; sheet.close(); });
    cancel.addEventListener('click', () => sheet.close());
  });
}

export function promptSheet({ title, label, value = '', okLabel = '저장', maxLength = 60 }) {
  return new Promise((resolve) => {
    let result = null;
    const input = h('input', { class: 'input', type: 'text', value, maxlength: String(maxLength), autofocus: true, 'aria-label': label || title });
    const ok = h('button', { type: 'submit', class: 'btn btn-primary' }, okLabel);
    const form = h('form', { class: 'stack' }, label ? h('label', { class: 'field-label' }, label) : null, input);
    const sheet = openSheet({ title, size: 'sheet-sm', body: form, footer: [ok], onClose: () => resolve(result) });
    const submit = (e) => {
      e?.preventDefault();
      const v = input.value.trim();
      if (!v) { input.focus(); return; }
      result = v;
      sheet.close();
    };
    form.addEventListener('submit', submit);
    ok.addEventListener('click', submit);
    requestAnimationFrame(() => { input.focus(); input.select(); });
  });
}

// ---------------------------------------------------------------- 파일 저장
export function downloadBlob(blob, filename) {
  if (!blob) return;
  const url = URL.createObjectURL(blob);
  const a = h('a', { href: url, download: filename, style: { display: 'none' } });
  document.body.append(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 60_000);
}

// ---------------------------------------------------------------- 칩 묶음
export function chipGroup({ options, value, onChange, label, multi = false, small = false }) {
  const group = h('div', { class: 'chip-group', role: 'group', 'aria-label': label || '' });
  const isOn = (id) => (multi ? value.includes(id) : value === id);
  // 버튼은 한 번만 만들고 상태만 바꾼다(다시 그리면 누른 버튼의 포커스가 사라짐)
  const buttons = options.map((opt) => h('button', {
    type: 'button',
    class: `chip ${small ? 'chip-sm' : ''}`,
    onclick: () => {
      if (multi) value = isOn(opt.id) ? value.filter((v) => v !== opt.id) : [...value, opt.id];
      else value = opt.id;
      render();
      onChange(value);
    },
  }, opt.label));
  mount(group, buttons);
  const render = () => {
    buttons.forEach((b, i) => {
      const active = isOn(options[i].id);
      b.classList.toggle('is-active', active);
      b.setAttribute('aria-pressed', String(active));
    });
  };
  render();
  return { el: group, set(v) { value = v; render(); } };
}

export function segmented({ options, value, onChange, label }) {
  const wrap = h('div', { class: 'segmented', role: 'tablist', 'aria-label': label || '' });
  const choose = (id, focus = false) => {
    if (value === id) return;
    value = id;
    render();
    if (focus) wrap.querySelector('.seg-btn.is-active')?.focus();
    onChange(value);
  };
  // 버튼은 한 번만 만들고 상태만 바꾼다(다시 그리면 누른 버튼의 포커스가 사라짐)
  mount(wrap, options.map((opt) => h('button', {
    type: 'button',
    role: 'tab',
    class: 'seg-btn',
    dataset: { id: opt.id },
    onclick: () => choose(opt.id),
  }, opt.label)));
  const render = () => {
    wrap.querySelectorAll('.seg-btn').forEach((b) => {
      const on = b.dataset.id === value;
      b.classList.toggle('is-active', on);
      b.setAttribute('aria-selected', String(on));
      b.tabIndex = on ? 0 : -1;
    });
  };
  wrap.addEventListener('keydown', (e) => {
    const keys = { ArrowRight: 1, ArrowDown: 1, ArrowLeft: -1, ArrowUp: -1, Home: 'first', End: 'last' };
    if (!(e.key in keys)) return;
    e.preventDefault();
    const idx = options.findIndex((o) => o.id === value);
    const k = keys[e.key];
    const next = k === 'first' ? 0 : k === 'last' ? options.length - 1 : (idx + k + options.length) % options.length;
    choose(options[next].id, true);
  });
  render();
  return { el: wrap, set(v) { value = v; render(); }, get: () => value };
}

export function progressBar(ratio = 0, label = '') {
  const fill = h('span', { class: 'progress-fill' });
  const text = h('span', { class: 'progress-text' }, label);
  const el = h('div', { class: 'progress', role: 'progressbar', 'aria-valuemin': '0', 'aria-valuemax': '100' },
    h('span', { class: 'progress-track' }, fill), text);
  const set = (r, l) => {
    const pct = Math.round(clamp(r, 0, 1, 0) * 100);
    fill.style.width = `${pct}%`;
    el.setAttribute('aria-valuenow', String(pct));
    if (l !== undefined) text.textContent = l;
  };
  set(ratio, label);
  return { el, set, indeterminate(on) { el.classList.toggle('is-indeterminate', on); } };
}

export function emptyState(emoji, title, desc, ...actions) {
  return h('div', { class: 'empty' },
    h('div', { class: 'empty-emoji', 'aria-hidden': 'true' }, emoji),
    h('p', { class: 'empty-title' }, title),
    desc ? h('p', { class: 'empty-desc' }, desc) : null,
    actions.length ? h('div', { class: 'empty-actions' }, actions) : null);
}

export function isTypingTarget(el) {
  if (!el) return false;
  const tag = el.tagName;
  return tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT' || el.isContentEditable;
}
