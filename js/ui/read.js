// 🎧 텍스트 읽기 (#read): 목소리 칩, 큰 입력칸 + 테두리 위 ▶, 쉼 넣기/예문, 속도·음높이, 저장하기
import { h, mount, toast, toastError, normalizeSpec, lsGet, lsSet, makeId, avatar, cloneJson, openSheet } from './util.js';
import { data, templateById } from './data.js';
import { screenHead, screenFoot } from './layout.js';
import { sliderField } from './spec-editor.js';
import { openVoicePicker, choiceFromTemplate } from './voice-picker.js';
import { openExportSheet, sigOf, AI_LABEL } from './voice-common.js';

const CHOICE_KEY = 'vs_read_choice';
const DRAFT_KEY = 'vs_read_draft';
const MAX = 5000;
const PAUSE_MARK = '[쉼]';
const PAUSE_MS = 700;

const SAMPLES = [
  '옛날 옛적, 깊은 산속 작은 마을에 마음씨 고운 나무꾼이 살았어요. [쉼] 어느 날 나무꾼은 연못가에서 반짝이는 도끼를 발견했답니다.',
  '안녕하세요, 오늘의 날씨입니다. 전국이 대체로 맑겠고, 낮 기온은 십팔 도에서 이십삼 도로 어제보다 조금 높겠습니다.',
  '지금 주문하시면 한 개 더! [쉼] 오늘 하루만 드리는 특별한 혜택, 놓치지 마세요.',
  '천천히 숨을 들이마시고, [쉼] 내쉬어 보세요. 어깨의 힘을 빼고, 지금 이 순간에 머물러 봅니다.',
];

/** [쉼] 표시가 있으면 나눠서 이어 붙이고, 없으면 한 번에 합성 */
export async function renderReading(ctx, { text, voice, spec }, opts = {}) {
  const parts = String(text).split(PAUSE_MARK).map((p) => p.trim()).filter(Boolean);
  if (!parts.length) throw new Error('읽을 내용을 입력해 주세요.');
  const s = normalizeSpec(spec);
  let r;
  if (parts.length === 1) {
    r = await ctx.call('synthesize', { text: parts[0], voice, spec: s }, opts);
  } else {
    r = await ctx.call('renderConversation', {
      cast: [{ id: 'reader', name: '읽기', voice, spec: s }],
      lines: parts.map((p, i) => ({ id: `r${i}`, castId: 'reader', text: p, pauseAfterMs: i < parts.length - 1 ? PAUSE_MS : 0 })),
    }, opts.onProgress || (() => {}), opts);
  }
  if (!r || (!r.url && !r.blob)) throw new Error('음성을 만들지 못했어요.');
  if (!r.url) r.url = URL.createObjectURL(r.blob);
  return r;
}

export function createRead(ctx, el) {
  const S = {
    choice: lsGet(CHOICE_KEY, null),
    speed: null, pitch: null,
    result: null, sig: null,
    controller: null,
    lastStoryId: null,
  };

  const voiceChip = h('button', { type: 'button', class: 'voice-chip', 'aria-label': '목소리 바꾸기' });
  const head = screenHead(ctx, { title: '텍스트 읽기', back: '#home', right: voiceChip });
  const ta = h('textarea', { class: 'read-input', maxlength: String(MAX), placeholder: '읽을 내용을 입력하세요', 'aria-label': '읽을 내용' });
  const counter = h('span', { class: 'char-count', 'aria-live': 'polite' });
  const playBtn = h('button', { type: 'button', class: 'read-play', 'aria-label': '읽기' }, '▶');
  const status = h('p', { class: 'read-status', 'aria-live': 'polite' });
  const setStatus = (text, done = false) => {
    mount(status, text, done ? [' ', h('span', { class: 'ai-badge' }, AI_LABEL)] : null);
  };
  const pauseBtn = h('button', { type: 'button', class: 'btn btn-outline btn-lg' }, '⏸ 쉼 넣기');
  const sampleBtn = h('button', { type: 'button', class: 'btn btn-outline btn-lg' }, '📝 예문 넣기');
  const speedField = sliderField({ label: '속도', min: 0.7, max: 1.5, step: 0.01, value: 1, fmt: (v) => `${v.toFixed(2)}배`, onInput: (v) => { S.speed = v; } });
  const pitchField = sliderField({ label: '음높이', min: -8, max: 8, step: 1, value: 0, fmt: (v) => `${v > 0 ? '+' : ''}${v}`, onInput: (v) => { S.pitch = v; } });
  const resetBtn = h('button', { type: 'button', class: 'link-btn' }, '↺ 목소리 기본값');
  const saveBtn = h('button', { type: 'button', class: 'btn btn-primary btn-xl btn-block' }, '⬇ 저장하기');

  mount(el,
    h('div', { class: 'sticky-top' }, head.el),
    h('div', { class: 'screen-body read' },
      h('div', { class: 'read-box' }, ta, counter, playBtn),
      status,
      h('div', { class: 'btn-row btn-row-2' }, pauseBtn, sampleBtn),
      h('p', { class: 'hint' }, `커서 위치에 ${PAUSE_MARK} 를 넣으면 거기서 ${PAUSE_MS / 1000}초 쉬어요. 지우면 쉼도 사라져요.`),
      h('div', { class: 'read-sliders' },
        h('div', { class: 'section-head' }, h('h2', { class: 'section-title small' }, '이번 읽기만 조절'), resetBtn),
        speedField.el, pitchField.el)),
    screenFoot(saveBtn));

  ta.value = lsGet(DRAFT_KEY, '');

  function defaultChoice() {
    const t = data.templates.find((x) => x.category === 'story' && x.gender === 'female' && ['20s', '30s'].includes(x.age)) || data.templates[0];
    return t ? choiceFromTemplate(t) : null;
  }

  function baseSpec() { return normalizeSpec(S.choice?.spec); }
  function effSpec() {
    const s = baseSpec();
    if (S.speed !== null) s.speed = S.speed;
    if (S.pitch !== null) s.pitch = S.pitch;
    return s;
  }

  function syncSliders() {
    const s = effSpec();
    speedField.set(s.speed);
    pitchField.set(s.pitch);
  }

  function renderChip() {
    const c = S.choice;
    mount(voiceChip, avatar(c || { emoji: '❔' }, 'avatar-sm'), h('span', { class: 'voice-chip-name' }, c?.name || '목소리 선택'), h('span', { class: 'chev', 'aria-hidden': 'true' }, '▾'));
    voiceChip.title = c?.fullName || c?.name || '';
  }

  function updateCount() {
    const n = ta.value.length;
    counter.textContent = `${n.toLocaleString()} / ${MAX.toLocaleString()}`;
    counter.classList.toggle('is-near', n > MAX * 0.9);
  }

  function setPlayState() {
    const busy = Boolean(S.controller);
    const playing = S.result && ctx.player.isPlaying(`read:${S.sig}`);
    playBtn.textContent = busy || playing ? '■' : '▶';
    playBtn.setAttribute('aria-label', busy ? '만들기 멈추기' : playing ? '멈추기' : '읽기');
    playBtn.classList.toggle('is-busy', busy);
    playBtn.classList.toggle('is-playing', Boolean(playing));
  }

  function setChoice(choice) {
    S.choice = choice ? cloneJson(choice) : defaultChoice();
    S.speed = null; S.pitch = null;
    lsSet(CHOICE_KEY, S.choice);
    renderChip();
    syncSliders();
  }

  async function saveStory() {
    const text = ta.value.trim();
    const c = S.choice;
    const story = {
      id: S.lastStoryId && S.lastSig === S.sig ? S.lastStoryId : makeId('story'),
      title: text.split(PAUSE_MARK).join(' ').replace(/\s+/g, ' ').slice(0, 30),
      text,
      voice: cloneJson(c.voice),
      spec: effSpec(),
      createdAt: new Date().toISOString(),
      voiceName: c.name, voiceEmoji: c.emoji, voiceColor: c.color, templateId: c.templateId || null,
    };
    try {
      await ctx.store.put('stories', story);
      S.lastStoryId = story.id;
      S.lastSig = S.sig;
      ctx.emit('stories-changed');
    } catch (err) {
      console.warn('stories.put', err);
      toast('소리는 만들었지만 읽기 기록을 저장하지 못했어요. ‘저장하기’로 파일을 남겨 주세요.', 'error');
    }
  }

  async function ensureResult() {
    const text = ta.value.trim();
    if (!text) throw new Error('읽을 내용을 입력해 주세요.');
    if (!S.choice) throw new Error('목소리를 먼저 골라 주세요.');
    const sig = sigOf({ text, voice: S.choice.voice, spec: effSpec() });
    if (S.result && S.sig === sig) return S.result;
    S.controller = new AbortController();
    setPlayState();
    setStatus('목소리 만드는 중…');
    try {
      const r = await renderReading(ctx, { text, voice: S.choice.voice, spec: effSpec() }, {
        signal: S.controller.signal,
        onProgress: (p) => { if (p?.total) setStatus(`목소리 만드는 중 ${p.done}/${p.total}`); },
      });
      const old = S.result;
      S.result = r;
      S.sig = sig;
      if (old?.url && !ctx.player.uses(old.url)) setTimeout(() => URL.revokeObjectURL(old.url), 1000);
      setStatus(r.durationMs ? `길이 ${(r.durationMs / 1000).toFixed(1)}초 ·` : '', true);
      saveStory();
      return r;
    } catch (err) {
      setStatus('');
      throw err;
    } finally {
      S.controller = null;
      setPlayState();
    }
  }

  async function read() {
    if (S.controller) { S.controller.abort(); return; }
    if (S.result && ctx.player.isPlaying(`read:${S.sig}`)) { ctx.player.stop(); setPlayState(); return; }
    try {
      const r = await ensureResult();
      await ctx.player.play({ url: r.url, title: S.choice.name, subtitle: ta.value.trim().slice(0, 40), owner: 'read', key: `read:${S.sig}`, startMs: 0 });
    } catch (err) { toastError(err); }
  }

  playBtn.addEventListener('click', read);
  voiceChip.addEventListener('click', () => openVoicePicker(ctx, { title: '읽을 목소리 고르기', pickLabel: '선택', onPick: (c) => { setChoice(c); toast(`${c.name} 목소리로 읽어요.`); } }));
  ta.addEventListener('input', () => { updateCount(); lsSet(DRAFT_KEY, ta.value); });
  pauseBtn.addEventListener('click', () => {
    const start = ta.selectionStart ?? ta.value.length;
    const end = ta.selectionEnd ?? start;
    const before = ta.value.slice(0, start);
    const insert = `${before && !/\s$/.test(before) ? ' ' : ''}${PAUSE_MARK} `;
    if (ta.value.length + insert.length > MAX) { toast('글자 수가 너무 많아요.'); return; }
    ta.setRangeText(insert, start, end, 'end');
    ta.focus();
    updateCount();
    lsSet(DRAFT_KEY, ta.value);
  });
  let sampleIdx = 0;
  function setText(text) {
    ta.value = text.slice(0, MAX);
    updateCount();
    lsSet(DRAFT_KEY, ta.value);
  }
  /** 예문 넣기: 비어 있으면 바로, 글이 있으면 ‘끝에 붙이기 / 바꾸기’를 고르고 되돌리기를 준다 */
  sampleBtn.addEventListener('click', () => {
    const tpl = S.choice?.templateId ? templateById(S.choice.templateId) : null;
    const pool = tpl?.sample ? [tpl.sample, ...SAMPLES] : SAMPLES;
    const sample = pool[sampleIdx % pool.length];
    sampleIdx += 1;
    const before = ta.value;
    if (!before.trim()) { setText(sample); return; }
    const undo = { label: '되돌리기', onClick: () => { setText(before); toast('원래 글로 되돌렸어요.'); } };
    const apply = (mode) => {
      sheet.close();
      if (mode === 'append') {
        const joined = `${before.replace(/\s+$/, '')}\n${sample}`;
        if (joined.length > MAX) { toast('글자 수가 너무 많아 붙일 수 없어요.'); return; }
        setText(joined);
        toast('예문을 끝에 붙였어요.', 'info', { duration: 6000, action: undo });
      } else {
        setText(sample);
        toast('예문으로 바꿨어요.', 'info', { duration: 8000, action: undo });
      }
    };
    const item = (emoji, label, sub, mode, danger = false) => h('button', { type: 'button', class: `menu-item ${danger ? 'is-danger' : ''}`, onclick: () => apply(mode) },
      h('span', { class: 'menu-emoji', 'aria-hidden': 'true' }, emoji), h('span', null, h('strong', null, label), h('small', null, sub)));
    const sheet = openSheet({
      title: '예문을 어떻게 넣을까요?', size: 'sheet-sm',
      subtitle: `지금 쓴 글이 ${before.length.toLocaleString()}자 있어요.`,
      body: h('div', { class: 'stack' },
        h('blockquote', { class: 'line-quote' }, sample),
        h('div', { class: 'menu-list' },
          item('➕', '끝에 붙이기', '지금 글은 그대로 두고 아래에 이어 붙여요', 'append'),
          item('🔁', '지금 글을 예문으로 바꾸기', '바꾼 뒤에도 ‘되돌리기’로 돌아올 수 있어요', 'replace', true))),
    });
  });
  resetBtn.addEventListener('click', () => { S.speed = null; S.pitch = null; syncSliders(); });
  saveBtn.addEventListener('click', () => {
    if (!ta.value.trim()) { toast('읽을 내용을 먼저 입력해 주세요.'); ta.focus(); return; }
    openExportSheet(ctx, {
      title: ta.value.trim().split(PAUSE_MARK).join(' ').slice(0, 24) || '읽기',
      getWav: async () => {
        const r = await ensureResult();
        return r.blob || (await fetch(r.url)).blob();
      },
    });
  });
  ctx.on('player', setPlayState);

  ctx.setReadChoice = (choice) => setChoice(choice);
  ctx.openStory = (story) => {
    if (!story) return;
    ta.value = story.text || '';
    lsSet(DRAFT_KEY, ta.value);
    const tpl = story.templateId ? templateById(story.templateId) : null;
    const base = tpl ? choiceFromTemplate(tpl) : null;
    S.choice = {
      kind: base ? 'template' : 'story', name: story.voiceName || base?.name || '목소리', emoji: story.voiceEmoji || base?.emoji || '🎧',
      color: story.voiceColor || base?.color || '#FFE8CC', voice: cloneJson(story.voice), spec: normalizeSpec(story.spec), templateId: story.templateId || undefined,
    };
    S.speed = null; S.pitch = null;
    lsSet(CHOICE_KEY, S.choice);
    S.lastStoryId = story.id;
    renderChip(); syncSliders(); updateCount();
  };

  return {
    init() {
      if (!S.choice || !S.choice.voice) S.choice = defaultChoice();
      renderChip(); syncSliders(); updateCount(); setPlayState();
    },
    show() { renderChip(); setPlayState(); },
    read,
  };
}

