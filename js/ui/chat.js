// 💬 대화방: 카톡형 말풍선, 출연진, 전체 재생(강조·자동 스크롤), 저장, 대본 붙여넣기, 여러 대화방, AI 대본
import {
  h, mount, clear, toast, toastError, openSheet, confirmSheet, promptSheet, avatar, emptyState, debounce,
  makeId, cloneJson, normalizeSpec, lsGet, lsSet, formatDate, withLoading,
  progressBar, chipGroup, sanitizeColor, EMOJIS, errMsg, swatchRow,
} from './util.js';
import { data, templateById, pickTemplate, castFromTemplate, guessFromName, normGender, ageBucket, voiceLabel } from './data.js';
import { openVoicePicker } from './voice-picker.js';
import { speak, openExportSheet, playKey, AI_LABEL, aiServedInfo } from './voice-common.js';
import { createSpecEditor, specSummary } from './spec-editor.js';
import { screenHead, screenFoot } from './layout.js';

const CURRENT_KEY = 'vs_current_chat';
const SEEDED_KEY = 'vs_seeded_v1';
const AUTOPLAY_KEY = 'vs_autoplay';
const DEFAULT_PAUSE = 400;
const NARRATOR = '나레이션';

export function createChat(ctx, listEl, roomEl) {
  const S = {
    chats: [],
    chat: null,
    speakerId: null,
    render: { sig: null, result: null },
    rendering: null,
    activeLineId: null,
    autoPlay: lsGet(AUTOPLAY_KEY, false),
    saveState: 'saved',
    lineKey: null, // 한 줄 듣기 중인 { key, lineId }
  };

  // ------------------------------------------------------------ DOM 골격 (대화방 안)
  const head = screenHead(ctx, { title: '', back: '#chat' });
  // 제목은 h1 안의 진짜 버튼(누르면 이름 바꾸기)
  const titleBtn = h('button', { type: 'button', class: 'title-btn', title: '눌러서 이름 바꾸기' });
  const titleText = h('span', { class: 'title-text' }, '대화방');
  titleBtn.append(titleText, h('span', { class: 'title-edit', 'aria-hidden': 'true' }, '✏️'));
  head.el.querySelector('.screen-title').replaceChildren(titleBtn);
  const saveBadge = h('span', { class: 'save-badge', 'aria-live': 'polite' });
  const moreBtn = h('button', { type: 'button', class: 'icon-btn', title: '대화방 메뉴', 'aria-label': '대화방 메뉴 (이름 바꾸기·복제·삭제)' }, '⋯');
  head.el.append(h('div', { class: 'screen-head-right' }, moreBtn));
  const castStrip = h('div', { class: 'cast-strip', role: 'list', 'aria-label': '출연진' });

  // 핵심 동작 알약 줄(입력창 바로 위, 엄지가 닿는 곳): 전체 듣기 · 저장 · 대본 붙여넣기 · AI 대본
  const pill = (emoji, label, onclick, cls = '') => h('button', { type: 'button', class: `action-pill ${cls}`, onclick },
    h('span', { class: 'pill-emoji', 'aria-hidden': 'true' }, emoji), h('span', { class: 'pill-label' }, label));
  const playBtn = pill('▶', '전체 듣기', () => playAll(), 'is-primary');
  const savePill = pill('⬇', '저장', () => openSaveSheet());
  const pastePill = pill('📋', '대본 붙여넣기', () => openPaste());
  const aiPill = pill('✨', 'AI 대본', () => openAiScript());
  const actionRow = h('div', { class: 'action-row', role: 'toolbar', 'aria-label': '대화방 동작' }, playBtn, savePill, pastePill, aiPill);
  const renderProgress = progressBar(0, '');
  renderProgress.el.hidden = true;
  const thread = h('div', { class: 'thread', role: 'log', 'aria-label': '대화 내용', 'aria-live': 'off' });

  const speakerBtn = h('button', { type: 'button', class: 'speaker-btn', 'aria-label': '말할 사람 고르기' });
  const input = h('textarea', { class: 'composer-input', rows: '1', maxlength: '1000', 'aria-label': '대사 입력', placeholder: '대사 입력', enterkeyhint: 'send' });
  const sendBtn = h('button', { type: 'button', class: 'send-btn', 'aria-label': '말풍선 추가' }, '➤');
  const autoPlayInput = h('input', { type: 'checkbox', checked: S.autoPlay });

  const composer = screenFoot(
    actionRow,
    h('div', { class: 'composer' }, speakerBtn, input, sendBtn),
    h('div', { class: 'composer-opts' },
      h('label', { class: 'check-inline' }, autoPlayInput, h('span', null, '추가하면 바로 듣기')),
      saveBadge,
      h('span', { class: 'ai-badge', title: '여기서 만드는 소리는 AI 음성이에요' }, AI_LABEL),
      h('span', { class: 'hint hide-mobile' }, 'Enter 추가 · Shift+Enter 줄바꿈 · Ctrl/⌘+Enter 전체 듣기')));
  composer.classList.add('is-wide');

  mount(roomEl,
    h('div', { class: 'sticky-top' }, head.el, h('div', { class: 'cast-bar' }, castStrip, renderProgress.el)),
    h('div', { class: 'screen-body chat-body' }, thread),
    composer);

  // ------------------------------------------------------------ DOM 골격 (목록)
  const listBody = h('div', { class: 'row-list chat-cards' });
  const demoBody = h('div');
  mount(listEl,
    screenHead(ctx, { title: '대화방', large: true, sub: '여러 목소리가 말풍선으로 주고받는 대화를 만들어요.' }).el,
    h('div', { class: 'screen-body' },
      listBody,
      h('h2', { class: 'section-title' }, '🎬 데모 대화'),
      h('p', { class: 'section-desc' }, '불러오면 복사본이 생겨서 마음대로 고쳐도 돼요.'),
      demoBody),
    screenFoot(h('button', { type: 'button', class: 'btn btn-primary btn-xl btn-block', onclick: () => newChat() }, '＋ 새 대화방 만들기')));

  // ------------------------------------------------------------ 도우미
  const castMap = () => new Map((S.chat?.cast || []).map((c) => [c.id, c]));
  const castOf = (id) => S.chat?.cast.find((c) => c.id === id) || null;
  const playerKey = () => `chat:${S.chat?.id}`;

  const persist = debounce(async () => {
    if (!S.chat) return;
    // 대사가 하나도 없는 새 대화방은 저장하지 않는다(목록에 빈 방이 쌓이지 않게)
    if (S.chat.isDraft && !S.chat.lines.length) { setSaveState('draft'); return; }
    delete S.chat.isDraft;
    try {
      await ctx.store.put('chats', cloneJson(S.chat));
      setSaveState('saved');
      ctx.emit('chats-changed');
    } catch (err) {
      setSaveState('error');
      toastError(err, '저장하지 못했어요: ');
    }
  }, 500);

  function setSaveState(state) {
    S.saveState = state;
    saveBadge.textContent = state === 'saving' ? '저장 중…' : state === 'error' ? '⚠️ 저장 안 됨' : state === 'draft' ? '대사를 넣으면 저장돼요' : '✓ 자동 저장';
    saveBadge.dataset.state = state;
  }

  function touch({ structural = true } = {}) {
    if (!S.chat) return;
    S.chat.updatedAt = Date.now();
    setSaveState('saving');
    persist();
    if (structural) renderAll();
  }

  function sigOf(chat) {
    return JSON.stringify([
      chat.cast.map((c) => [c.id, c.voice, normalizeSpec(c.spec)]),
      chat.lines.map((l) => [l.castId, l.text, l.pauseAfterMs]),
    ]);
  }

  function playableLines() {
    const m = castMap();
    return S.chat.lines.filter((l) => String(l.text || '').trim() && m.has(l.castId));
  }

  // ------------------------------------------------------------ 렌더링
  function renderHead() {
    titleText.textContent = S.chat?.title || '대화방';
    titleBtn.setAttribute('aria-label', `${S.chat?.title || '대화방'} — 이름 바꾸기`);
    const playing = ctx.player.isPlaying(playerKey());
    playBtn.querySelector('.pill-emoji').textContent = S.rendering ? '■' : playing ? '❚❚' : '▶';
    playBtn.querySelector('.pill-label').textContent = S.rendering ? '만들기 멈추기' : playing ? '일시정지' : '전체 듣기';
    playBtn.classList.toggle('is-busy', Boolean(S.rendering));
    playBtn.classList.toggle('is-playing', playing);
    aiPill.title = `AI 로 대사 쓰기 (지금: ${ctx.aiActiveLabel()})`;
    aiPill.classList.toggle('is-dim', !ctx.has('ai.writeScript'));
  }

  function renderCast() {
    const items = (S.chat?.cast || []).map((c) => {
      const selected = c.id === S.speakerId;
      const speaking = S.activeLineId && S.chat.lines.find((l) => l.id === S.activeLineId)?.castId === c.id;
      const chip = h('button', {
        type: 'button',
        class: `cast-chip ${selected ? 'is-selected' : ''} ${speaking ? 'is-speaking' : ''}`,
        title: selected ? `${c.name} — 한 번 더 누르면 편집` : `${c.name} 고르기`,
        'aria-label': c.name,
        'aria-pressed': String(selected),
        dataset: { id: c.id },
        onclick: () => {
          if (S.speakerId === c.id) openCastEditor(c.id);
          else { S.speakerId = c.id; renderCast(); renderComposer(); input.focus({ preventScroll: true }); }
        },
      }, avatar(c), h('span', { class: 'cast-chip-name' }, c.name));
      // 편집은 숨은 동작 대신 보이는 ✏️ 버튼으로도
      const edit = h('button', { type: 'button', class: 'cast-edit', 'aria-label': `${c.name} 편집`, title: `${c.name} 편집`, onclick: () => openCastEditor(c.id) }, '✏️');
      return h('div', { class: `cast-item ${selected ? 'is-selected' : ''}`, role: 'listitem', dataset: { id: c.id } }, chip, edit);
    });
    items.push(h('div', { class: 'cast-item', role: 'listitem' }, h('button', { type: 'button', class: 'cast-chip cast-add', onclick: () => openAddCast(), 'aria-label': '출연진 추가' },
      h('span', { class: 'avatar avatar-add', 'aria-hidden': 'true' }, '+'), h('span', { class: 'cast-chip-name' }, '추가'))));
    mount(castStrip, items);
  }

  function renderComposer() {
    const sp = castOf(S.speakerId);
    if (sp) {
      mount(speakerBtn, avatar(sp, 'avatar-sm'), h('span', { class: 'speaker-name' }, sp.name),
        h('span', { class: 'speaker-short', 'aria-hidden': 'true' }, Array.from(sp.name).slice(0, 2).join('')),
        h('span', { class: 'chev', 'aria-hidden': 'true' }, '▾'));
      speakerBtn.setAttribute('aria-label', `말할 사람: ${sp.name} (바꾸기)`);
      input.placeholder = '대사 입력';
      input.setAttribute('aria-label', `${sp.name}의 대사 입력`);
    } else {
      mount(speakerBtn, h('span', { class: 'avatar avatar-sm avatar-add', 'aria-hidden': 'true' }, '+'), h('span', { class: 'speaker-name' }, '출연진'), h('span', { class: 'speaker-short', 'aria-hidden': 'true' }, '추가'));
      speakerBtn.setAttribute('aria-label', '출연진 추가');
      input.placeholder = '출연진 먼저 추가';
      input.setAttribute('aria-label', '대사 입력');
    }
  }

  function renderThread() {
    if (!S.chat) { clear(thread); return; }
    if (!S.chat.lines.length) {
      const big = (emoji, title, sub, onclick) => h('button', { type: 'button', class: 'start-card', onclick },
        h('span', { class: 'start-emoji', 'aria-hidden': 'true' }, emoji), h('span', null, h('strong', null, title), h('small', null, sub)));
      mount(thread, h('div', { class: 'chat-start' },
        h('p', { class: 'empty-title' }, '아직 대사가 없어요'),
        h('p', { class: 'empty-desc' }, '아래 입력창에 대사를 쓰고 Enter 를 누르거나, 이렇게 시작해 보세요.'),
        h('div', { class: 'start-grid' },
          big('📋', '대본 붙여넣기', '‘이름: 대사’ 줄을 한꺼번에', openPaste),
          big('✨', 'AI 대본', `주제만 말하면 AI가 써 줘요 · 지금: ${ctx.aiActiveLabel()}`, openAiScript),
          big('🎬', '데모 보기', '만들어 둔 예시 대화 열기', openDemoPicker))));
      return;
    }
    const m = castMap();
    let prev = null;
    mount(thread, S.chat.lines.map((line, idx) => {
      const c = m.get(line.castId);
      const cont = prev && prev.castId === line.castId;
      prev = line;
      const bubble = h('div', {
        class: 'bubble', role: 'button', tabindex: '0',
        'aria-label': `${c?.name || '알 수 없음'}: ${line.text}`,
      }, line.text);
      const node = h('div', {
        class: `msg ${cont ? 'is-cont' : ''} ${line.id === S.activeLineId ? 'is-speaking' : ''}`,
        dataset: { id: line.id, idx: String(idx) },
      },
      cont ? h('span', { class: 'avatar avatar-ghost', 'aria-hidden': 'true' }) : avatar(c || { emoji: '❔', color: '#E9ECEF' }),
      h('div', { class: 'msg-body' },
        cont ? null : h('div', { class: 'msg-name' }, c?.name || '알 수 없는 인물'),
        bubble));
      if (c) bubble.style.setProperty('--speaker', sanitizeColor(c.color));
      return node;
    }));
  }

  function renderAll() {
    renderHead();
    renderCast();
    renderComposer();
    renderThread();
  }

  // 말풍선 클릭(위임): 재생 중이면 그 위치로 이동, 아니면 동작 시트
  thread.addEventListener('click', (e) => {
    const bubble = e.target.closest('.bubble');
    if (!bubble) return;
    onBubble(bubble.closest('.msg').dataset.id);
  });
  thread.addEventListener('keydown', (e) => {
    if ((e.key === 'Enter' || e.key === ' ') && e.target.classList.contains('bubble')) {
      e.preventDefault();
      onBubble(e.target.closest('.msg').dataset.id);
    }
  });

  function onBubble(lineId) {
    const seg = S.render.result?.segments?.find((s) => s.lineId === lineId);
    if (seg && ctx.player.isPlaying(playerKey()) && S.render.sig === sigOf(S.chat)) {
      ctx.player.seekMs(seg.startMs + 1);
      setActive(lineId, true);
      return;
    }
    openLineActions(lineId);
  }

  function setActive(lineId, scroll) {
    if (S.activeLineId === lineId) return;
    S.activeLineId = lineId;
    thread.querySelectorAll('.msg.is-speaking').forEach((n) => n.classList.remove('is-speaking'));
    castStrip.querySelectorAll('.cast-chip.is-speaking').forEach((n) => n.classList.remove('is-speaking'));
    if (!lineId) return;
    const node = thread.querySelector(`.msg[data-id="${CSS.escape(lineId)}"]`);
    if (node) {
      node.classList.add('is-speaking');
      if (scroll) node.scrollIntoView({ block: 'center', behavior: matchMedia('(prefers-reduced-motion: reduce)').matches ? 'auto' : 'smooth' });
    }
    const line = S.chat.lines.find((l) => l.id === lineId);
    if (line) castStrip.querySelector(`.cast-chip[data-id="${CSS.escape(line.castId)}"]`)?.classList.add('is-speaking');
  }

  ctx.on('player-time', ({ key, ms }) => {
    if (key !== playerKey() || !S.render.result?.segments) return;
    const seg = S.render.result.segments.find((s) => ms >= s.startMs && ms < s.endMs);
    if (seg) setActive(seg.lineId, true);
  });
  ctx.on('player-ended', ({ key }) => {
    if (key === playerKey()) setActive(null);
    if (S.lineKey && key === S.lineKey.key) { S.lineKey = null; setActive(null); }
  });
  ctx.on('player', (st) => {
    renderHead();
    // 한 줄 듣기도 그 말풍선을 강조하고 보이게
    if (S.lineKey && st?.current?.key === S.lineKey.key) {
      if (st.playing) setActive(S.lineKey.lineId, true);
    }
  });
  ctx.on('ai', () => renderHead());

  // ------------------------------------------------------------ 입력창
  const autosize = () => {
    input.style.height = 'auto';
    input.style.height = `${Math.min(input.scrollHeight, 160)}px`;
  };
  input.addEventListener('input', autosize);
  input.addEventListener('keydown', (e) => {
    if (e.key !== 'Enter') return;
    if (e.isComposing || e.keyCode === 229) return; // 한글 조합 중에는 보내지 않는다
    if (e.ctrlKey || e.metaKey) return; // 전역 단축키(전체 재생)
    if (e.shiftKey) return; // 줄바꿈
    e.preventDefault();
    addLineFromComposer();
  });
  sendBtn.addEventListener('click', () => addLineFromComposer());
  speakerBtn.addEventListener('click', () => openSpeakerPicker());
  autoPlayInput.addEventListener('change', () => { S.autoPlay = autoPlayInput.checked; lsSet(AUTOPLAY_KEY, S.autoPlay); });

  function addLineFromComposer() {
    const text = input.value.trim();
    if (!text) { input.focus(); return; }
    if (!castOf(S.speakerId)) { openAddCast(); return; }
    const line = { id: makeId('m'), castId: S.speakerId, text, pauseAfterMs: DEFAULT_PAUSE };
    S.chat.lines.push(line);
    input.value = '';
    autosize();
    touch();
    // 새 말풍선이 입력창·재생기 뒤에 숨지 않게(scroll-padding 이 고정 영역 높이를 뺀다)
    requestAnimationFrame(() => requestAnimationFrame(() => thread.querySelector(`.msg[data-id="${CSS.escape(line.id)}"]`)?.scrollIntoView({ block: 'nearest', behavior: 'smooth' })));
    if (S.autoPlay) playLine(line.id).catch(() => {});
    input.focus({ preventScroll: true });
  }

  async function playLine(lineId) {
    const line = S.chat.lines.find((l) => l.id === lineId);
    const c = line && castOf(line.castId);
    if (!line || !c) return;
    // 재생 키에 글·목소리·효과 서명을 넣는다 → 고친 대사는 새로 만든다
    const key = playKey(`line:${line.id}`, { text: line.text, voice: c.voice, spec: c.spec });
    S.lineKey = { key, lineId: line.id };
    try {
      await speak(ctx, { key, text: line.text, voice: c.voice, spec: c.spec, title: c.name, subtitle: line.text.slice(0, 40), owner: 'line' });
    } catch (err) { toastError(err); }
  }

  // ------------------------------------------------------------ 전체 재생 / 저장
  async function ensureRendered() {
    const lines = playableLines();
    if (!lines.length) throw new Error('먼저 대사를 넣어 주세요.');
    const sig = sigOf(S.chat);
    if (S.render.sig === sig && S.render.result) return S.render.result;
    const controller = new AbortController();
    S.rendering = controller;
    renderProgress.el.hidden = false;
    renderProgress.set(0, `목소리 만드는 중 0/${lines.length}`);
    renderHead();
    const chatId = S.chat.id;
    try {
      const cast = S.chat.cast.map((c) => ({ id: c.id, name: c.name, voice: c.voice, spec: normalizeSpec(c.spec) }));
      const result = await ctx.call('renderConversation',
        { cast, lines: lines.map((l) => ({ id: l.id, castId: l.castId, text: l.text, pauseAfterMs: Number(l.pauseAfterMs) || 0 })) },
        (p) => {
          const total = p?.total || lines.length;
          const done = Math.min(p?.done ?? 0, total);
          renderProgress.set(done / total, `목소리 만드는 중 ${done}/${total}`);
          if (p?.lineId && done < total) setActive(p.lineId, false);
        },
        { signal: controller.signal });
      if (!result?.url && !result?.blob) throw new Error('대화를 만들지 못했어요.');
      if (!result.url) result.url = URL.createObjectURL(result.blob);
      if (S.chat?.id !== chatId) return null;
      const old = S.render.result;
      S.render = { sig, result };
      if (old?.url && old.url !== result.url && !ctx.player.uses(old.url)) setTimeout(() => URL.revokeObjectURL(old.url), 1000);
      return result;
    } finally {
      S.rendering = null;
      renderProgress.el.hidden = true;
      setActive(null);
      renderHead();
    }
  }

  async function playAll() {
    if (S.rendering) { S.rendering.abort(); return; }
    if (ctx.player.current?.key === playerKey() && S.render.sig === sigOf(S.chat)) { ctx.player.toggle(); return; }
    try {
      const result = await ensureRendered();
      if (!result) return;
      await ctx.player.play({ url: result.url, title: S.chat.title, subtitle: `대사 ${playableLines().length}개 · 전체 재생`, owner: 'chat', key: playerKey() });
    } catch (err) {
      toastError(err);
    }
  }

  function openSaveSheet() {
    if (!S.chat) return;
    openExportSheet(ctx, {
      title: S.chat.title,
      getWav: async () => {
        const r = await ensureRendered();
        if (!r) return null;
        return r.blob || (await fetch(r.url)).blob();
      },
    });
  }

  // ------------------------------------------------------------ 출연진
  function addCastMember(choice) {
    const member = {
      id: makeId('p'),
      name: uniqueName(choice.name),
      emoji: choice.emoji, color: choice.color,
      templateId: choice.templateId,
      voiceName: choice.templateId ? undefined : choice.fullName || choice.name,
      voice: cloneJson(choice.voice), spec: normalizeSpec(choice.spec),
    };
    if (!member.templateId) delete member.templateId;
    if (!member.voiceName) delete member.voiceName;
    S.chat.cast.push(member);
    S.speakerId = member.id;
    touch();
    toast(`${member.name} 님이 들어왔어요.`, 'success');
    return member;
  }

  function uniqueName(name) {
    const base = String(name || '새 인물').trim().slice(0, 20) || '새 인물';
    const names = new Set(S.chat.cast.map((c) => c.name));
    if (!names.has(base)) return base;
    let i = 2;
    while (names.has(`${base}${i}`)) i += 1;
    return `${base}${i}`;
  }

  function openAddCast() {
    openVoicePicker(ctx, { title: '출연진 추가', subtitle: '목소리를 고르면 대화방에 들어와요.', pickLabel: '추가', onPick: addCastMember });
  }

  function openSpeakerPicker() {
    if (!S.chat.cast.length) { openAddCast(); return; }
    const list = h('div', { class: 'menu-list' });
    const sheet = openSheet({ title: '누가 말할까요?', size: 'sheet-sm', body: list });
    mount(list,
      S.chat.cast.map((c) => h('button', {
        type: 'button', class: `menu-item ${c.id === S.speakerId ? 'is-selected' : ''}`,
        onclick: () => { S.speakerId = c.id; sheet.close(); renderCast(); renderComposer(); input.focus(); },
      }, avatar(c, 'avatar-sm'), h('span', null, h('strong', null, c.name), h('small', null, voiceLabel(c.voice, c))))),
      h('button', { type: 'button', class: 'menu-item', onclick: () => { sheet.close(); openAddCast(); } },
        h('span', { class: 'avatar avatar-sm avatar-add', 'aria-hidden': 'true' }, '+'), h('span', null, h('strong', null, '출연진 추가'))));
  }

  function openCastEditor(castId) {
    const c = castOf(castId);
    if (!c) return;
    const draft = cloneJson(c);
    const nameIn = h('input', { class: 'input', type: 'text', value: draft.name, maxlength: '20', 'aria-label': '이름' });
    const emojiIn = h('input', { class: 'input emoji-input', type: 'text', value: draft.emoji, maxlength: '4', 'aria-label': '이모지' });
    const preview = h('div', { class: 'cast-preview' });
    const voiceInfo = h('div', { class: 'row-sub' });
    const paintPreview = () => {
      mount(preview, avatar(draft, 'avatar-lg'), h('div', null, h('strong', null, draft.name || '이름 없음'), voiceInfo));
      voiceInfo.textContent = `${voiceLabel(draft.voice, draft)} · ${specSummary(draft.spec)}`;
    };
    nameIn.addEventListener('input', () => { draft.name = nameIn.value; paintPreview(); });
    emojiIn.addEventListener('input', () => { draft.emoji = emojiIn.value || '🙂'; paintPreview(); });
    const emojiRow = h('div', { class: 'emoji-row' }, EMOJIS.slice(0, 16).map((em) => h('button', {
      type: 'button', class: 'emoji-pick', 'aria-label': `이모지 ${em}`, onclick: () => { draft.emoji = em; emojiIn.value = em; paintPreview(); },
    }, em)));
    const colorRow = swatchRow(sanitizeColor(draft.color), (col) => { draft.color = col; paintPreview(); });
    const specEd = createSpecEditor({ spec: draft.spec, mode: 'quick', presets: false, onChange: (s) => { draft.spec = s; paintPreview(); } });
    const testBtn = h('button', { type: 'button', class: 'btn btn-secondary' }, '▶ 시험 듣기');
    const changeVoiceBtn = h('button', { type: 'button', class: 'btn btn-secondary' }, '🔄 목소리 바꾸기');
    const removeBtn = h('button', { type: 'button', class: 'btn btn-danger-ghost' }, '출연진에서 빼기');
    const saveBtnE = h('button', { type: 'button', class: 'btn btn-primary' }, '저장');
    paintPreview();
    const sheet = openSheet({
      title: '출연진 편집',
      body: h('div', { class: 'stack' },
        preview,
        h('div', { class: 'form-grid-2' },
          h('label', { class: 'field' }, h('span', { class: 'field-label' }, '이름'), nameIn),
          h('label', { class: 'field' }, h('span', { class: 'field-label' }, '이모지'), emojiIn)),
        emojiRow, colorRow,
        h('div', { class: 'btn-row' }, testBtn, changeVoiceBtn),
        h('div', { class: 'field' }, h('span', { class: 'field-label' }, '이 인물만의 속도·음높이'), specEd.el),
        removeBtn),
      footer: [saveBtnE],
    });
    testBtn.addEventListener('click', () => withLoading(testBtn, async () => {
      try {
        const tpl = draft.templateId ? templateById(draft.templateId) : null;
        await speak(ctx, { key: `cast-test:${JSON.stringify([draft.voice, draft.spec])}`, text: tpl?.sample || `안녕하세요, 저는 ${draft.name || '새 인물'}이에요.`, voice: draft.voice, spec: draft.spec, title: draft.name, subtitle: '시험 듣기' });
      } catch (err) { toastError(err); }
    }));
    changeVoiceBtn.addEventListener('click', () => openVoicePicker(ctx, {
      title: `${draft.name}의 목소리 바꾸기`, pickLabel: '이걸로',
      onPick: (choice) => {
        draft.voice = cloneJson(choice.voice);
        draft.spec = normalizeSpec(choice.spec);
        draft.templateId = choice.templateId;
        draft.voiceName = choice.templateId ? undefined : choice.fullName || choice.name;
        if (!draft.templateId) delete draft.templateId;
        if (!draft.voiceName) delete draft.voiceName;
        specEd.set(draft.spec);
        paintPreview();
        toast('목소리를 바꿨어요. 저장을 눌러 주세요.');
      },
    }));
    saveBtnE.addEventListener('click', () => {
      const idx = S.chat.cast.findIndex((x) => x.id === castId);
      if (idx < 0) { sheet.close(); return; }
      draft.name = (draft.name || '').trim().slice(0, 20) || '이름 없음';
      draft.color = sanitizeColor(draft.color);
      const merged = { ...S.chat.cast[idx], ...draft, spec: normalizeSpec(draft.spec) };
      if (!draft.templateId) delete merged.templateId;
      if (!draft.voiceName) delete merged.voiceName;
      S.chat.cast[idx] = merged;
      sheet.close();
      touch();
    });
    removeBtn.addEventListener('click', async () => {
      const used = S.chat.lines.filter((l) => l.castId === castId).length;
      const ok = await confirmSheet({
        title: `${c.name} 님을 뺄까요?`,
        message: used ? `이 인물의 대사 ${used}개도 함께 지워져요.` : '대사가 없는 인물이에요.',
        okLabel: '빼기', danger: true,
      });
      if (!ok) return;
      const snapshot = cloneJson(S.chat);
      S.chat.cast = S.chat.cast.filter((x) => x.id !== castId);
      S.chat.lines = S.chat.lines.filter((l) => l.castId !== castId);
      if (S.speakerId === castId) S.speakerId = S.chat.cast[0]?.id || null;
      sheet.close();
      touch();
      toast(`${c.name} 님을 뺐어요.`, 'info', { duration: 5000, action: { label: '되돌리기', onClick: () => { restoreSnapshot(snapshot); } } });
    });
  }

  function restoreSnapshot(snapshot) {
    if (!snapshot || snapshot.id !== S.chat?.id) return;
    S.chat.cast = snapshot.cast;
    S.chat.lines = snapshot.lines;
    if (!castOf(S.speakerId)) S.speakerId = S.chat.cast[0]?.id || null;
    touch();
  }

  // ------------------------------------------------------------ 말풍선 동작
  function openLineActions(lineId) {
    const idx = S.chat.lines.findIndex((l) => l.id === lineId);
    if (idx < 0) return;
    const line = S.chat.lines[idx];
    const c = castOf(line.castId);
    // 꺼진 항목은 이유를 한 줄로 보여 준다
    const item = (emoji, label, fn, opts = {}) => h('button', {
      type: 'button', class: `menu-item ${opts.danger ? 'is-danger' : ''}`, disabled: Boolean(opts.disabled),
      onclick: () => { sheet.close(); fn(); },
    }, h('span', { class: 'menu-emoji', 'aria-hidden': 'true' }, emoji),
    h('span', null, h('strong', null, label), opts.disabled && opts.reason ? h('small', null, opts.reason) : null));
    const sheet = openSheet({
      title: `${c?.name || '알 수 없음'}의 대사`,
      size: 'sheet-sm',
      body: h('div', { class: 'stack' },
        h('blockquote', { class: 'line-quote' }, line.text),
        h('div', { class: 'menu-list' },
          item('▶', '듣기', () => playLine(lineId), { disabled: !c, reason: '말할 사람이 없는 대사예요. 화자를 바꿔 주세요.' }),
          item('✏️', '수정', () => openLineEditor(lineId)),
          item('🔄', '화자 바꾸기', () => openChangeSpeaker(lineId), { disabled: S.chat.cast.length < 2, reason: '출연진이 1명뿐이에요. 출연진을 더 추가해 주세요.' }),
          item('⬆️', '위로 올리기', () => moveLine(lineId, -1), { disabled: idx === 0, reason: '첫 번째 대사예요.' }),
          item('⬇️', '아래로 내리기', () => moveLine(lineId, 1), { disabled: idx === S.chat.lines.length - 1, reason: '마지막 대사예요.' }),
          item('🗑️', '삭제', () => deleteLine(lineId), { danger: true }))),
    });
  }

  function openLineEditor(lineId) {
    const line = S.chat.lines.find((l) => l.id === lineId);
    if (!line) return;
    const ta = h('textarea', { class: 'input textarea', rows: '4', maxlength: '1000', value: line.text, 'aria-label': '대사' });
    const pause = h('input', { type: 'range', min: '0', max: '3000', step: '50', value: String(line.pauseAfterMs ?? DEFAULT_PAUSE), 'aria-label': '다음 대사까지 쉼' });
    const pauseOut = h('output', { class: 'slider-value' });
    const paint = () => {
      pauseOut.textContent = `${(Number(pause.value) / 1000).toFixed(2)}초`;
      pause.style.setProperty('--fill', `${(Number(pause.value) / 3000) * 100}%`);
    };
    pause.addEventListener('input', paint);
    paint();
    const ok = h('button', { type: 'button', class: 'btn btn-primary' }, '저장');
    const sheet = openSheet({
      title: '대사 수정',
      size: 'sheet-sm',
      body: h('div', { class: 'stack' }, ta,
        h('div', { class: 'slider-field' }, h('div', { class: 'slider-head' }, h('span', null, '다음 대사까지 쉼'), pauseOut), pause)),
      footer: [ok],
    });
    requestAnimationFrame(() => ta.focus());
    ok.addEventListener('click', () => {
      const text = ta.value.trim();
      if (!text) { toast('대사를 비울 수 없어요. 지우려면 삭제를 눌러 주세요.'); return; }
      line.text = text;
      line.pauseAfterMs = Number(pause.value);
      sheet.close();
      touch();
    });
  }

  function openChangeSpeaker(lineId) {
    const line = S.chat.lines.find((l) => l.id === lineId);
    if (!line) return;
    const sheet = openSheet({
      title: '누구의 대사로 바꿀까요?',
      size: 'sheet-sm',
      body: h('div', { class: 'menu-list' }, S.chat.cast.map((c) => h('button', {
        type: 'button', class: `menu-item ${c.id === line.castId ? 'is-selected' : ''}`,
        onclick: () => { line.castId = c.id; sheet.close(); touch(); },
      }, avatar(c, 'avatar-sm'), h('span', null, h('strong', null, c.name))))),
    });
  }

  function moveLine(lineId, dir) {
    const idx = S.chat.lines.findIndex((l) => l.id === lineId);
    const to = idx + dir;
    if (idx < 0 || to < 0 || to >= S.chat.lines.length) return;
    const [line] = S.chat.lines.splice(idx, 1);
    S.chat.lines.splice(to, 0, line);
    touch();
  }

  function deleteLine(lineId) {
    const idx = S.chat.lines.findIndex((l) => l.id === lineId);
    if (idx < 0) return;
    const [line] = S.chat.lines.splice(idx, 1);
    const chatId = S.chat.id;
    touch();
    toast('대사를 지웠어요.', 'info', {
      duration: 5000,
      action: {
        label: '되돌리기',
        onClick: () => {
          if (S.chat?.id !== chatId) return;
          S.chat.lines.splice(Math.min(idx, S.chat.lines.length), 0, line);
          touch();
        },
      },
    });
  }

  // ------------------------------------------------------------ 대본 붙여넣기
  function parseScript(raw) {
    const rows = String(raw || '').split(/\r?\n/);
    const out = [];
    const re = /^\s*([^:：\n]{1,20}?)\s*[:：]\s*(.+)$/;
    for (const row of rows) {
      const t = row.trim();
      if (!t) continue;
      const m = t.match(re);
      if (m && !/^\d+$/.test(m[1].trim()) && m[2].trim()) {
        out.push({ speaker: m[1].trim().replace(/^[[(]|[\])]$/g, ''), text: m[2].trim() });
      } else {
        // ‘이름:’ 이 없는 줄은 앞 사람 대사에 몰래 붙이지 않고 나레이션으로 넣는다(적용 전에 알려 줌)
        out.push({ speaker: NARRATOR, text: t, unnamed: true });
      }
    }
    return out;
  }

  /** 이름 목록 → 출연진(기존 이름은 재사용, 새 이름은 기본 템플릿 자동 배정) */
  function ensureCast(names, hints = {}) {
    const created = [];
    let alt = S.chat.cast.length % 2; // 0 → 여성부터
    const map = new Map();
    for (const name of names) {
      const key = name.trim();
      const existing = S.chat.cast.find((c) => c.name.trim().toLowerCase() === key.toLowerCase());
      if (existing) { map.set(key, existing.id); continue; }
      const hint = hints[key] || {};
      const guess = guessFromName(key);
      let gender = normGender(hint.gender) || guess.gender;
      if (!gender) { gender = alt % 2 === 0 ? 'female' : 'male'; alt += 1; }
      const age = ageBucket(hint.age) || guess.age;
      const tpl = pickTemplate({ gender, age, usedIds: S.chat.cast.map((c) => c.templateId).filter(Boolean) });
      if (!tpl) continue;
      const member = castFromTemplate(tpl, key.slice(0, 20));
      S.chat.cast.push(member);
      created.push(member);
      map.set(key, member.id);
    }
    return { map, created };
  }

  /** 대사를 크게 바꾸기 전 스냅샷 → 토스트 ‘되돌리기’ */
  function applyWithUndo(mutate, message) {
    const snapshot = cloneJson({ id: S.chat.id, cast: S.chat.cast, lines: S.chat.lines });
    const speaker = S.speakerId;
    const r = mutate();
    if (!castOf(S.speakerId)) S.speakerId = S.chat.cast[0]?.id || null;
    touch();
    toast(typeof message === 'function' ? message(r) : message, 'success', {
      duration: 8000,
      action: { label: '되돌리기', onClick: () => { restoreSnapshot(snapshot); S.speakerId = castOf(speaker) ? speaker : S.speakerId; renderAll(); toast('되돌렸어요.'); } },
    });
  }

  /** ‘지금 대사 바꾸기’ 확인: 기존 대사가 있으면 몇 개가 바뀌는지 묻는다 */
  async function confirmReplace(nextCount) {
    const now = S.chat.lines.length;
    if (!now) return true;
    return confirmSheet({
      title: `대사 ${now}개가 바뀝니다`,
      message: `지금 대사 ${now}개를 지우고 새 대사 ${nextCount}개로 바꿔요. 바꾼 뒤 8초 동안 ‘되돌리기’로 돌아올 수 있어요.`,
      okLabel: '바꾸기', danger: true,
    });
  }

  function openPaste() {
    const ta = h('textarea', {
      class: 'input textarea mono', rows: '8',
      placeholder: '민지: 오늘 뭐 먹을까?\n준호 : 떡볶이 어때?\n민지：좋아, 매운 걸로!',
      'aria-label': '대본',
    });
    const info = h('p', { class: 'muted small', 'aria-live': 'polite' }, '‘이름: 대사’ 형식으로 한 줄에 하나씩 넣어 주세요.');
    let mode = 'append';
    const modeChips = chipGroup({
      label: '넣는 방법', value: mode, small: true,
      options: [{ id: 'append', label: '뒤에 이어 붙이기' }, { id: 'replace', label: '지금 대사 바꾸기' }],
      onChange: (v) => { mode = v; },
    });
    const ok = h('button', { type: 'button', class: 'btn btn-primary', disabled: true }, '적용');
    const update = () => {
      const parsed = parseScript(ta.value);
      const names = [...new Set(parsed.map((p) => p.speaker))];
      const fresh = names.filter((n) => !S.chat.cast.some((c) => c.name.trim().toLowerCase() === n.toLowerCase()));
      const unnamed = parsed.filter((p) => p.unnamed).length;
      ok.disabled = !parsed.length;
      info.textContent = parsed.length
        ? `대사 ${parsed.length}줄 · 인물 ${names.length}명${fresh.length ? ` (새 인물: ${fresh.join(', ')} — 목소리 자동 배정)` : ''}${unnamed ? ` · ⚠️ ‘이름:’이 없는 줄 ${unnamed}개는 ‘${NARRATOR}’으로 넣어요` : ''}`
        : '‘이름: 대사’ 형식으로 한 줄에 하나씩 넣어 주세요.';
      info.classList.toggle('is-warn', unnamed > 0);
    };
    ta.addEventListener('input', update);
    const sheet = openSheet({
      title: '📋 대본 붙여넣기',
      subtitle: '이름이 같으면 기존 출연진을 쓰고, 새 이름은 목소리를 자동으로 골라요.',
      body: h('div', { class: 'stack' }, ta, info, modeChips.el),
      footer: [ok],
    });
    requestAnimationFrame(() => ta.focus());
    ok.addEventListener('click', async () => {
      const parsed = parseScript(ta.value);
      if (!parsed.length) return;
      if (mode === 'replace' && !(await confirmReplace(parsed.length))) return;
      sheet.close();
      applyWithUndo(() => {
        const { map, created } = ensureCast([...new Set(parsed.map((p) => p.speaker))]);
        const lines = parsed.filter((p) => map.has(p.speaker)).map((p) => ({ id: makeId('m'), castId: map.get(p.speaker), text: p.text.slice(0, 1000), pauseAfterMs: DEFAULT_PAUSE }));
        if (mode === 'replace') S.chat.lines = lines;
        else S.chat.lines.push(...lines);
        return { count: lines.length, made: created.length };
      }, ({ count, made }) => `대사 ${count}줄을 ${mode === 'replace' ? '바꿔 넣었어요' : '넣었어요'}.${made ? ` 새 출연진 ${made}명은 목소리를 자동으로 골랐어요.` : ''}`);
    });
  }

  // ------------------------------------------------------------ AI 대본 쓰기
  function openAiScript() {
    if (!ctx.has('ai.writeScript')) { ctx.notReadyToast('AI 대본 쓰기'); return; }
    const topic = h('input', { class: 'input', type: 'text', maxlength: '200', placeholder: '예: 비 오는 날 우산을 같이 쓰게 된 두 친구', 'aria-label': '주제', autofocus: true });
    let mood = '따뜻하게';
    const moodChips = chipGroup({
      label: '분위기', value: mood, small: true,
      options: ['따뜻하게', '웃기게', '설레게', '진지하게', '긴장감 있게', '슬프게', '신나게'].map((m) => ({ id: m, label: m })),
      onChange: (v) => { mood = v; },
    });
    const count = h('input', { type: 'range', min: '4', max: '30', step: '1', value: '10', 'aria-label': '대사 수' });
    const countOut = h('output', { class: 'slider-value' }, '10줄');
    const paintCount = () => { countOut.textContent = `${count.value}줄`; count.style.setProperty('--fill', `${((count.value - 4) / 26) * 100}%`); };
    count.addEventListener('input', paintCount);
    paintCount();
    let castMode = S.chat.cast.length ? 'current' : 'ai';
    const castChips = chipGroup({
      label: '출연진', value: castMode, small: true,
      options: [
        { id: 'current', label: `지금 출연진 (${S.chat.cast.length}명)` },
        { id: 'ai', label: 'AI 가 인물 제안' },
      ],
      onChange: (v) => { castMode = v; },
    });
    const contInput = h('input', { type: 'checkbox', checked: false, disabled: !S.chat.lines.length });
    const resultBox = h('div', { class: 'ai-result' });
    const goBtn = h('button', { type: 'button', class: 'btn btn-primary' }, '✨ 대본 만들기');
    const addBtn = h('button', { type: 'button', class: 'btn btn-secondary', hidden: true }, '뒤에 추가');
    const replaceBtn = h('button', { type: 'button', class: 'btn btn-primary', hidden: true }, '지금 대사 바꾸기');
    let controller = null;
    let result = null;
    // 만든 뒤에는 조건 입력을 접고 결과를 위로 올린다
    const form = h('div', { class: 'stack ai-form' },
      h('label', { class: 'field' }, h('span', { class: 'field-label' }, '주제'), topic),
      h('div', { class: 'field' }, h('span', { class: 'field-label' }, '분위기'), moodChips.el),
      h('div', { class: 'slider-field' }, h('div', { class: 'slider-head' }, h('span', null, '대사 수'), countOut), count),
      h('div', { class: 'field' }, h('span', { class: 'field-label' }, '출연진'), castChips.el),
      h('label', { class: 'check-inline' }, contInput, h('span', null, '지금 대화에 이어서 쓰기')));
    const formToggle = h('button', { type: 'button', class: 'disclosure ai-form-toggle', hidden: true, 'aria-expanded': 'false' },
      h('span', { class: 'disclosure-icon', 'aria-hidden': 'true' }, '📝'),
      h('span', { class: 'disclosure-text' }, h('strong', null, '조건 바꾸기'), h('small', { class: 'disclosure-sub' }, '')),
      h('span', { class: 'chev', 'aria-hidden': 'true' }, '▾'));
    const setFormOpen = (open) => {
      form.hidden = !open;
      formToggle.setAttribute('aria-expanded', String(open));
      formToggle.querySelector('.chev').textContent = open ? '▴' : '▾';
    };
    formToggle.addEventListener('click', () => setFormOpen(form.hidden));
    const sheet = openSheet({
      title: '✨ AI 대본 쓰기',
      subtitle: `지금은 ‘${ctx.aiActiveLabel()}’(으)로 써요. 인터넷이나 키가 없어도 간단 초안은 늘 만들어져요.`,
      size: 'sheet-lg',
      body: h('div', { class: 'stack' }, resultBox, formToggle, form),
      footer: [goBtn, addBtn, replaceBtn],
      onClose: () => controller?.abort(),
    });

    goBtn.addEventListener('click', async () => {
      if (!topic.value.trim()) { toast('주제를 적어 주세요.'); topic.focus(); return; }
      controller = new AbortController();
      mount(resultBox, h('div', { class: 'notice' }, h('span', { class: 'spinner', 'aria-hidden': 'true' }), ` 대본을 쓰는 중이에요… (${ctx.aiActiveLabel()})`));
      addBtn.hidden = true; replaceBtn.hidden = true;
      await withLoading(goBtn, async () => {
        try {
          const useCurrent = castMode === 'current' && S.chat.cast.length;
          const req = {
            topic: topic.value.trim(),
            mood,
            count: Number(count.value),
            cast: useCurrent ? S.chat.cast.map((c) => ({ id: c.id, name: c.name, persona: templateById(c.templateId)?.description || '' })) : [],
          };
          if (contInput.checked) {
            const m = castMap();
            req.continueFrom = S.chat.lines.slice(-12).map((l) => ({ castName: m.get(l.castId)?.name || '', text: l.text }));
          }
          result = await ctx.call('ai.writeScript', req, { signal: controller.signal });
          if (!result || !Array.isArray(result.lines) || !result.lines.length) throw new Error('대본을 받지 못했어요. 다시 시도해 주세요.');
          renderAiPreview();
          formToggle.hidden = false;
          formToggle.querySelector('.disclosure-sub').textContent = `${topic.value.trim()} · ${mood} · ${count.value}줄`;
          setFormOpen(false);
          goBtn.textContent = '🔁 다시 만들기';
          goBtn.className = 'btn btn-ghost';
          sheet.body.scrollTop = 0;
        } catch (err) {
          mount(resultBox, h('div', { class: 'notice notice-error' }, errMsg(err)));
        }
      }, '쓰는 중…');
    });

    function renderAiPreview() {
      const proposed = Array.isArray(result.cast) ? result.cast : [];
      const castRows = proposed.map((p) => {
        const existing = S.chat.cast.find((c) => c.name === p.name);
        const tpl = existing ? null : pickTemplate({ gender: normGender(p.gender), age: ageBucket(p.age) });
        return h('li', null, h('strong', null, p.name), ` — ${[p.persona, existing ? '기존 출연진' : tpl ? `목소리: ${tpl.name}` : ''].filter(Boolean).join(' · ')}`);
      });
      mount(resultBox,
        aiServedInfo(result),
        proposed.length ? h('div', { class: 'ai-cast' }, h('p', { class: 'field-label' }, 'AI 가 제안한 인물'), h('ul', { class: 'plain-list' }, castRows)) : null,
        h('ol', { class: 'ai-lines' }, result.lines.map((l) => h('li', null, h('strong', null, `${l.castName}: `), l.text))));
      addBtn.hidden = false;
      replaceBtn.hidden = false;
    }

    const apply = async (mode) => {
      if (!result) return;
      if (mode === 'replace' && !(await confirmReplace(result.lines.length))) return;
      sheet.close();
      applyWithUndo(() => {
        const hints = {};
        for (const p of result.cast || []) hints[String(p.name).trim()] = p;
        const names = [...new Set(result.lines.map((l) => String(l.castName || NARRATOR).trim()))];
        const { map, created } = ensureCast(names, hints);
        const lines = result.lines.map((l) => ({ id: makeId('m'), castId: map.get(String(l.castName || NARRATOR).trim()), text: String(l.text || '').slice(0, 1000), pauseAfterMs: DEFAULT_PAUSE }))
          .filter((l) => l.castId && l.text.trim());
        if (mode === 'replace') S.chat.lines = lines; else S.chat.lines.push(...lines);
        return { count: lines.length, made: created.length };
      }, ({ count, made }) => `AI 대본 ${count}줄을 ${mode === 'replace' ? '바꿔 넣었어요' : '넣었어요'}.${made ? ` 새 출연진 ${made}명` : ''}`);
    };
    addBtn.addEventListener('click', () => apply('append'));
    replaceBtn.addEventListener('click', () => apply('replace'));
  }

  // ------------------------------------------------------------ 여러 대화방
  function newChatObject(title = '새 대화방') {
    const f = pickTemplate({ gender: 'female', age: '20s' });
    const m = pickTemplate({ gender: 'male', age: '20s', usedIds: f ? [f.id] : [] });
    const cast = [f, m].filter(Boolean).map((t) => castFromTemplate(t));
    return { id: makeId('chat'), title, cast, lines: [], updatedAt: Date.now(), isDraft: true };
  }

  async function loadChats() {
    try {
      S.chats = (await ctx.store.list('chats')) || [];
    } catch (err) {
      toastError(err, '대화방을 불러오지 못했어요: ');
      S.chats = [];
    }
    S.chats = S.chats.filter((c) => c && c.id && Array.isArray(c.cast) && Array.isArray(c.lines));
    return S.chats;
  }

  async function putChat(chat) {
    await ctx.store.put('chats', cloneJson(chat));
    const i = S.chats.findIndex((c) => c.id === chat.id);
    if (i >= 0) S.chats[i] = chat; else S.chats.push(chat);
    ctx.emit('chats-changed');
  }

  function openChat(chat) {
    persist.flush();
    if (S.chat?.id !== chat.id && ctx.player.current?.owner === 'chat') ctx.player.stop(true);
    if (S.chat?.id !== chat.id) {
      S.render = { sig: null, result: null };
      S.activeLineId = null;
      S.speakerId = chat.cast[0]?.id || null;
    }
    S.chat = chat;
    if (!castOf(S.speakerId)) S.speakerId = chat.cast[0]?.id || null;
    lsSet(CURRENT_KEY, chat.id);
    setSaveState('saved');
    renderAll();
  }

  const go = (chat) => { location.hash = `#chat/${encodeURIComponent(chat.id)}`; };

  function copyDemo(demo) {
    const chat = cloneJson(demo);
    chat.id = makeId('chat');
    chat.updatedAt = Date.now();
    chat.cast = (chat.cast || []).map((c) => ({ ...c, spec: normalizeSpec(c.spec) }));
    chat.lines = (chat.lines || []).map((l) => ({ ...l, pauseAfterMs: Number(l.pauseAfterMs) || DEFAULT_PAUSE }));
    return chat;
  }

  async function newChat(chat = newChatObject()) {
    if (chat.isDraft) {
      // 빈 새 대화방은 첫 대사를 넣을 때 저장한다
      S.chats = S.chats.filter((c) => c.id !== chat.id);
      S.chats.push(chat);
    } else {
      try { await putChat(chat); } catch (err) { toastError(err); return null; }
    }
    go(chat);
    return chat;
  }

  async function renameChat(chat = S.chat) {
    const name = await promptSheet({ title: '대화방 이름', value: chat.title, maxLength: 40 });
    if (!name) return;
    chat.title = name;
    chat.updatedAt = Date.now();
    if (chat === S.chat) touch(); else { await putChat(chat); renderList(); }
  }

  /** 빈 새 대화방(저장 안 된 초안)에서 나가면 목록에서도 지운다 */
  function dropDraft() {
    if (S.chat?.isDraft && !S.chat.lines.length) {
      const id = S.chat.id;
      S.chats = S.chats.filter((c) => c.id !== id);
      S.chat = null;
      if (lsGet(CURRENT_KEY, null) === id) lsSet(CURRENT_KEY, null);
    }
  }

  async function duplicateChat(chat = S.chat) {
    const copy = cloneJson(chat);
    copy.id = makeId('chat');
    copy.title = `${chat.title} (복사본)`;
    copy.updatedAt = Date.now();
    try { await putChat(copy); go(copy); toast('대화방을 복제했어요.', 'success'); } catch (err) { toastError(err); }
  }

  async function deleteChat(chat = S.chat) {
    if (chat.isDraft && !chat.lines.length) {
      S.chats = S.chats.filter((c) => c.id !== chat.id);
      if (S.chat?.id === chat.id) S.chat = null;
      if (location.hash.startsWith('#chat/')) location.hash = '#chat';
      return true;
    }
    const ok = await confirmSheet({ title: '대화방을 지울까요?', message: `‘${chat.title}’ 대화방과 대사가 모두 지워져요. 되돌릴 수 없어요.`, okLabel: '지우기', danger: true });
    if (!ok) return false;
    try {
      await ctx.store.remove('chats', chat.id);
      S.chats = S.chats.filter((c) => c.id !== chat.id);
      if (S.chat?.id === chat.id) {
        if (ctx.player.current?.owner === 'chat') ctx.player.stop(true);
        S.chat = null;
        if (location.hash.startsWith('#chat/')) location.hash = '#chat';
      }
      ctx.emit('chats-changed');
      renderList();
      toast('대화방을 지웠어요.');
      return true;
    } catch (err) { toastError(err); return false; }
  }

  function lastLineText(c) {
    const last = c.lines[c.lines.length - 1];
    if (!last) return '아직 대사가 없어요';
    const who = c.cast.find((p) => p.id === last.castId)?.name;
    return `${who ? `${who}: ` : ''}${last.text}`;
  }

  function chatCard(c) {
    const menu = h('button', { type: 'button', class: 'icon-btn', 'aria-label': `${c.title} 메뉴` }, '⋯');
    menu.addEventListener('click', (e) => {
      e.stopPropagation();
      const s2 = openSheet({
        title: c.title, size: 'sheet-sm',
        body: h('div', { class: 'menu-list' },
          h('button', { type: 'button', class: 'menu-item', onclick: () => { s2.close(); renameChat(c); } }, h('span', { class: 'menu-emoji' }, '✏️'), h('strong', null, '이름 바꾸기')),
          h('button', { type: 'button', class: 'menu-item', onclick: () => { s2.close(); duplicateChat(c); } }, h('span', { class: 'menu-emoji' }, '📑'), h('strong', null, '복제')),
          h('button', { type: 'button', class: 'menu-item is-danger', onclick: () => { s2.close(); deleteChat(c); } }, h('span', { class: 'menu-emoji' }, '🗑️'), h('strong', null, '삭제'))),
      });
    });
    // 카드 = 링크 + 메뉴 버튼(나란히). 버튼 안에 버튼을 넣지 않는다
    return h('div', { class: 'chat-card' },
      h('a', { class: 'chat-card-link', href: `#chat/${encodeURIComponent(c.id)}` },
        h('div', { class: 'avatar-stack' }, c.cast.slice(0, 3).map((p) => avatar(p))),
        h('div', { class: 'row-main' },
          h('div', { class: 'row-title' }, c.title || '제목 없음'),
          h('div', { class: 'row-sub clamp-1' }, lastLineText(c)),
          h('div', { class: 'row-meta' }, `출연 ${c.cast.length}명 · 대사 ${c.lines.length}개 · ${formatDate(c.updatedAt)}`))),
      menu);
  }

  function renderList() {
    const sorted = [...S.chats].sort((a, b) => (b.updatedAt || 0) - (a.updatedAt || 0));
    mount(listBody, sorted.length ? sorted.map(chatCard)
      : emptyState('💬', '아직 대화방이 없어요', '아래 ‘새 대화방 만들기’를 누르거나 데모 대화를 불러와 보세요.'));
    mount(demoBody, demoList());
  }

  function demoList(onDone) {
    if (!data.demoChats.length) return h('p', { class: 'muted small' }, '데모 대화를 불러오지 못했어요.');
    return h('div', { class: 'demo-row' }, data.demoChats.map((d) => h('button', {
      type: 'button', class: 'demo-card',
      onclick: async () => {
        const chat = copyDemo(d);
        onDone?.();
        if (await newChat(chat)) toast(`‘${d.title}’ 데모를 불러왔어요.`, 'success');
      },
    },
    h('div', { class: 'avatar-stack' }, (d.cast || []).slice(0, 3).map((p) => avatar(p, 'avatar-sm'))),
    h('strong', { class: 'demo-title' }, d.title),
    h('small', null, `출연 ${(d.cast || []).length}명 · 대사 ${(d.lines || []).length}개`))));
  }

  function openDemoPicker() {
    const sheet = openSheet({ title: '🎬 데모 대화 불러오기', subtitle: '복사본으로 열려서 마음대로 고쳐도 돼요.', body: demoList(() => sheet.close()) });
  }

  moreBtn.addEventListener('click', () => {
    if (!S.chat) return;
    const item = (emoji, label, fn, danger) => h('button', { type: 'button', class: `menu-item ${danger ? 'is-danger' : ''}`, onclick: () => { sheet.close(); fn(); } },
      h('span', { class: 'menu-emoji', 'aria-hidden': 'true' }, emoji), h('strong', null, label));
    const sheet = openSheet({
      title: S.chat.title, size: 'sheet-sm',
      body: h('div', { class: 'menu-list' },
        item('✏️', '이름 바꾸기', () => renameChat()),
        item('📑', '복제', () => duplicateChat()),
        item('🗑️', '이 대화방 삭제', () => deleteChat(), true)),
    });
  });
  titleBtn.addEventListener('click', () => renameChat());

  /** 다른 화면(목소리 상세)에서 출연진으로 넣기. chatId 가 없으면 새 대화방 */
  async function addChoiceToChat(chatId, choice) {
    await loadChats();
    let chat = chatId ? S.chats.find((c) => c.id === chatId) : null;
    if (!chat) {
      chat = { id: makeId('chat'), title: `${choice.name}의 대화방`, cast: [], lines: [], updatedAt: Date.now() };
    }
    const prev = S.chat;
    S.chat = chat;
    const member = {
      id: makeId('p'), name: uniqueName(choice.name), emoji: choice.emoji, color: choice.color,
      templateId: choice.templateId, voiceName: choice.templateId ? undefined : choice.fullName || choice.name,
      voice: cloneJson(choice.voice), spec: normalizeSpec(choice.spec),
    };
    if (!member.templateId) delete member.templateId;
    if (!member.voiceName) delete member.voiceName;
    chat.cast.push(member);
    chat.updatedAt = Date.now();
    S.chat = prev;
    if (prev?.id === chat.id) { S.speakerId = member.id; renderAll(); }
    delete chat.isDraft;
    await putChat(chat);
    if (prev?.id !== chat.id) S.speakerId = null;
    return chat;
  }

  // ------------------------------------------------------------ 시작
  async function init() {
    await loadChats();
    if (!S.chats.length && !lsGet(SEEDED_KEY, false) && data.demoChats.length) {
      const first = copyDemo(data.demoChats[0]);
      try { await putChat(first); } catch { S.chats.push(first); }
      lsSet(SEEDED_KEY, true);
    }
    renderList();
  }

  async function showRoom(id) {
    persist.flush();
    if (!S.chats.some((c) => c.id === id)) await loadChats();
    const chat = S.chats.find((c) => c.id === id);
    if (!chat) {
      toast('대화방을 찾지 못했어요.', 'error');
      location.replace('#chat');
      return false;
    }
    const isNew = S.chat?.id !== chat.id;
    openChat(chat);
    return isNew;
  }

  window.addEventListener('pagehide', () => persist.flush());
  document.addEventListener('visibilitychange', () => { if (document.visibilityState === 'hidden') persist.flush(); });
  ctx.on('chats-changed', () => { /* 목록은 보일 때 다시 그림 */ });

  return {
    init,
    async showList() { persist.flush(); dropDraft(); await loadChats(); renderList(); },
    hideRoom() { persist.flush(); dropDraft(); },
    showRoom,
    playAll() { if (S.chat && location.hash.startsWith('#chat/')) playAll(); },
    newChat,
    addChoiceToChat,
    get chats() { return S.chats; },
    get current() { return S.chat; },
    loadChats,
    deleteChat,
    duplicateChat,
    renameChat,
    openSaveFor: async (chat) => { await showRoom(chat.id); openSaveSheet(); },
  };
}
