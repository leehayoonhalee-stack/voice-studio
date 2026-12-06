// 목소리 고르기: 템플릿 / 내 목소리 / 온라인(ElevenLabs) — 대화방 출연진 추가·바꾸기, 바로 읽기에서 공용
import { h, mount, openSheet, segmented, avatar, emptyState, normalizeSpec, toastError, GENDER_LABEL, AGE_LABEL } from './util.js';
import { createTemplateBrowser } from './template-browser.js';
import { castFromTemplate, voiceRefOf, myVoiceKind } from './data.js';
import { playButton } from './voice-common.js';

const TEST_LINE = '안녕하세요. 오늘 하루도 반가워요.';

// ElevenLabs 목소리 설명(영어 라벨) → 한국어
const LABEL_KO = {
  female: '여성', male: '남성', neutral: '중성', 'non-binary': '중성',
  young: '젊은', 'middle aged': '중년', 'middle-aged': '중년', middle_aged: '중년', old: '노년', child: '어린이', teen: '10대',
  american: '미국식 억양', british: '영국식 억양', australian: '호주식 억양', irish: '아일랜드식 억양', indian: '인도식 억양',
  'english-swedish': '스웨덴식 영어', italian: '이탈리아식 억양', african: '아프리카식 억양', korean: '한국어', standard: '표준 억양',
  'transatlantic': '대서양 억양',
  calm: '차분한', warm: '따뜻한', deep: '낮고 굵은', soft: '부드러운', confident: '자신감 있는', casual: '편안한', friendly: '친근한',
  raspy: '허스키한', husky: '허스키한', strong: '힘 있는', crisp: '또렷한', clear: '또렷한', pleasant: '듣기 좋은', upbeat: '밝은',
  professional: '전문적인', authoritative: '권위 있는', expressive: '표현력 있는', playful: '장난스러운', seductive: '매혹적인',
  intense: '강렬한', gentle: '다정한', mature: '성숙한', energetic: '활기찬', classy: '세련된', sassy: '당찬', wise: '지혜로운',
  narration: '내레이션', narrative_story: '이야기 낭독', conversational: '대화체', news: '뉴스', characters: '캐릭터', characters_animation: '애니메이션 캐릭터',
  social_media: '소셜 미디어', entertainment_tv: '방송·예능', informative_educational: '교육·정보', advertisement: '광고', meditation: '명상', asmr: 'ASMR', audiobook: '오디오북',
};
const koLabel = (v) => {
  const key = String(v || '').trim().toLowerCase();
  return LABEL_KO[key] || LABEL_KO[key.replace(/\s+/g, '_')] || LABEL_KO[key.replace(/[_-]+/g, ' ')] || String(v || '').trim();
};
export function koLabels(labels) {
  if (!labels || typeof labels !== 'object') return '';
  const order = ['gender', 'age', 'accent', 'descriptive', 'description', 'use_case', 'use case'];
  const vals = [...order.map((k) => labels[k]), ...Object.entries(labels).filter(([k]) => !order.includes(k)).map(([, v]) => v)]
    .filter((x) => typeof x === 'string' && x.trim());
  return [...new Set(vals.map(koLabel))].slice(0, 3).join(' · ');
}

/** 선택 결과(choice) 형식: { kind, name, emoji, color, voice, spec, templateId? } */
export function choiceFromTemplate(tpl) {
  const c = castFromTemplate(tpl);
  return { kind: 'template', name: c.name, fullName: tpl.name, emoji: c.emoji, color: c.color, voice: c.voice, spec: c.spec, templateId: tpl.id };
}

export function choiceFromMine(v) {
  return { kind: 'mine', name: v.name || '내 목소리', fullName: v.name, emoji: v.emoji || '🎙️', color: v.color || '#E5DBFF', voice: voiceRefOf(v), spec: normalizeSpec(v.spec), voiceId: v.id };
}

export function choiceFromOnline(o) {
  return { kind: 'online', name: o.name || 'ElevenLabs', fullName: `${o.name} (ElevenLabs)`, emoji: '🌐', color: '#D0EBFF', voice: { engine: 'eleven-stock', voiceId: o.voiceId }, spec: normalizeSpec({}) };
}

export async function renderMyVoiceList(ctx, container, { onPick, pickLabel = '선택', selectedKey = null } = {}) {
  mount(container, h('p', { class: 'muted small' }, '불러오는 중…'));
  const voices = await ctx.listVoices();
  if (!voices.length) {
    mount(container, emptyState('🎙️', '아직 내 목소리가 없어요', '내 목소리 탭에서 녹음하거나 직접 조합해 만들 수 있어요.',
      h('a', { class: 'btn btn-secondary btn-sm', href: '#voices', onclick: () => document.dispatchEvent(new CustomEvent('vs:close-sheets')) }, '🎙️ 내 목소리 만들기')));
    return;
  }
  mount(container, h('div', { class: 'row-list' }, voices.map((v) => {
    const choice = choiceFromMine(v);
    const selected = selectedKey && selectedKey === `mine:${v.id}`;
    return h('div', { class: `row-item ${selected ? 'is-selected' : ''}` },
      avatar(v),
      h('div', { class: 'row-main' },
        h('div', { class: 'row-title' }, v.name || '이름 없음'),
        h('div', { class: 'row-sub' }, [myVoiceKind(v), GENDER_LABEL[v.gender], AGE_LABEL[v.age]].filter(Boolean).join(' · '))),
      playButton(ctx, { key: `mine:${v.id}`, title: `${v.name || '내 목소리'} 들어 보기`, getReq: () => ({ text: TEST_LINE, voice: choice.voice, spec: choice.spec, title: v.name, subtitle: '내 목소리' }) }),
      h('button', { type: 'button', class: `btn btn-sm ${selected ? 'btn-primary' : 'btn-secondary'}`, 'aria-label': `${v.name || '내 목소리'} ${pickLabel}`, onclick: () => onPick?.(choice) }, selected ? '✓ 선택됨' : pickLabel));
  })));
}

export async function renderOnlineList(ctx, container, { onPick, pickLabel = '선택', selectedKey = null } = {}) {
  const gate = ctx.aiGate();
  if (!ctx.has('ai.onlineVoices')) {
    mount(container, emptyState('🌐', '온라인 목소리는 준비 중이에요', 'ElevenLabs 기본 목소리 목록이 곧 들어와요.'));
    return;
  }
  if (!gate.ok) {
    mount(container, emptyState('🌐', '온라인 목소리를 쓸 수 없어요', gate.reason,
      h('a', { class: 'btn btn-secondary btn-sm', href: '#settings', onclick: () => document.dispatchEvent(new CustomEvent('vs:close-sheets')) }, '⚙️ AI 연결 설정')));
    return;
  }
  mount(container, h('p', { class: 'muted small' }, 'ElevenLabs 목소리 불러오는 중…'));
  try {
    if (!ctx.onlineVoicesCache) ctx.onlineVoicesCache = (await ctx.call('ai.onlineVoices')) || [];
  } catch (err) {
    mount(container, emptyState('⚠️', '목록을 불러오지 못했어요', err?.message || ''));
    return;
  }
  const list = ctx.onlineVoicesCache;
  if (!list.length) { mount(container, emptyState('🌐', '쓸 수 있는 온라인 목소리가 없어요', '')); return; }
  mount(container, h('div', { class: 'row-list' }, list.map((o) => {
    const choice = choiceFromOnline(o);
    const labels = koLabels(o.labels);
    const selected = selectedKey && selectedKey === `online:${o.voiceId}`;
    return h('div', { class: `row-item ${selected ? 'is-selected' : ''}` },
      avatar(choice),
      h('div', { class: 'row-main' }, h('div', { class: 'row-title' }, o.name || o.voiceId), h('div', { class: 'row-sub' }, labels || 'ElevenLabs 다국어')),
      o.previewUrl ? playButton(ctx, { key: `online:${o.voiceId}`, title: `${o.name || '온라인 목소리'} 미리 듣기`, getReq: () => ({ url: o.previewUrl, title: o.name, subtitle: 'ElevenLabs 미리 듣기' }) }) : null,
      h('button', { type: 'button', class: `btn btn-sm ${selected ? 'btn-primary' : 'btn-secondary'}`, 'aria-label': `${o.name || '온라인 목소리'} ${pickLabel}`, onclick: () => onPick?.(choice) }, selected ? '✓ 선택됨' : pickLabel));
  })));
}

/** 시트로 목소리 고르기 */
export function openVoicePicker(ctx, { title = '목소리 고르기', subtitle = '', pickLabel = '추가', onPick, initial = 'template' } = {}) {
  const content = h('div', { class: 'picker-content' });
  let sheet = null;
  const pick = (choice) => {
    try {
      const keep = onPick?.(choice);
      if (keep !== true) sheet?.close();
    } catch (err) { toastError(err); }
  };
  const tplBrowser = createTemplateBrowser(ctx, { onPick: (t) => pick(choiceFromTemplate(t)), pickLabel, compact: true });
  const show = (src) => {
    if (src === 'template') mount(content, tplBrowser.el);
    else if (src === 'mine') renderMyVoiceList(ctx, content, { onPick: pick, pickLabel });
    else renderOnlineList(ctx, content, { onPick: pick, pickLabel });
  };
  const seg = segmented({
    label: '목소리 종류',
    value: initial,
    options: [{ id: 'template', label: '📚 템플릿' }, { id: 'mine', label: '🎙️ 내 목소리' }, { id: 'online', label: '🌐 온라인' }],
    onChange: show,
  });
  sheet = openSheet({ title, subtitle, size: 'sheet-lg', body: h('div', { class: 'stack' }, seg.el, content) });
  show(initial);
  return sheet;
}
