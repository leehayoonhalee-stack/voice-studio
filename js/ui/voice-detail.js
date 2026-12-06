// 목소리 상세 (#voice/<템플릿 id> 또는 #voice/my:<내 목소리 id>)
import {
  h, mount, openSheet, confirmSheet, promptSheet, toast, toastError, normalizeSpec, cloneJson, makeId,
  avatar, formatDate, sanitizeColor, EMOJIS, GENDER_LABEL, AGE_LABEL, swatchRow,
} from './util.js';
import { templateById, categoryById, ageName, voiceRefOf, myVoiceKind } from './data.js';
import { screenHead, screenFoot, portrait, roundAction } from './layout.js';
import { speak } from './voice-common.js';
import { createSpecEditor, specSummary } from './spec-editor.js';
import { favs, scheduleVoiceDelete } from './voices.js';
import { choiceFromTemplate, choiceFromMine } from './voice-picker.js';

const TEST_LINE = '안녕하세요. 제 목소리, 마음에 드세요?';

export function createVoiceDetail(ctx, el) {
  const S = { kind: null, tpl: null, voice: null, spec: null, open: false };
  const head = screenHead(ctx, { title: '목소리', back: '#voices' });
  const body = h('div', { class: 'screen-body detail' });
  const primary = h('button', { type: 'button', class: 'btn btn-primary btn-xl btn-block' }, '🎧 이 목소리로 읽기');
  mount(el, h('div', { class: 'sticky-top' }, head.el), body, screenFoot(primary));

  const person = () => (S.kind === 'tpl' ? S.tpl : S.voice);
  const choice = () => {
    const c = S.kind === 'tpl' ? choiceFromTemplate(S.tpl) : choiceFromMine(S.voice);
    c.spec = normalizeSpec(S.spec);
    return c;
  };

  primary.addEventListener('click', () => {
    if (!person()) return;
    ctx.setReadChoice(choice());
    location.hash = '#read';
  });

  async function playSample() {
    const p = person();
    const c = choice();
    try {
      await speak(ctx, {
        key: `detail:${S.kind}:${p.id}:${JSON.stringify(c.spec)}`,
        text: (S.kind === 'tpl' && S.tpl.sample) || TEST_LINE,
        voice: c.voice, spec: c.spec, title: p.name, subtitle: '샘플 듣기',
      });
    } catch (err) { toastError(err); }
  }

  async function addToChat() {
    let chats = [];
    try { chats = await ctx.chat.loadChats(); } catch { chats = []; }
    const sorted = [...chats].sort((a, b) => (b.updatedAt || 0) - (a.updatedAt || 0)).slice(0, 6);
    const doAdd = async (id) => {
      sheet.close();
      try {
        const chat = await ctx.chat.addChoiceToChat(id, choice());
        toast(`‘${chat.title}’에 넣었어요.`, 'success', { duration: 5000, action: { label: '대화방 열기', onClick: () => { location.hash = `#chat/${encodeURIComponent(chat.id)}`; } } });
      } catch (err) { toastError(err); }
    };
    const sheet = openSheet({
      title: '어느 대화방에 넣을까요?', size: 'sheet-sm',
      body: h('div', { class: 'menu-list' },
        h('button', { type: 'button', class: 'menu-item', onclick: () => doAdd(null) },
          h('span', { class: 'menu-emoji', 'aria-hidden': 'true' }, '➕'), h('span', null, h('strong', null, '새 대화방 만들기'))),
        sorted.map((c) => h('button', { type: 'button', class: 'menu-item', onclick: () => doAdd(c.id) },
          h('span', { class: 'avatar-stack' }, c.cast.slice(0, 2).map((p) => avatar(p, 'avatar-sm'))),
          h('span', null, h('strong', null, c.title), h('small', null, `출연 ${c.cast.length}명 · ${formatDate(c.updatedAt)}`))))),
    });
  }

  async function copyToMine() {
    const t = S.tpl;
    const name = await promptSheet({ title: '내 목소리로 저장', label: '이름', value: `${t.name} (내 버전)`, maxLength: 30 });
    if (!name) return;
    const v = {
      id: makeId('v'), name, engine: 'supertonic', gender: t.gender, age: t.age, emoji: t.emoji, color: t.color,
      description: `${t.name} 기반 조합`, createdAt: Date.now(),
      data: { style: t.voice?.style || 'F1', mix: t.voice?.mix ? { ...t.voice.mix } : undefined, templateId: t.id }, spec: normalizeSpec(S.spec),
    };
    try {
      await ctx.call('voices.save', v);
      ctx.emit('voices-changed');
      toast('내 목소리에 저장했어요.', 'success', { action: { label: '보기', onClick: () => { location.hash = `#voice/${encodeURIComponent(`my:${v.id}`)}`; } } });
    } catch (err) { toastError(err); }
  }

  function editMine() {
    const v = S.voice;
    const draft = { name: v.name || '', emoji: v.emoji || '🎙️', color: v.color || '#E5DBFF', gender: v.gender || 'neutral', age: v.age || '30s' };
    const nameIn = h('input', { class: 'input', type: 'text', value: draft.name, maxlength: '30', 'aria-label': '이름' });
    nameIn.addEventListener('input', () => { draft.name = nameIn.value; });
    const emojiIn = h('input', { class: 'input emoji-input', type: 'text', value: draft.emoji, maxlength: '4', 'aria-label': '이모지' });
    emojiIn.addEventListener('input', () => { draft.emoji = emojiIn.value || '🎙️'; });
    const sel = (opts, val, key) => {
      const s = h('select', { class: 'input', value: val }, Object.entries(opts).map(([id, label]) => h('option', { value: id }, label)));
      s.addEventListener('change', () => { draft[key] = s.value; });
      return s;
    };
    const specEd = createSpecEditor({ spec: S.spec, mode: 'all' });
    const ok = h('button', { type: 'button', class: 'btn btn-primary btn-xl btn-block' }, '저장');
    const sheet = openSheet({
      title: '내 목소리 수정',
      size: 'sheet-lg',
      body: h('div', { class: 'stack' },
        h('div', { class: 'form-grid-2' },
          h('label', { class: 'field' }, h('span', { class: 'field-label' }, '이름'), nameIn),
          h('label', { class: 'field' }, h('span', { class: 'field-label' }, '이모지'), emojiIn)),
        h('div', { class: 'emoji-row' }, EMOJIS.slice(0, 16).map((em) => h('button', { type: 'button', class: 'emoji-pick', 'aria-label': `이모지 ${em}`, onclick: () => { draft.emoji = em; emojiIn.value = em; } }, em))),
        swatchRow(draft.color, (col) => { draft.color = col; }),
        h('div', { class: 'form-grid-2' },
          h('label', { class: 'field' }, h('span', { class: 'field-label' }, '성별'), sel(GENDER_LABEL, draft.gender, 'gender')),
          h('label', { class: 'field' }, h('span', { class: 'field-label' }, '나이대'), sel(AGE_LABEL, draft.age, 'age'))),
        h('div', { class: 'field' }, h('span', { class: 'field-label' }, '말투 · 효과'), specEd.el)),
      footer: [ok],
    });
    ok.addEventListener('click', async () => {
      const next = { ...v, ...draft, name: draft.name.trim().slice(0, 30) || v.name, color: sanitizeColor(draft.color), spec: specEd.get() };
      try {
        await ctx.call('voices.save', next);
        S.voice = next;
        S.spec = normalizeSpec(next.spec);
        sheet.close();
        ctx.emit('voices-changed');
        render();
        toast('저장했어요.', 'success');
      } catch (err) { toastError(err); }
    });
  }

  async function deleteMine() {
    const v = S.voice;
    const isEleven = v.engine === 'eleven';
    const remoteIn = h('input', { type: 'checkbox' });
    const ok = await confirmSheet({
      title: `‘${v.name}’ 목소리를 지울까요?`,
      message: v.engine === 'clone-local' ? '이 기기에서만 지워져요. 5초 안에 되돌릴 수 있어요.' : '5초 안에 되돌릴 수 있어요.',
      okLabel: '지우기', danger: true,
      extra: isEleven ? h('label', { class: 'check-inline' }, remoteIn, h('span', null, 'ElevenLabs에서도 삭제')) : null,
    });
    if (!ok) return;
    scheduleVoiceDelete(ctx, v, { remote: isEleven && remoteIn.checked });
    ctx.back('#voices');
  }

  function render() {
    const p = person();
    if (!p) return;
    head.setTitle(p.name || '목소리');
    const isTpl = S.kind === 'tpl';
    const cat = isTpl ? categoryById(S.tpl.category) : null;
    const tags = isTpl ? (S.tpl.tags || []) : [myVoiceKind(S.voice)].filter(Boolean);
    const meta = [GENDER_LABEL[p.gender], isTpl ? ageName(p.age) : AGE_LABEL[p.age], cat ? `${cat.emoji || ''} ${cat.name}`.trim() : null].filter(Boolean).join(' · ');

    const specBox = h('div', { class: 'disclosure-body', hidden: !S.open });
    const specEd = createSpecEditor({ spec: S.spec, mode: 'all', onChange: (s) => { S.spec = s; summary.textContent = specSummary(s); } });
    specBox.append(specEd.el,
      h('button', { type: 'button', class: 'btn btn-ghost btn-sm', onclick: () => { S.spec = normalizeSpec(isTpl ? S.tpl.spec : S.voice.spec); specEd.set(S.spec); summary.textContent = specSummary(S.spec); } }, '↺ 원래대로'));
    const summary = h('small', { class: 'disclosure-sub' }, specSummary(S.spec));
    const disclosure = h('button', { type: 'button', class: 'disclosure', 'aria-expanded': String(S.open) },
      h('span', { class: 'disclosure-icon', 'aria-hidden': 'true' }, '🎚️'),
      h('span', { class: 'disclosure-text' }, h('strong', null, '말투 · 효과 조절'), summary),
      h('span', { class: 'chev', 'aria-hidden': 'true' }, S.open ? '▴' : '▾'));
    disclosure.addEventListener('click', () => {
      S.open = !S.open;
      specBox.hidden = !S.open;
      disclosure.setAttribute('aria-expanded', String(S.open));
      disclosure.querySelector('.chev').textContent = S.open ? '▴' : '▾';
    });

    const favOn = isTpl && favs.has(S.tpl.id);
    const favBtn = isTpl ? h('button', { type: 'button', class: `btn btn-outline ${favOn ? 'is-on' : ''}`, 'aria-pressed': String(favOn) }, favOn ? '★ 즐겨찾기됨' : '☆ 즐겨찾기') : null;
    favBtn?.addEventListener('click', () => {
      const on = favs.toggle(S.tpl.id);
      favBtn.textContent = on ? '★ 즐겨찾기됨' : '☆ 즐겨찾기';
      favBtn.classList.toggle('is-on', on);
      favBtn.setAttribute('aria-pressed', String(on));
      ctx.emit('favs-changed');
    });

    const portraitEl = portrait(p, 'detail-portrait');
    portraitEl.style.setProperty('--ring', sanitizeColor(p.color));

    // 성격·말투·빠르기: 템플릿에 있을 때만 보여 준다
    const persona = isTpl ? [['성격', S.tpl.personality], ['말투', S.tpl.nuance], ['빠르기', S.tpl.pace]].filter(([, v]) => v && String(v).trim()) : [];
    // 내 목소리의 출처: 닮은 목소리는 ‘정확한 복제 아님’을 분명히, 설명으로 만든 목소리는 성격을 보여 준다
    const src = !isTpl ? S.voice.data?.source : null;
    const sim = Number(S.voice?.data?.similarity);
    const srcNote = src === 'lookalike'
      ? h('p', { class: 'source-note is-look' }, h('strong', null, '🪞 비슷한 목소리 · 정확한 복제 아님'),
        Number.isFinite(sim) && sim > 0 ? h('small', null, `녹음과 닮은 정도 약 ${Math.round(sim)}% (높이·빠르기·음색 비교)`) : null)
      : src === 'design'
        ? h('p', { class: 'source-note' }, h('strong', null, '✨ 설명으로 만든 목소리'), S.voice.data?.persona && String(S.voice.data.persona).trim() !== String(S.voice.description || '').trim() ? h('small', null, String(S.voice.data.persona)) : null)
        : null;

    mount(body, h('div', { class: 'detail-grid' },
      h('div', { class: 'detail-left' },
        h('div', { class: 'detail-hero' },
          portraitEl,
          h('h2', { class: 'detail-name' }, p.name || ''),
          meta ? h('p', { class: 'detail-meta' }, meta) : null,
          // 주 행동은 이름 바로 아래(첫 화면에서 하단 고정 바에 가리지 않게)
          h('div', { class: 'round-row' },
            roundAction({ icon: '▶', label: '샘플 듣기', filled: true, onclick: playSample }),
            roundAction({ icon: '💬', label: '대화방에 넣기', onclick: addToChat })),
          srcNote,
          (isTpl ? S.tpl.description : S.voice.description) ? h('p', { class: 'detail-desc' }, isTpl ? S.tpl.description : S.voice.description) : null,
          persona.length ? h('dl', { class: 'persona-list' }, persona.map(([k, v]) => h('div', { class: 'persona-row' }, h('dt', null, k), h('dd', null, String(v))))) : null,
          tags.length ? h('div', { class: 'tag-row' }, tags.map((t) => h('span', { class: 'tag' }, `#${t}`))) : null),
        h('div', { class: 'btn-row btn-row-2' },
          isTpl
            ? [h('button', { type: 'button', class: 'btn btn-outline', onclick: copyToMine }, '📑 복제해서 내 목소리로'), favBtn]
            : [h('button', { type: 'button', class: 'btn btn-outline', onclick: editMine }, '✏️ 수정'),
              h('button', { type: 'button', class: 'btn btn-outline btn-danger-outline', onclick: deleteMine }, '🗑️ 삭제')]),
        !isTpl && S.voice.createdAt ? h('p', { class: 'muted small center' }, `만든 날: ${formatDate(S.voice.createdAt)}`) : null),
      h('div', { class: 'detail-right' }, disclosure, specBox)));
  }

  return {
    async show(param) {
      const id = decodeURIComponent(param || '');
      // 데스크톱(넓은 화면)에서는 오른쪽 조절 칸을 펼쳐 둔다
      S.open = matchMedia('(min-width: 760px)').matches;
      if (id.startsWith('my:')) {
        const vid = id.slice(3);
        let v = null;
        try { v = ctx.has('voices.get') ? await ctx.call('voices.get', vid) : null; } catch { v = null; }
        if (!v) v = (await ctx.listVoices()).find((x) => x.id === vid) || null;
        if (!v || ctx.pendingDeletes?.has(vid)) { toast('목소리를 찾지 못했어요.', 'error'); location.replace('#voices'); return; }
        S.kind = 'mine'; S.voice = v; S.tpl = null; S.spec = normalizeSpec(v.spec);
      } else {
        const t = templateById(id);
        if (!t) { toast('목소리를 찾지 못했어요.', 'error'); location.replace('#voices'); return; }
        S.kind = 'tpl'; S.tpl = t; S.voice = null; S.spec = normalizeSpec(cloneJson(t.spec));
      }
      render();
    },
    voiceRef: () => (S.voice ? voiceRefOf(S.voice) : S.tpl?.voice),
  };
}
