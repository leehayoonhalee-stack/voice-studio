// VoiceSpec 편집기: 슬라이더·토글·품질, 그리고 6가지 프리셋
import { h, mount, normalizeSpec, formatSigned, cloneJson, segmented, makeId } from './util.js';

const pct = (v) => `${Math.round(v * 100)}%`;
const db = (v) => `${formatSigned(v, 1)} dB`;

export const SLIDERS = [
  { key: 'speed', label: '속도', min: 0.7, max: 1.5, step: 0.01, fmt: (v) => `${v.toFixed(2)}배`, quick: true },
  { key: 'pitch', label: '음높이', min: -8, max: 8, step: 1, fmt: (v) => `${formatSigned(v)} 반음`, quick: true, hint: '높이면 아이, 낮추면 거인 느낌' },
  { key: 'volume', label: '볼륨', min: 0.3, max: 2, step: 0.05, fmt: pct },
  { key: 'effects.warmth', label: '따뜻함', min: -6, max: 8, step: 0.5, fmt: db },
  { key: 'effects.brightness', label: '밝기', min: -6, max: 8, step: 0.5, fmt: db },
  { key: 'effects.vibrato', label: '떨림(비브라토)', min: 0, max: 1, step: 0.05, fmt: pct },
  { key: 'effects.tremolo', label: '울렁임(트레몰로)', min: 0, max: 1, step: 0.05, fmt: pct },
  { key: 'effects.reverb', label: '울림(리버브)', min: 0, max: 1, step: 0.05, fmt: pct },
  { key: 'effects.echo', label: '메아리', min: 0, max: 1, step: 0.05, fmt: pct },
  { key: 'effects.chorus', label: '코러스', min: 0, max: 1, step: 0.05, fmt: pct },
];

export const TOGGLES = [
  { key: 'telephone', label: '전화기', emoji: '📞' },
  { key: 'radio', label: '라디오', emoji: '📻' },
  { key: 'robot', label: '로봇', emoji: '🤖' },
  { key: 'whisper', label: '속삭임', emoji: '🤫' },
];

export const PRESETS = [
  { id: 'kid', label: '🧒 아이처럼', spec: { speed: 1.05, pitch: 5, effects: { brightness: 3 } } },
  { id: 'grandma', label: '👵 할머니처럼', spec: { speed: 0.82, pitch: -2, effects: { warmth: 3, vibrato: 0.3 } } },
  { id: 'anchor', label: '📰 아나운서', spec: { speed: 1.0, pitch: 0, quality: 'high', effects: { brightness: 2, warmth: 1 } } },
  { id: 'whisper', label: '🤫 속삭임', spec: { speed: 0.9, volume: 0.9, effects: { whisper: true, reverb: 0.15 } } },
  { id: 'robot', label: '🤖 로봇', spec: { pitch: -1, effects: { robot: true, chorus: 0.2 } } },
  { id: 'radio', label: '📻 라디오', spec: { effects: { radio: true, brightness: 2, warmth: -2 } } },
];

export function applyPreset(presetId) {
  const p = PRESETS.find((x) => x.id === presetId);
  const base = normalizeSpec({});
  if (!p) return base;
  return normalizeSpec({ ...base, ...p.spec, effects: { ...base.effects, ...(p.spec.effects || {}) } });
}

/** 프리셋을 적용해도 목소리 고유의 말투(prosody)와 다듬기 선택은 그대로 둔다 */
function keepVoiceFeel(next, prev) {
  const out = normalizeSpec({ ...next, ...(prev?.prosody ? { prosody: prev.prosody } : {}) });
  if (prev?.effects && prev.effects.polish === false) out.effects.polish = false;
  return out;
}

const getPath = (obj, path) => path.split('.').reduce((o, k) => o?.[k], obj);
const setPath = (obj, path, val) => {
  const parts = path.split('.');
  let o = obj;
  for (let i = 0; i < parts.length - 1; i += 1) o = o[parts[i]];
  o[parts[parts.length - 1]] = val;
};

export function sliderField({ label, min, max, step, value, fmt, hint, onInput }) {
  const id = makeId('rng');
  const out = h('output', { class: 'slider-value', for: id }, fmt(Number(value)));
  const input = h('input', { type: 'range', id, min: String(min), max: String(max), step: String(step), value: String(value) });
  const paint = () => {
    const ratio = (Number(input.value) - min) / (max - min);
    input.style.setProperty('--fill', `${ratio * 100}%`);
    out.textContent = fmt(Number(input.value));
  };
  input.addEventListener('input', () => { paint(); onInput(Number(input.value)); });
  paint();
  const el = h('div', { class: 'slider-field' },
    h('div', { class: 'slider-head' }, h('label', { for: id }, label), out),
    input,
    hint ? h('small', { class: 'muted' }, hint) : null);
  return { el, input, set(v) { input.value = String(v); paint(); } };
}

/**
 * mode: 'quick' (속도·음높이) | 'all'
 */
export function createSpecEditor({ spec, onChange = () => {}, mode = 'all', presets = mode === 'all' } = {}) {
  let value = normalizeSpec(spec);
  const root = h('div', { class: 'spec-editor' });
  const fire = () => onChange(cloneJson(value));
  const polishDescId = makeId('polish');

  const render = () => {
    const children = [];
    if (presets) {
      children.push(h('div', { class: 'field' },
        h('span', { class: 'field-label' }, '빠른 프리셋'),
        h('div', { class: 'chip-group' }, PRESETS.map((p) => h('button', {
          type: 'button', class: 'chip', onclick: () => { value = keepVoiceFeel(applyPreset(p.id), value); render(); fire(); },
        }, p.label)))));
    }
    const list = SLIDERS.filter((s) => mode === 'all' || s.quick);
    children.push(h('div', { class: mode === 'all' ? 'slider-grid' : 'slider-grid slider-grid-quick' }, list.map((s) => sliderField({
      ...s,
      value: getPath(value, s.key),
      onInput: (v) => { setPath(value, s.key, v); fire(); },
    }).el)));
    if (mode === 'all') {
      children.push(h('div', { class: 'field' },
        h('span', { class: 'field-label' }, '특수 효과'),
        h('div', { class: 'toggle-grid' }, TOGGLES.map((t) => {
          const input = h('input', { type: 'checkbox', checked: Boolean(value.effects[t.key]) });
          input.addEventListener('change', () => { value.effects[t.key] = input.checked; fire(); });
          return h('label', { class: 'toggle-card' }, input, h('span', { class: 'toggle-ui' }, h('span', { 'aria-hidden': 'true' }, t.emoji), t.label));
        }))));
      const polish = h('input', { type: 'checkbox', checked: value.effects.polish !== false, 'aria-describedby': polishDescId });
      polish.addEventListener('change', () => { value.effects.polish = polish.checked; fire(); });
      children.push(h('label', { class: 'switch-row' }, polish,
        h('span', null, h('strong', null, '✨ 자연스러운 다듬기'),
          h('small', { id: polishDescId }, '거친 소리·쇳소리를 부드럽게 다듬어요. 끄면 원래 소리 그대로예요.'))));
      const seg = segmented({
        label: '품질',
        value: value.quality,
        options: [{ id: 'fast', label: '빠르게' }, { id: 'normal', label: '보통' }, { id: 'high', label: '고품질' }],
        onChange: (q) => { value.quality = q; fire(); },
      });
      children.push(h('div', { class: 'field' }, h('span', { class: 'field-label' }, '품질'), seg.el));
    }
    mount(root, children);
  };
  render();
  return {
    el: root,
    get: () => cloneJson(value),
    set(next) { value = normalizeSpec(next); render(); },
  };
}

export function specSummary(spec) {
  const s = normalizeSpec(spec);
  const parts = [];
  // 슬라이더와 같은 자릿수(소수 둘째 자리)로
  if (s.speed !== 1) parts.push(`속도 ${s.speed.toFixed(2)}배`);
  if (s.pitch) parts.push(`음높이 ${formatSigned(s.pitch)}`);
  const on = TOGGLES.filter((t) => s.effects[t.key]).map((t) => t.label);
  if (on.length) parts.push(on.join('·'));
  if (s.effects.polish === false) parts.push('다듬기 끔');
  return parts.join(' · ') || '기본 설정';
}
