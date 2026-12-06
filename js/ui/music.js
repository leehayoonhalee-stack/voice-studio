// 🎵 노래 만들기 (#music): 노래 정보 → 가사(직접/AI) → 보컬(우리 목소리 · 내 목소리) → 만들기 → 결과(가라오케 가사·멜로디·저장·공유)
// 기본은 앱 안 엔진(engine.music.compose engine:'local'): 기본 목소리 모델만 받아 두면 인터넷 없이 만든다.
// ElevenLabs(온라인)는 ‘온라인 엔진 추가 사용’을 켰을 때만 고를 수 있는 선택 엔진이다(기본 꺼짐).
// 실제 가수 목소리는 흉내 내지 않는다: 가수 이름 프리셋 없음. 스타일 추천은 장르+어울리는 우리 목소리 묶음일 뿐이다.
// 두 번째 모드 ‘내 노래로 부르기’(기준 노래 → 같은 멜로디·박자로 새 가사를 이 목소리로): ./music-cover.js + engine.cover.
// 스타일: css/music.css (이 모듈이 한 번만 <link> 로 넣는다). 개발용 가짜(?mock=1): dev/mock-music.js 를 이 모듈이 불러온다.
import { h, mount, toast, toastError, openSheet, confirmSheet, chipGroup, segmented, progressBar, lsGet, lsSet, makeId,
  downloadBlob, sanitizeFilename, withLoading, formatTime, formatDate, sanitizeColor } from './util.js';
import { screenHead, screenFoot, portrait } from './layout.js';
import { data as appData, loadData } from './data.js';
import { aiServedInfo } from './voice-common.js';
import { createCoverPanel } from './music-cover.js';

const DRAFT_KEY = 'vs_music_draft';
const AI_LABEL = 'AI 생성 음성·음악';
const CSS_ID = 'vs-music-css';
const LYRICS_MAX = 3000;
const KEY_RANGE = 6;
const TABS = [
  { id: 'female', label: '여성' },
  { id: 'male', label: '남성' },
  { id: 'child', label: '어린이' },
  { id: 'mine', label: '내 목소리' },
];
const TEMPOS_LOCAL = [{ id: 'slow', label: '느리게' }, { id: 'mid', label: '보통' }, { id: 'fast', label: '빠르게' }];

function ensureCss() {
  if (document.getElementById(CSS_ID)) return;
  const link = document.createElement('link');
  link.id = CSS_ID;
  link.rel = 'stylesheet';
  link.href = new URL('../../css/music.css', import.meta.url).href;
  document.head.append(link);
}

let mockPromise = null;
function ensureMock(ctx) {
  if (!ctx.mock) return Promise.resolve();
  if (!mockPromise) {
    mockPromise = import('../../dev/mock-music.js')
      .then((m) => m.installMockMusic(ctx.engine))
      .then(() => import('../../dev/mock-cover.js'))
      .then((m) => m.installMockCover(ctx.engine))
      .catch((err) => { console.warn('mock-music', err); });
  }
  return mockPromise;
}

let singLib = null;
const loadSing = () => (singLib ||= import('../engine/sing/compose.js').catch(() => null));

export function formatLen(sec) {
  const s = Math.round(Number(sec) || 0);
  const m = Math.floor(s / 60);
  const r = s % 60;
  if (!m) return `${r}초`;
  return r ? `${m}분 ${r}초` : `${m}분`;
}

function goSettings(section = 'AI 연결') {
  location.hash = '#settings';
  setTimeout(() => {
    const scr = document.getElementById('scr-settings');
    const heads = scr ? scr.querySelectorAll('h2, h3, .section-title, summary') : [];
    const hit = Array.from(heads).find((n) => new RegExp(section).test(n.textContent || ''));
    hit?.scrollIntoView({ block: 'start', behavior: 'smooth' });
  }, 400);
}
const goSettingsAi = () => goSettings('AI 연결');

const shortName = (t) => String(t?.name || '').split(' ').slice(-1)[0] || t?.name || '';
const tabOfTemplate = (t) => (t.age === 'child' ? 'child' : t.gender === 'male' ? 'male' : 'female');

export function createMusic(ctx, el) {
  ensureCss();
  const M = () => ctx.engine?.music || null;
  const draft = lsGet(DRAFT_KEY, {});
  const S = {
    mode: draft.mode === 'cover' ? 'cover' : 'new',
    title: draft.title || '',
    topic: draft.topic || '',
    genre: draft.genre || 'ballad',
    mood: draft.mood || 'warm',
    tempo: draft.tempo || 'mid',
    keyShift: Number.isFinite(draft.keyShift) ? draft.keyShift : 0,
    lyrics: draft.lyrics || '',
    archetype: draft.archetype || null,
    tab: TABS.some((t) => t.id === draft.tab) ? draft.tab : 'female',
    presetId: draft.presetId || 'f-20s-jia',
    voiceId: draft.voiceId || null,
    engine: draft.engine === 'eleven' ? 'eleven' : 'local',
    // ElevenLabs only
    style: draft.style || '',
    lengthSec: Number(draft.lengthSec) || 60,
    onlineEnabled: false,
    voices: [],
    controller: null,
    lyricsController: null,
    result: null,
    lastParams: null,
    pasteWarn: false,
    styleCheck: { ok: true, kind: null },
    songsOk: true,
    estimate: null,
    showNotes: false,
  };
  const saveDraft = () => lsSet(DRAFT_KEY, {
    mode: S.mode, title: S.title, topic: S.topic, genre: S.genre, mood: S.mood, tempo: S.tempo, keyShift: S.keyShift, lyrics: S.lyrics,
    archetype: S.archetype, tab: S.tab, presetId: S.presetId, voiceId: S.voiceId, engine: S.engine, style: S.style, lengthSec: S.lengthSec,
  });
  const isCover = () => S.mode === 'cover';
  const isLocal = () => isCover() || S.engine !== 'eleven' || !S.onlineEnabled;

  // ------------------------------------------------------------ 머리·상태
  const netBadge = h('span', { class: 'mu-net-badge' });
  const head = screenHead(ctx, { title: '노래 만들기', back: '#home', right: netBadge });
  const gateBox = h('div', { class: 'mu-gate', 'aria-live': 'polite' });
  const resultSlot = h('div', { class: 'mu-result-slot' });

  // ------------------------------------------------------------ ① 노래 정보
  const titleIn = h('input', { class: 'input', type: 'text', maxlength: '60', placeholder: '예: 첫눈 오는 날', value: S.title, 'aria-label': '노래 제목' });
  const topicIn = h('input', { class: 'input', type: 'text', maxlength: '200', placeholder: '예: 오랜 친구에게 고마운 마음', value: S.topic, 'aria-label': '노래 주제' });
  const presetSlot = h('div', { class: 'mu-presets', role: 'group', 'aria-label': '스타일 추천' });
  const genreSlot = h('div');
  const moodSlot = h('div');
  const tempoSlot = h('div');
  const keyValue = h('span', { class: 'mu-key-value', 'aria-live': 'polite' });
  const keyDown = h('button', { type: 'button', class: 'btn btn-outline mu-key-btn', 'aria-label': '음 낮게' }, '− 낮게');
  const keyUp = h('button', { type: 'button', class: 'btn btn-outline mu-key-btn', 'aria-label': '음 높게' }, '높게 +');
  const keyField = h('div', { class: 'field' }, h('span', { class: 'field-label' }, '음 높이'),
    h('div', { class: 'mu-key' }, keyDown, keyValue, keyUp),
    h('span', { class: 'hint' }, '목소리에 맞게 자동으로 정해요. 부르기 힘들게 들리면 조금씩 옮겨 보세요.'));
  // ElevenLabs 전용 칸
  const lenValue = h('span', { class: 'mu-len-value' });
  const lenIn = h('input', { type: 'range', min: '30', max: '180', step: '15', value: String(S.lengthSec), 'aria-label': '노래 길이' });
  const styleIn = h('textarea', { class: 'input mu-style', rows: '2', maxlength: '300', placeholder: '예: 잔잔한 피아노, 따뜻하고 포근한 느낌', 'aria-label': '원하는 느낌' });
  styleIn.value = S.style;
  const styleNotice = h('div', { class: 'mu-inline-notice', 'aria-live': 'polite' });
  const onlineFields = h('div', { class: 'mu-online-fields' },
    h('div', { class: 'field' }, h('span', { class: 'mu-len-head' }, h('span', { class: 'field-label' }, '길이 (온라인 엔진)'), lenValue), lenIn,
      h('span', { class: 'mu-len-scale', 'aria-hidden': 'true' }, h('span', null, '30초'), h('span', null, '3분'))),
    h('label', { class: 'field' }, h('span', { class: 'field-label' }, '원하는 느낌 (선택)'), styleIn,
      h('span', { class: 'hint' }, '악기·분위기·목소리 느낌을 말로 적어 주세요. 실제 가수 이름은 쓸 수 없어요.')),
    styleNotice);

  const infoCard = h('section', { class: 'card mu-card', 'aria-labelledby': 'mu-h1' },
    h('h2', { class: 'mu-step', id: 'mu-h1' }, h('span', { class: 'mu-step-no' }, '1'), '노래 정보'),
    h('label', { class: 'field' }, h('span', { class: 'field-label' }, '제목'), titleIn),
    h('div', { class: 'field' }, h('span', { class: 'field-label' }, '스타일 추천'), presetSlot,
      h('span', { class: 'hint' }, '장르와 어울리는 목소리를 한 번에 골라요. 실제 가수를 흉내 내지 않아요.')),
    h('div', { class: 'field' }, h('span', { class: 'field-label' }, '장르'), genreSlot),
    h('div', { class: 'field' }, h('span', { class: 'field-label' }, '분위기'), moodSlot),
    h('div', { class: 'field' }, h('span', { class: 'field-label' }, '빠르기'), tempoSlot),
    keyField,
    onlineFields);

  // ------------------------------------------------------------ ② 가사
  const lyricsIn = h('textarea', { class: 'input mu-lyrics', rows: '10', maxlength: String(LYRICS_MAX), 'aria-label': '가사',
    placeholder: '[1절]\n아침 햇살이 창문을 두드려\n오늘은 좋은 일이 생길 것 같아\n\n[후렴]\n노래해 우리 함께\n하늘 높이 날아올라' });
  lyricsIn.value = S.lyrics;
  const aiBtn = h('button', { type: 'button', class: 'btn btn-secondary mu-ai-btn' }, '✨ AI로 가사 쓰기');
  const shapeBtn = h('button', { type: 'button', class: 'btn btn-outline' }, '📐 구성 넣기');
  const aiReason = h('p', { class: 'hint mu-ai-reason' });
  const aiServed = h('div', { class: 'mu-ai-served', 'aria-live': 'polite' });
  const topicField = h('label', { class: 'field mu-topic' }, h('span', { class: 'field-label' }, '주제 (AI 가사용, 선택)'), topicIn);
  const fitBox = h('div', { class: 'mu-fit', 'aria-live': 'polite' });
  const pasteNotice = h('div', { class: 'mu-inline-notice' });
  const lyricsCard = h('section', { class: 'card mu-card', 'aria-labelledby': 'mu-h2' },
    h('h2', { class: 'mu-step', id: 'mu-h2' }, h('span', { class: 'mu-step-no' }, '2'), '가사'),
    h('p', { class: 'hint mu-step-desc' }, '한 줄이 한 소절이 돼요. [1절] [후렴]처럼 구역을 나누면 후렴은 같은 멜로디로 불러요. 직접 쓴 가사는 인터넷 없이도 돼요.'),
    h('div', { class: 'btn-row btn-row-2' }, aiBtn, shapeBtn),
    aiReason,
    aiServed,
    topicField,
    lyricsIn,
    fitBox,
    pasteNotice);

  // ------------------------------------------------------------ ③ 보컬
  const tabSlot = h('div', { class: 'mu-tabs' });
  const voiceGrid = h('div', { class: 'mu-voice-grid', role: 'radiogroup', 'aria-label': '노래할 목소리' });
  const vocalNote = h('p', { class: 'hint mu-vocal-note' });
  const vocalCard = h('section', { class: 'card mu-card', 'aria-labelledby': 'mu-h3' },
    h('h2', { class: 'mu-step', id: 'mu-h3' }, h('span', { class: 'mu-step-no' }, '3'), '보컬'),
    h('p', { class: 'hint mu-step-desc' }, '노래할 목소리를 골라요. 말하는 목소리를 멜로디에 맞춰 노래로 바꿔요.'),
    tabSlot, voiceGrid, vocalNote);

  // ------------------------------------------------------------ 고급: 온라인 엔진
  const onlineToggle = h('input', { type: 'checkbox', class: 'mu-switch-input', 'aria-describedby': 'mu-online-desc' });
  const engineSlot = h('div', { class: 'mu-engine-slot' });
  const advCard = h('details', { class: 'card mu-card mu-adv' },
    h('summary', { class: 'mu-adv-sum' }, '⚙️ 고급 · 온라인 엔진'),
    h('label', { class: 'mu-switch' }, onlineToggle, h('span', { class: 'mu-switch-ui', 'aria-hidden': 'true' }),
      h('span', { class: 'mu-switch-text' }, h('strong', null, '온라인 엔진 추가 사용'),
        h('small', { id: 'mu-online-desc' }, 'ElevenLabs Music(인터넷·유료 요금제·내 키)도 고를 수 있게 해요. 꺼 두면 앱 안 엔진만 써요.'))),
    engineSlot);

  // ------------------------------------------------------------ 내 노래
  const songsList = h('div', { class: 'row-list' });
  const songsSec = h('section', { class: 'mu-songs', 'aria-labelledby': 'mu-h4' },
    h('div', { class: 'section-head' }, h('h2', { class: 'section-title', id: 'mu-h4' }, '내 노래')),
    songsList);

  // ------------------------------------------------------------ 하단 고정 바
  const footReason = h('p', { class: 'mu-foot-reason', 'aria-live': 'polite' });
  const cta = h('button', { type: 'button', class: 'btn btn-primary btn-xl btn-block mu-cta' }, '🎵 노래 만들기');
  const bar = progressBar(0, '');
  const stageRow = h('ol', { class: 'mu-stages', 'aria-hidden': 'true' });
  const cancelBtn = h('button', { type: 'button', class: 'btn btn-outline mu-cancel' }, '취소');
  const busyPanel = h('div', { class: 'mu-busy', hidden: true }, h('div', { class: 'mu-busy-main' }, stageRow, bar.el), cancelBtn);
  const foot = screenFoot(footReason, cta, busyPanel);

  // ------------------------------------------------------------ 모드: 새 노래 만들기 | 내 노래로 부르기
  const modeTabs = segmented({ options: [{ id: 'new', label: '새 노래 만들기' }, { id: 'cover', label: '내 노래로 부르기' }], value: S.mode, label: '노래 만들기 방법',
    onChange: (v) => { S.mode = v; saveDraft(); layoutMode(); refreshAll(); if (v === 'cover') cover.show(); } });
  const modeDesc = h('p', { class: 'hint mu-mode-desc' });
  const cover = createCoverPanel(ctx, { onChange: () => { if (!S.controller) renderFoot(); } });
  const body = h('div', { class: 'screen-body mu-screen' });
  const vocalStepNo = vocalCard.querySelector('.mu-step-no');
  function layoutMode() {
    const c = isCover();
    modeTabs.set(S.mode);
    modeDesc.textContent = c
      ? '가진 노래(파일이나 내 녹음)의 멜로디·박자 그대로, 내가 쓴 가사를 고른 목소리로 불러요. 반주는 원곡에서 나눠 써요.'
      : '가사를 쓰면 멜로디·반주를 새로 지어 노래로 만들어요.';
    if (vocalStepNo) vocalStepNo.textContent = '3';
    mount(body, h('div', { class: 'mu-mode' }, modeTabs.el, modeDesc), gateBox, resultSlot,
      c ? [...cover.cardsBefore, vocalCard, ...cover.cardsAfter] : [infoCard, lyricsCard, vocalCard, advCard],
      songsSec);
  }
  layoutMode();
  mount(el,
    h('div', { class: 'sticky-top' }, head.el),
    body,
    foot);

  // ------------------------------------------------------------ 데이터
  const mdata = () => {
    const m = M() || {};
    return { archetypes: m.archetypes || [], genres: m.genres || [], localGenres: m.localGenres || [], moods: m.moods || [], tempos: m.tempos || [], archetypeLocal: m.archetypeLocal || {} };
  };
  const labelOf = (list, id) => list.find((x) => x.id === id)?.label || '';
  const templates = () => (appData.templates || []).filter((t) => t.voice?.engine === 'supertonic' && t.category !== 'fx');
  const presetById = (id) => (appData.templates || []).find((t) => t.id === id) || null;

  function renderBadge() {
    const local = isLocal();
    netBadge.textContent = local ? '📴 인터넷 없이' : '🌐 인터넷 필요';
    netBadge.title = local ? '앱 안에서 만들어요. 기본 목소리 모델만 받아 두면 인터넷이 없어도 돼요.' : '온라인 엔진(ElevenLabs)은 인터넷이 필요해요';
    netBadge.classList.toggle('is-online', !local);
  }

  function renderInfo() {
    const d = mdata();
    const local = isLocal();
    // 스타일 추천 (장르 + 어울리는 목소리)
    mount(presetSlot, d.archetypes.map((a) => {
      const on = S.archetype === a.id;
      const b = h('button', { type: 'button', class: `chip mu-preset ${on ? 'is-active' : ''}`, 'aria-pressed': String(on),
        onclick: () => applyArchetype(a.id) }, h('span', { 'aria-hidden': 'true' }, a.emoji), ' ', a.label);
      return b;
    }));
    const genres = local ? d.localGenres : d.genres;
    if (genres.length && !genres.some((g) => g.id === S.genre)) S.genre = genres[0].id;
    if (genres.length) {
      mount(genreSlot, chipGroup({ options: genres, value: S.genre, label: '장르', onChange: (v) => { S.genre = v; S.archetype = null; saveDraft(); renderInfo(); renderFit(); } }).el);
      mount(moodSlot, chipGroup({ options: d.moods, value: S.mood, label: '분위기', onChange: (v) => { S.mood = v; saveDraft(); } }).el);
      mount(tempoSlot, segmented({ options: local ? TEMPOS_LOCAL : d.tempos, value: S.tempo, label: '빠르기', onChange: (v) => { S.tempo = v; saveDraft(); renderFit(); } }).el);
    } else {
      [genreSlot, moodSlot, tempoSlot].forEach((s) => mount(s, h('p', { class: 'hint' }, '불러오는 중…')));
    }
    keyField.hidden = !local;
    onlineFields.hidden = local;
    renderKey();
    renderLen();
  }

  function applyArchetype(id) {
    const d = mdata();
    const map = d.archetypeLocal[id];
    S.archetype = id;
    if (map) {
      S.genre = isLocal() ? map.genre : (d.genres.some((g) => g.id === id.split('-')[0]) ? id.split('-')[0] : S.genre);
      const t = presetById(map.preset);
      if (t) { S.presetId = t.id; S.tab = tabOfTemplate(t); }
    }
    saveDraft(); renderInfo(); renderVocals(); renderFit(); renderFoot();
    toast(`${labelOf(d.archetypes, id)}: ${labelOf(d.localGenres, map?.genre) || ''} · ${shortName(presetById(map?.preset))} 목소리로 골랐어요.`);
  }

  function renderKey() {
    const k = S.keyShift;
    keyValue.textContent = k === 0 ? '기본' : k > 0 ? `+${k} (높게)` : `${k} (낮게)`;
    keyDown.disabled = k <= -KEY_RANGE;
    keyUp.disabled = k >= KEY_RANGE;
  }

  function renderLen() {
    lenValue.textContent = formatLen(S.lengthSec);
    lenIn.style.setProperty('--fill', `${((S.lengthSec - 30) / 150) * 100}%`);
    lenIn.setAttribute('aria-valuetext', formatLen(S.lengthSec));
  }

  // ------------------------------------------------------------ 가드·안내
  function modelState() { return ctx.status?.()?.supertonic?.state || 'unknown'; }
  function selectedVoice() {
    if (S.tab === 'mine') return S.voices.find((v) => v.id === S.voiceId) || null;
    return null;
  }

  function gate() {
    const m = M();
    if (!m || typeof m.compose !== 'function') return { ok: false, kind: 'module', reason: '노래 만들기 기능을 불러오지 못했어요.' };
    if (isLocal()) {
      const v = selectedVoice();
      const needsModel = !v || v.engine === 'supertonic';
      if (needsModel && modelState() !== 'ready' && !ctx.mock) {
        if (!navigator.onLine) return { ok: false, kind: 'model-offline', reason: '📥 기본 목소리 모델을 받아야 해요(인터넷 연결 필요, 한 번만).' };
        return { ok: true, kind: 'model', reason: '' }; // 만들기를 누르면 먼저 받는다
      }
      if (v && /^eleven/.test(v.engine) && !navigator.onLine) return { ok: false, kind: 'offline', reason: '📴 이 목소리는 ElevenLabs 목소리라 인터넷이 필요해요.' };
      return { ok: true, kind: null, reason: '' };
    }
    if (!navigator.onLine) return { ok: false, kind: 'offline', reason: '📴 온라인 엔진은 인터넷에 연결되면 쓸 수 있어요.' };
    if (!ctx.ai?.eleven) return { ok: false, kind: 'key', reason: '🔑 ElevenLabs 키를 넣으면 온라인 엔진을 쓸 수 있어요.' };
    return { ok: true, kind: null, reason: '' };
  }

  function vocalReason() {
    if (S.tab === 'mine') {
      const v = selectedVoice();
      if (!v || !M()?.localVoiceEligibility?.(v)?.ok) return '노래할 내 목소리를 골라 주세요.';
    } else if (!presetById(S.presetId)) return '노래할 목소리를 골라 주세요.';
    return '';
  }

  function formReason() {
    if (!S.lyrics.trim()) return '가사를 먼저 써 주세요.';
    if (isLocal()) {
      if (S.estimate && !S.estimate.syllables) return '한글 가사를 써 주세요. (영어·기호는 부르지 않아요)';
      if (S.tab === 'mine') {
        const v = selectedVoice();
        if (!v || !M()?.localVoiceEligibility?.(v)?.ok) return '노래할 내 목소리를 골라 주세요.';
      } else if (!presetById(S.presetId)) return '노래할 목소리를 골라 주세요.';
      return '';
    }
    if (S.styleCheck && !S.styleCheck.ok) return '‘원하는 느낌’에서 실제 가수 이름을 지워 주세요.';
    if (S.tab === 'mine') {
      const v = selectedVoice();
      if (!v || !M()?.voiceEligibility?.(v)?.ok) return '온라인 엔진에서는 ElevenLabs로 등록한 내 목소리만 쓸 수 있어요.';
    }
    return '';
  }

  function renderGate() {
    renderBadge();
    const g = gate();
    if (g.kind === 'model' || g.kind === 'model-offline') {
      mount(gateBox, h('div', { class: `notice ${g.kind === 'model-offline' ? 'notice-warn' : ''} mu-gate-card` },
        h('strong', null, '📥 기본 목소리 모델이 필요해요'),
        h('p', null, '노래는 이 기기 안에서 만들어요. 기본 목소리 모델을 한 번 받아 두면 그다음부터는 인터넷 없이 만들 수 있어요.'),
        g.kind === 'model' ? h('button', { type: 'button', class: 'btn btn-primary mu-gate-btn', onclick: () => ctx.ensureBaseModel?.().then(renderGate).catch(() => {}) }, '📥 지금 받기') : null));
    } else if (g.kind === 'offline' && !isLocal()) {
      mount(gateBox, h('div', { class: 'notice notice-warn mu-gate-card' },
        h('strong', null, '📴 지금은 오프라인이에요'),
        h('p', null, '온라인 엔진(ElevenLabs)은 인터넷이 필요해요. ‘고급’에서 앱 안 엔진으로 바꾸면 지금 바로 만들 수 있어요.')));
    } else if (g.kind === 'key') {
      mount(gateBox, h('div', { class: 'notice mu-gate-card' },
        h('strong', null, '🔑 ElevenLabs 키가 필요해요 (온라인 엔진)'),
        h('p', null, '온라인 엔진은 내 ElevenLabs 계정(유료 요금제)으로 만들어요. 앱 안 엔진은 키 없이 돼요.'),
        h('button', { type: 'button', class: 'btn btn-primary mu-gate-btn', onclick: goSettingsAi }, '설정에서 키 넣기 ›')));
    } else if (g.kind === 'module') {
      mount(gateBox, h('div', { class: 'notice notice-error mu-gate-card' }, h('strong', null, g.reason)));
    } else {
      mount(gateBox, isCover() ? null : h('p', { class: 'mu-intro' }, isLocal()
        ? ['가사를 쓰고 목소리를 고르면 멜로디·반주를 붙여 노래로 만들어 줘요. ', h('span', { class: 'muted' }, '모두 이 기기 안에서 만들어요.')]
        : ['온라인 엔진(ElevenLabs)으로 만들어요. ', h('span', { class: 'muted' }, '노래 한 곡에 ElevenLabs 크레딧이 들어요.')]));
    }
    // AI 가사는 막지 않는다: 기기 안 AI → Claude → GPT → Gemini → 간단 초안 순서로 늘 대신할 길이 있다
    const aiOk = ctx.has('ai.writeLyrics');
    aiBtn.disabled = !aiOk || Boolean(S.lyricsController);
    aiReason.textContent = aiOk ? `지금은 ‘${ctx.aiActiveLabel?.() || '간단 초안'}’(으)로 써요. 설정 → AI 연결에서 바꿀 수 있어요.` : 'AI 가사 쓰기는 준비 중이에요. 가사는 직접 써도 돼요.';
    aiReason.hidden = false;
    renderFoot();
  }

  function renderFoot() {
    const busy = Boolean(S.controller);
    cta.hidden = busy;
    busyPanel.hidden = !busy;
    if (busy) { footReason.textContent = ''; footReason.hidden = true; ctx.emit('layout'); return; }
    const g = gate();
    const r = g.ok ? (isCover() ? cover.reason() || vocalReason() : formReason()) : g.reason;
    cta.disabled = Boolean(r);
    cta.textContent = isCover() ? '🎤 이 목소리로 부르기' : isLocal() ? '🎵 노래 만들기' : '🎵 노래 만들기 (온라인)';
    footReason.hidden = !r;
    mount(footReason, r, !g.ok && g.kind === 'key' ? [' ', h('button', { type: 'button', class: 'link-btn mu-foot-link', onclick: goSettingsAi }, '설정 열기 ›')] : null);
    ctx.emit('layout');
  }

  function renderStyleCheck() {
    const m = M();
    S.styleCheck = !isLocal() && m?.checkStyleText ? m.checkStyleText(S.style) : { ok: true, kind: null };
    const c = S.styleCheck;
    if (!c.kind) { mount(styleNotice); styleNotice.hidden = true; } else {
      styleNotice.hidden = false;
      mount(styleNotice, h('div', { class: `notice ${c.ok ? '' : 'notice-warn'} mu-artist-notice`, role: c.ok ? 'status' : 'alert' },
        h('strong', null, c.ok ? '💡 혹시 실제 가수 이름인가요?' : '🙅 실제 가수의 목소리는 따라 할 수 없어요'),
        h('p', null, c.message),
        h('p', { class: 'small' }, '예: “맑고 섬세한 여성 보컬, 피아노 반주” · “허스키한 남성 록 보컬, 강한 드럼”')));
    }
    renderFoot();
  }

  async function renderFit() {
    if (!S.lyrics.trim()) { S.estimate = null; mount(fitBox, h('p', { class: 'hint' }, `0 / ${LYRICS_MAX.toLocaleString()}자`)); renderFoot(); return; }
    if (!isLocal()) {
      const f = M()?.estimateFit?.(S.lyrics, S.lengthSec, S.tempo);
      if (f && f.status !== 'empty') {
        mount(fitBox, h('p', { class: 'hint' }, `약 ${f.syllables}음절 · 부르는 데 약 ${formatLen(f.needSec)} / 노래 ${formatLen(S.lengthSec)} · ${S.lyrics.length.toLocaleString()}자`));
      }
      renderFoot(); return;
    }
    const lib = await loadSing();
    const m = M();
    if (!lib || !m?.parseLyrics) { renderFoot(); return; }
    const secs = m.parseLyrics(S.lyrics);
    let syl = 0, lines = 0, foreign = '';
    for (const s of secs) for (const l of s.lines || []) {
      const c = lib.cleanLyricLine(l);
      const n = lib.syllabify(c.text).length;
      if (n) { syl += n; lines++; }
      foreign += c.dropped.replace(/[0-9]/g, '');
    }
    const sec = lines ? lib.estimateSongSec(secs, S.genre, { slow: 0.88, mid: 1, fast: 1.12 }[S.tempo] || 1) : 0;
    S.estimate = { syllables: syl, lines, sec };
    const longLine = secs.some((s) => (s.lines || []).some((l) => lib.syllabify(lib.cleanLyricLine(l).text).length > 20));
    mount(fitBox,
      syl ? h('p', { class: 'mu-fit-line is-ok' }, `🎵 약 ${formatLen(sec)} 노래가 돼요`) : null,
      h('p', { class: 'hint' }, `${lines}줄 · 한글 ${syl}음절 · ${S.lyrics.length.toLocaleString()}자`),
      foreign.trim() ? h('p', { class: 'mu-fit-line is-warn' }, '영어·기호는 부르지 않아요. 한글로 바꿔 써 주세요. (숫자는 한글로 읽어요)') : null,
      longLine ? h('p', { class: 'mu-fit-line is-info' }, '긴 줄은 두 줄로 나누면 더 노래처럼 들려요.') : null);
    renderFoot();
  }

  function renderPaste() {
    if (!S.pasteWarn) { mount(pasteNotice); pasteNotice.hidden = true; return; }
    pasteNotice.hidden = false;
    mount(pasteNotice, h('div', { class: 'notice notice-warn mu-paste-notice', role: 'status' },
      h('strong', null, '📋 붙여 넣은 가사, 직접 쓴 건가요?'),
      h('p', null, '이미 발표된 노래(특히 상업 음원)의 가사는 저작권이 있을 수 있어요. 직접 쓴 가사나 ‘AI로 가사 쓰기’로 만든 새 가사를 써 주세요.'),
      h('button', { type: 'button', class: 'link-btn', onclick: () => { S.pasteWarn = false; renderPaste(); } }, '알겠어요')));
  }

  // ------------------------------------------------------------ 보컬
  function renderVocals() {
    mount(tabSlot, segmented({ options: TABS, value: S.tab, label: '목소리 종류', onChange: (v) => { S.tab = v; saveDraft(); renderVocals(); renderGate(); } }).el);
    if (S.tab === 'mine') { renderMine(); return; }
    const list = templates().filter((t) => tabOfTemplate(t) === S.tab);
    if (!list.length) { mount(voiceGrid, h('p', { class: 'hint' }, appData.loaded ? '목소리가 없어요.' : '목소리 목록을 불러오는 중…')); mount(vocalNote); return; }
    if (!list.some((t) => t.id === S.presetId) && tabOfTemplate(presetById(S.presetId) || {}) === S.tab) S.presetId = list[0].id;
    mount(voiceGrid, list.map((t) => {
      const on = S.presetId === t.id;
      const b = h('button', { type: 'button', role: 'radio', 'aria-checked': String(on), class: `mu-vcard ${on ? 'is-active' : ''}`,
        onclick: () => { S.presetId = t.id; S.archetype = null; saveDraft(); renderVocals(); renderInfo(); renderFoot(); } },
      portrait(t, 'mu-vcard-portrait'),
      h('span', { class: 'mu-vcard-name' }, shortName(t)),
      h('span', { class: 'mu-vcard-desc' }, String(t.name || '').split(' ').slice(0, -1).join(' ')));
      b.style.setProperty('--tint', sanitizeColor(t.color));
      return b;
    }));
    voiceGrid.onkeydown = radioKeys;
    const cur = presetById(S.presetId);
    mount(vocalNote, cur && tabOfTemplate(cur) === S.tab ? `고른 목소리: ${cur.name}` : '목소리를 하나 골라 주세요.');
  }

  function radioKeys(e) {
    const keys = { ArrowRight: 1, ArrowDown: 1, ArrowLeft: -1, ArrowUp: -1 };
    if (!(e.key in keys)) return;
    const list = Array.from(voiceGrid.querySelectorAll('[role="radio"]:not([disabled])'));
    const i = list.indexOf(document.activeElement);
    if (i < 0) return;
    e.preventDefault();
    list[(i + keys[e.key] + list.length) % list.length].focus();
  }

  function renderMine() {
    const m = M();
    const local = isLocal();
    const elig = (v) => (local ? m?.localVoiceEligibility?.(v) : m?.voiceEligibility?.(v)) || { ok: false, reason: '' };
    const rows = S.voices.filter((v) => v.engine !== 'device').map((v) => ({ v, e: elig(v) }));
    rows.sort((a, b) => Number(b.e.ok) - Number(a.e.ok));
    const eligible = rows.filter((r) => r.e.ok);
    if (S.voiceId && !eligible.some((r) => r.v.id === S.voiceId)) S.voiceId = null;
    if (!S.voiceId && eligible.length) S.voiceId = eligible[0].v.id;
    mount(voiceGrid, rows.length ? h('div', { class: 'row-list mu-voice-list' }, rows.map(({ v, e }) => {
      const on = S.voiceId === v.id;
      return h('button', { type: 'button', role: 'radio', 'aria-checked': String(on), disabled: !e.ok,
        class: `row-item mu-voice-row ${on ? 'is-selected' : ''}`,
        onclick: () => { S.voiceId = v.id; saveDraft(); renderMine(); renderGate(); } },
      h('span', { class: 'avatar avatar-sm', 'aria-hidden': 'true', style: { background: sanitizeColor(v.color) } }, v.emoji || '🙂'),
      h('span', { class: 'row-main' }, h('span', { class: 'row-title' }, v.name || '내 목소리'), h('span', { class: 'row-sub mu-wrap' }, e.reason)),
      h('span', { class: 'mu-radio', 'aria-hidden': 'true' }, on ? '●' : '○'));
    })) : h('div', { class: 'mu-mine-empty' },
      h('p', { class: 'muted' }, '아직 등록한 내 목소리가 없어요.'),
      h('a', { class: 'btn btn-outline', href: '#add-voice' }, '🎙️ 내 목소리 등록하기 ›')));
    voiceGrid.onkeydown = radioKeys;
    mount(vocalNote, local
      ? '본인 목소리이거나 동의를 받고 등록한 목소리만 써 주세요. 기기 안 복제 목소리는 노래 만드는 데 시간이 더 걸려요.'
      : '🧪 온라인 엔진의 ‘내 목소리’는 실험 기능이에요: 기본 보컬로 만든 뒤 보컬만 내 목소리로 바꿔요(크레딧이 더 들어요).');
  }

  async function loadVoices() {
    try { S.voices = await ctx.listVoices(); } catch { S.voices = []; }
    if (S.tab === 'mine') renderMine();
    renderFoot();
  }

  // ------------------------------------------------------------ 고급(온라인 엔진)
  function renderAdvanced() {
    onlineToggle.checked = S.onlineEnabled;
    if (!S.onlineEnabled) { mount(engineSlot); return; }
    mount(engineSlot,
      h('div', { class: 'field' }, h('span', { class: 'field-label' }, '이번 노래를 만들 엔진'),
        segmented({ options: [{ id: 'local', label: '앱 안 (기본)' }, { id: 'eleven', label: 'ElevenLabs 🌐' }], value: S.engine, label: '엔진',
          onChange: (v) => { S.engine = v; saveDraft(); refreshAll(); } }).el),
      h('p', { class: 'hint' }, S.engine === 'eleven'
        ? 'ElevenLabs가 노래 전체를 새로 만들어요(실제 가수 같은 음색). 인터넷·유료 요금제·내 키가 필요하고 크레딧이 들어요.'
        : '앱 안 엔진: 이 기기에서 만들어요. 인터넷·키·요금이 필요 없어요.'));
  }

  function refreshAll() {
    renderAdvanced(); renderInfo(); renderVocals(); renderStyleCheck(); renderFit(); renderGate();
  }

  // ------------------------------------------------------------ 만들기
  function collectParams() {
    const local = isLocal();
    const vocal = S.tab === 'mine' ? { voiceId: S.voiceId }
      : local ? { preset: S.presetId, archetype: S.archetype || undefined } : { archetype: S.archetype || 'ballad-female' };
    return {
      engine: local ? 'local' : 'eleven',
      title: S.title.trim(), topic: S.topic.trim(), lyrics: S.lyrics, style: local ? '' : S.style.trim(),
      genre: S.genre, mood: S.mood, tempo: S.tempo, keyShift: S.keyShift, vocal, lengthSec: S.lengthSec,
      seed: 1 + Math.floor(Math.random() * 1e6),
    };
  }

  function vocalInfo(params) {
    if (params.vocal?.voiceId) {
      const v = S.voices.find((x) => x.id === params.vocal.voiceId);
      return { name: v ? `${v.name} (내 목소리)` : '내 목소리', emoji: v?.emoji || '🎙️', color: v?.color || '#E9ECEF', gender: v?.gender, age: v?.age };
    }
    const t = params.engine === 'local' ? presetById(params.vocal?.preset) : null;
    if (t) return { name: t.name, emoji: t.emoji || '🎵', color: t.color || '#E5DBFF', gender: t.gender, age: t.age, presetId: t.id };
    const a = mdata().archetypes.find((x) => x.id === params.vocal?.archetype) || {};
    return { name: a.label || '보컬', emoji: a.emoji || '🎵', color: a.color || '#E5DBFF' };
  }

  function paintStages(stage) {
    const order = isCover() ? cover.stages() : isLocal() ? [['melody', '멜로디'], ['voice', '목소리'], ['accomp', '반주'], ['mix', '믹스']] : [['plan', '구성'], ['compose', '작곡'], ['mix', '마무리']];
    const idx = order.findIndex(([id]) => id === stage);
    mount(stageRow, order.map(([id, label], i) => h('li', { class: `${i < idx || stage === 'done' ? 'is-done' : ''} ${i === idx ? 'is-now' : ''}` }, label)));
  }

  async function generateCover() {
    if (S.controller) return;
    const g = gate();
    if (!g.ok) { toast(g.reason); return; }
    const reason = cover.reason() || vocalReason();
    if (reason) { toast(reason); return; }
    const vocal = S.tab === 'mine' ? { voiceId: S.voiceId } : { preset: S.presetId };
    const needsModel = S.tab !== 'mine' || selectedVoice()?.engine === 'supertonic';
    if (needsModel && g.kind === 'model') {
      try { await ctx.ensureBaseModel(); } catch { return; }
      if (modelState() !== 'ready') return;
    }
    S.controller = new AbortController();
    bar.set(0.02, '준비하는 중…');
    paintStages(cover.stages()[0][0]);
    renderFoot();
    try {
      const { r, params } = await cover.run({
        vocal, signal: S.controller.signal,
        onProgress: (p) => { bar.set(p?.ratio ?? 0, `${p?.label || ''} ${Math.round((p?.ratio || 0) * 100)}%`); paintStages(p?.stage); },
      });
      if (S.controller.signal.aborted) { URL.revokeObjectURL(r.url); throw Object.assign(new Error('취소했어요.'), { name: 'AbortError', code: 'aborted' }); }
      const info = vocalInfo({ engine: 'local', vocal });
      const base = cover.refName().replace(/\.[a-z0-9]{2,5}$/i, '');
      showResult({
        id: makeId('song'), title: `${base || '내 노래'} (새 가사)`, params: { ...params, engine: 'local', vocal }, ...info,
        blob: r.blob, url: r.url, mimeType: r.mimeType, durationMs: r.durationMs, lyricsTimings: r.lyricsTimings, sections: r.sections,
        vocalMode: r.vocalMode, notice: r.withAccomp ? null : '반주 없이 목소리만 만들었어요.', createdAt: Date.now(), engine: 'local', cover: true,
        key: r.key, bpm: null, renderMs: r.stats?.totalMs || null, notes: r.notes,
      }, { scroll: true });
      await saveSong(S.result);
      toast('새 가사로 불렀어요! 🎤', 'success');
    } catch (err) {
      if (!err?.silent) handleError(err);
    } finally {
      S.controller = null;
      renderFoot();
    }
  }

  async function generate({ same = false, newMelody = false } = {}) {
    if (isCover() && !(same || newMelody)) { generateCover(); return; }
    if (S.controller) return;
    const g = gate();
    if (!g.ok) { if (g.kind === 'key') goSettingsAi(); else toast(g.reason); return; }
    let params;
    if ((same || newMelody) && S.lastParams) params = { ...S.lastParams, seed: newMelody ? 1 + Math.floor(Math.random() * 1e6) : S.lastParams.seed };
    else { const r = formReason(); if (r) { toast(r); return; } params = collectParams(); }
    if (params.engine === 'local' && g.kind === 'model') {
      try { await ctx.ensureBaseModel(); } catch { return; }
      if (modelState() !== 'ready') return;
    }
    S.controller = new AbortController();
    bar.set(0.02, '준비하는 중…');
    paintStages(params.engine === 'local' ? 'melody' : 'plan');
    renderFoot();
    try {
      const r = await ctx.call('music.compose', params, {
        signal: S.controller.signal,
        onProgress: (p) => { bar.set(p?.ratio ?? 0, `${p?.label || ''} ${Math.round((p?.ratio || 0) * 100)}%`); paintStages(p?.stage); },
      });
      if (!r || (!r.url && !r.blob)) throw new Error('노래를 만들지 못했어요.');
      const info = vocalInfo(params);
      S.lastParams = { ...params };
      showResult({
        id: makeId('song'), title: params.title || '제목 없는 노래', params, ...info,
        blob: r.blob, url: r.url || URL.createObjectURL(r.blob), mimeType: r.mimeType || r.blob?.type || 'audio/mpeg',
        durationMs: r.durationMs, lyricsTimings: r.lyricsTimings || null, sections: r.sections || [],
        vocalMode: r.vocalMode, notice: r.notice || null, createdAt: Date.now(), engine: r.engine || params.engine,
        key: r.key || null, bpm: r.bpm || null, renderMs: r.stats?.totalMs || null,
        notes: r.song ? { bpm: r.song.bpm, notes: r.song.notes.map((n) => ({ s: n.syllable, m: n.midi, b: n.startBeat, d: n.beats })) } : null,
      }, { scroll: true });
      await saveSong(S.result);
      toast('노래가 완성됐어요! 🎉', 'success');
      if (r.notice) toast(r.notice, 'info', { duration: 9000 });
    } catch (err) {
      handleError(err);
    } finally {
      S.controller = null;
      renderFoot();
    }
  }

  function handleError(err) {
    if (err?.name === 'AbortError' || err?.code === 'aborted') { toast('노래 만들기를 취소했어요.'); return; }
    const code = err?.code;
    if (code === 'bad-prompt' || code === 'bad-plan') { openRefusedSheet(err); return; }
    if (code === 'artist-name') { renderStyleCheck(); styleIn.focus(); toast(err.message, 'error'); return; }
    if (code === 'no-model') { toast(err.message, 'error', { duration: 8000, action: { label: '받기', onClick: () => ctx.ensureBaseModel?.().then(renderGate).catch(() => {}) } }); return; }
    if (code === 'invalid-key' || code === 'no-key') {
      toast(err.message, 'error', { duration: 8000, action: { label: '설정 열기', onClick: goSettingsAi } });
      return;
    }
    toastError(err);
  }

  function suggestionText(s) {
    if (!s) return '';
    if (typeof s === 'string') return s;
    const c = Array.isArray(s.chunks) ? s.chunks[0] : null;
    if (c?.positive_styles?.length) return c.positive_styles.join(', ');
    return '';
  }

  function openRefusedSheet(err) {
    const sug = suggestionText(err.suggestion);
    const useBtn = sug ? h('button', { type: 'button', class: 'btn btn-primary' }, '이 표현으로 느낌 바꾸기') : null;
    const sheet = openSheet({
      title: '이대로는 만들 수 없어요', size: 'sheet-sm',
      body: h('div', { class: 'stack' },
        h('p', null, err.message),
        h('p', { class: 'muted small' }, '가사·‘원하는 느낌’에 실제 가수 이름이나 기존 노래의 가사가 없는지 확인해 주세요. 앱 안 엔진으로 바꿔 만들 수도 있어요.'),
        sug ? h('div', { class: 'mu-suggest' }, h('p', { class: 'field-label' }, 'ElevenLabs가 제안한 표현 (영어)'), h('blockquote', { class: 'line-quote mu-wrap' }, sug)) : null),
      footer: [h('button', { type: 'button', class: 'btn btn-ghost', onclick: () => sheet.close() }, '닫기'), useBtn],
    });
    useBtn?.addEventListener('click', () => {
      S.style = sug.slice(0, 300); styleIn.value = S.style; saveDraft(); renderStyleCheck();
      sheet.close();
      styleIn.scrollIntoView({ block: 'center', behavior: 'smooth' });
      toast('‘원하는 느낌’을 제안된 표현으로 바꿨어요. 다시 만들어 보세요.');
    });
  }

  // ------------------------------------------------------------ 결과 카드 + 가라오케 + 멜로디 보기
  let raf = 0;
  let resultEls = null;
  const playKey = () => (S.result ? `music:${S.result.id}` : '');

  function showResult(song, { scroll = false } = {}) {
    const old = S.result;
    if (old?.url && old.url !== song.url && !ctx.player?.uses?.(old.url)) setTimeout(() => URL.revokeObjectURL(old.url), 1500);
    S.result = song;
    renderResult();
    if (scroll) requestAnimationFrame(() => resultSlot.scrollIntoView({ block: 'start', behavior: 'smooth' }));
  }

  function noteView(nv) {
    if (!nv?.notes?.length) return null;
    const ns = nv.notes;
    const lo = Math.min(...ns.map((n) => n.m)) - 1, hi = Math.max(...ns.map((n) => n.m)) + 1;
    const end = Math.max(...ns.map((n) => n.b + n.d));
    const start = Math.min(...ns.map((n) => n.b));
    const pxB = 26, rowH = 9;
    const W = Math.ceil((end - start) * pxB) + 20, H = (hi - lo + 1) * rowH + 24;
    const NS = 'http://www.w3.org/2000/svg';
    const svg = document.createElementNS(NS, 'svg');
    svg.setAttribute('viewBox', `0 0 ${W} ${H}`); svg.setAttribute('width', String(W)); svg.setAttribute('height', String(H));
    svg.setAttribute('role', 'img'); svg.setAttribute('aria-label', '멜로디 악보(음 높이와 길이)');
    for (let b = Math.ceil(start / 4) * 4; b <= end; b += 4) {
      const ln = document.createElementNS(NS, 'line');
      const x = 10 + (b - start) * pxB;
      ln.setAttribute('x1', x); ln.setAttribute('x2', x); ln.setAttribute('y1', 0); ln.setAttribute('y2', H); ln.setAttribute('class', 'mu-nv-bar');
      svg.append(ln);
    }
    for (const n of ns) {
      const x = 10 + (n.b - start) * pxB, y = 12 + (hi - n.m) * rowH;
      const r = document.createElementNS(NS, 'rect');
      r.setAttribute('x', x); r.setAttribute('y', y); r.setAttribute('width', Math.max(4, n.d * pxB - 2)); r.setAttribute('height', rowH - 1); r.setAttribute('rx', 3);
      r.setAttribute('class', 'mu-nv-note');
      const t = document.createElementNS(NS, 'text');
      t.setAttribute('x', x + 1); t.setAttribute('y', y - 2); t.setAttribute('class', 'mu-nv-syl'); t.textContent = n.s;
      svg.append(r, t);
    }
    return h('div', { class: 'mu-notes', tabindex: '0', 'aria-label': '멜로디 보기 (옆으로 밀어서 보기)' }, svg);
  }

  function renderResult() {
    const r = S.result;
    if (!r) { mount(resultSlot); resultEls = null; return; }
    const playBtn = h('button', { type: 'button', class: 'mu-play', 'aria-label': '노래 재생' }, '▶');
    const time = h('span', { class: 'mu-time' }, `0:00 / ${formatTime((r.durationMs || 0) / 1000)}`);
    const seek = h('input', { type: 'range', class: 'mu-seek', min: '0', max: '1000', value: '0', step: '1', 'aria-label': '재생 위치' });
    const lyricBox = h('div', { class: 'mu-karaoke', 'aria-label': '가사' });
    const lineEls = [];
    const tm = r.lyricsTimings;
    if (tm?.lines?.length) {
      let lastSec = null;
      for (const ln of tm.lines) {
        if (ln.section !== lastSec) {
          lastSec = ln.section;
          const lab = String(ln.section || '').replace(/^\[|\]$/g, '');
          if (lab) lyricBox.append(h('p', { class: 'mu-k-section' }, sectionKo(lab)));
        }
        const units = ln.syllables?.length ? ln.syllables : ln.words?.length ? ln.words : null;
        const spans = units ? units.map((w) => h('span', { class: 'mu-k-word', dataset: { s: String(w.startMs), e: String(w.endMs) } }, w.text)) : null;
        let content = ln.text;
        if (spans) {
          content = ln.syllables?.length
            ? spans.flatMap((sp, i) => (units[i].space ? [sp, ' '] : [sp]))
            : spans.flatMap((sp, i) => (i ? [' ', sp] : [sp]));
        }
        const lineEl = h('button', { type: 'button', class: 'mu-k-line', dataset: { s: String(ln.startMs), e: String(ln.endMs) }, onclick: () => playFrom(Math.max(0, ln.startMs - 300)) }, content);
        lineEls.push({ el: lineEl, s: ln.startMs, e: ln.endMs, words: spans ? spans.map((w) => ({ el: w, s: Number(w.dataset.s), e: Number(w.dataset.e) })) : [] });
        lyricBox.append(lineEl);
      }
      if (tm.approximate) lyricBox.append(h('p', { class: 'hint' }, '가사 위치는 구역 단위로 맞추고, 줄 위치는 대략이에요.'));
    } else {
      for (const s of r.sections || []) {
        lyricBox.append(h('p', { class: 'mu-k-section' }, s.label || ''));
        for (const l of s.lines || []) lyricBox.append(h('p', { class: 'mu-k-line is-static' }, l));
      }
    }
    const isWav = /wav/i.test(r.mimeType || r.blob?.type || '');
    const local = r.engine === 'local';
    const saveBtn = h('button', { type: 'button', class: 'btn btn-primary btn-lg' }, '⬇ 저장');
    const shareBtn = typeof navigator.canShare === 'function' ? h('button', { type: 'button', class: 'btn btn-outline btn-lg' }, '📤 공유') : null;
    const melodyBtn = local && r.params && !r.cover ? h('button', { type: 'button', class: 'btn btn-outline btn-lg' }, '🎲 다른 멜로디로') : null;
    const againBtn = h('button', { type: 'button', class: 'btn btn-outline btn-lg' }, r.cover ? '🔁 지금 설정으로 다시 부르기' : local ? '🔁 다시 만들기' : '🔁 다시 만들기 (같은 가사)');
    const canAgain = r.cover ? isCover() && cover.hasRef() : Boolean(r.params);
    const notesBtn = r.notes ? h('button', { type: 'button', class: 'link-btn mu-notes-btn', 'aria-expanded': String(S.showNotes) }, S.showNotes ? '🎼 멜로디 접기' : '🎼 멜로디 보기') : null;
    const tile = portrait({ gender: r.gender, age: r.age, emoji: r.emoji || '🎵', color: r.color, name: r.name }, 'mu-r-tile');
    const meta = [r.name, r.key ? `${r.key}` : '', r.bpm ? `${r.bpm} BPM` : '', r.durationMs ? formatTime(r.durationMs / 1000) : ''].filter(Boolean).join(' · ');
    mount(resultSlot, h('section', { class: 'card mu-result', 'aria-label': '만든 노래' },
      h('div', { class: 'mu-r-head' }, tile,
        h('div', { class: 'mu-r-titles' },
          h('h2', { class: 'mu-r-title' }, r.title || '제목 없는 노래'),
          h('p', { class: 'mu-r-sub' }, meta)),
        h('span', { class: 'ai-badge mu-ai-badge' }, AI_LABEL)),
      r.notice ? h('p', { class: 'notice notice-warn mu-wrap' }, r.notice) : null,
      r.vocalMode === 'my-voice' && !local ? h('p', { class: 'hint' }, '🧪 내 목소리로 바꾼 실험 결과예요. 음정이 흔들리는 부분이 있을 수 있어요.') : null,
      h('div', { class: 'mu-player' }, playBtn, h('div', { class: 'mu-player-line' }, seek, time)),
      lyricBox,
      notesBtn,
      S.showNotes && r.notes ? noteView(r.notes) : null,
      h('div', { class: `btn-row ${shareBtn ? 'btn-row-2' : ''} mu-r-actions` }, saveBtn, shareBtn),
      h('div', { class: `btn-row ${melodyBtn ? 'btn-row-2' : ''} mu-r-actions` }, melodyBtn, canAgain ? againBtn : null),
      h('p', { class: 'hint' }, r.cover
        ? '기준 노래의 멜로디·박자에 맞춰, 말하는 목소리를 노래로 바꾼 AI 노래예요. 사람 가수처럼 자연스럽지는 않고, 긴 음이나 빠른 부분에서 기계 느낌이 나요. 나눈 반주에는 원곡 목소리가 조금 남을 수 있어요. 권리가 있는 노래만 쓰고, 공유할 때 AI로 만들었다고 밝혀 주세요.'
        : local
        ? '말하는 목소리를 멜로디에 맞춰 바꾼 AI 노래예요. 사람 가수처럼 자연스럽지는 않고, 긴 음에서 기계 느낌이 날 수 있어요. 공유할 때 AI로 만들었다고 밝혀 주세요.'
        : 'AI로 만든 노래예요. 공유할 때 AI로 만들었다고 밝혀 주세요.')));
    resultEls = { playBtn, time, seek, lineEls };
    playBtn.addEventListener('click', togglePlay);
    seek.addEventListener('change', () => {
      const dur = (ctx.player?.audio?.duration || (r.durationMs || 0) / 1000) * 1000;
      playFrom((Number(seek.value) / 1000) * dur);
    });
    saveBtn.addEventListener('click', () => openSaveSheet(r, isWav));
    shareBtn?.addEventListener('click', () => withLoading(shareBtn, () => shareSong(r)));
    melodyBtn?.addEventListener('click', () => { if (!S.lastParams && r.params) S.lastParams = { ...r.params }; generate({ newMelody: true }); });
    againBtn.addEventListener('click', () => {
      if (r.cover) { generateCover(); return; }
      if (local) { generate(); return; } // 지금 고른 설정(음 높이·빠르기·목소리 등)으로 다시
      if (!S.lastParams && r.params) S.lastParams = { ...r.params };
      generate({ same: true });
    });
    notesBtn?.addEventListener('click', () => { S.showNotes = !S.showNotes; renderResult(); });
    syncPlayer();
  }

  function sectionKo(lab) {
    const t = lab.toLowerCase();
    if (t.startsWith('verse')) return `${(lab.match(/\d+/) || ['1'])[0]}절`;
    if (t.startsWith('pre')) return '프리코러스';
    if (t.startsWith('chorus')) return '후렴';
    if (t.startsWith('bridge')) return '브릿지';
    if (t.startsWith('intro')) return '인트로';
    if (t.startsWith('outro')) return '아웃트로';
    return lab;
  }

  async function playFrom(ms = 0) {
    const r = S.result;
    if (!r) return;
    try {
      if (ctx.player.current?.key === playKey()) { ctx.player.seekMs(ms); return; }
      await ctx.player.play({ url: r.url, title: r.title, subtitle: `🎵 ${r.name || '노래'}`, owner: 'music', key: playKey(), startMs: ms });
    } catch (err) { toastError(err); }
  }
  function togglePlay() {
    if (ctx.player.current?.key === playKey()) { ctx.player.toggle(); return; }
    playFrom(0);
  }

  function syncPlayer() {
    if (!resultEls) return;
    const mine = ctx.player?.current?.key === playKey();
    const playing = mine && ctx.player.isPlaying(playKey());
    resultEls.playBtn.textContent = playing ? '❚❚' : '▶';
    resultEls.playBtn.setAttribute('aria-label', playing ? '일시정지' : '노래 재생');
    resultEls.playBtn.classList.toggle('is-playing', playing);
    paintTime(mine ? ctx.player.audio.currentTime * 1000 : 0);
    cancelAnimationFrame(raf);
    if (playing) {
      const loop = () => {
        if (!resultEls || !ctx.player.isPlaying(playKey())) return;
        paintTime(ctx.player.audio.currentTime * 1000);
        raf = requestAnimationFrame(loop);
      };
      raf = requestAnimationFrame(loop);
    }
  }

  let lastActive = -1;
  function paintTime(ms) {
    if (!resultEls) return;
    const r = S.result;
    const durS = Number.isFinite(ctx.player?.audio?.duration) && ctx.player.current?.key === playKey() ? ctx.player.audio.duration : (r.durationMs || 0) / 1000;
    resultEls.time.textContent = `${formatTime(ms / 1000)} / ${formatTime(durS)}`;
    const frac = durS ? Math.min(1, ms / 1000 / durS) : 0;
    if (document.activeElement !== resultEls.seek) resultEls.seek.value = String(Math.round(frac * 1000));
    resultEls.seek.style.setProperty('--fill', `${frac * 100}%`);
    let active = -1;
    resultEls.lineEls.forEach((ln, i) => {
      const on = ms >= ln.s - 150 && ms < Math.max(ln.e, ln.s + 300) + 250;
      if (on && active < 0) active = i;
      ln.el.classList.toggle('is-past', ms >= ln.e + 250 && !on);
      ln.el.classList.toggle('is-active', on && active === i);
      for (const w of ln.words) {
        w.el.classList.toggle('is-sung', ms >= w.s);
        w.el.classList.toggle('is-now', ms >= w.s && ms < w.e);
      }
    });
    if (active >= 0 && active !== lastActive) {
      lastActive = active;
      const box = resultEls.lineEls[active].el;
      const rect = box.getBoundingClientRect();
      const footH = parseFloat(getComputedStyle(document.documentElement).getPropertyValue('--foot-h')) || 0;
      if (rect.bottom > window.innerHeight - footH - 80 || rect.top < 120) box.scrollIntoView({ block: 'center', behavior: 'smooth' });
    }
  }

  // ------------------------------------------------------------ 저장·공유
  const fileBase = (r) => `${sanitizeFilename(r.title || '노래')}_AI노래`;

  async function getMp3(r) {
    if (!/wav/i.test(r.mimeType || r.blob?.type || '')) return r.blob;
    return ctx.call('toMp3', r.blob);
  }
  async function getWav(r) {
    if (/wav/i.test(r.mimeType || r.blob?.type || '')) return r.blob;
    return ctx.call('music.toWav', r.blob);
  }

  function openSaveSheet(r, isWav) {
    const item = (emoji, label, sub) => h('button', { type: 'button', class: 'menu-item' },
      h('span', { class: 'menu-emoji', 'aria-hidden': 'true' }, emoji), h('span', null, h('strong', null, label), h('small', null, sub)));
    const mp3 = item('🎧', 'MP3로 저장', isWav ? '용량이 작아요 (모노로 저장돼요)' : '원본 그대로 · 스테레오 · 공유하기 좋아요');
    const wav = item('🎵', 'WAV로 저장', isWav ? '원본 그대로 · 스테레오 · 파일이 커요' : '스테레오 무손실 변환 · 파일이 커요');
    const sheet = openSheet({
      title: '노래 저장하기', subtitle: r.title, size: 'sheet-sm',
      body: h('div', { class: 'stack' },
        h('p', { class: 'notice ai-notice' }, h('span', { class: 'ai-badge' }, AI_LABEL), ' AI로 만든 노래예요. 공유할 때 AI로 만들었다고 밝혀 주세요.'),
        h('div', { class: 'menu-list' }, mp3, wav)),
    });
    const run = (btn, fmt) => withLoading(btn, async () => {
      try {
        const blob = fmt === 'mp3' ? await getMp3(r) : await getWav(r);
        if (!blob) throw new Error('저장할 소리가 없어요.');
        downloadBlob(blob, `${fileBase(r)}.${fmt}`);
        toast(`${fmt.toUpperCase()} 파일을 저장했어요.`, 'success');
        sheet.close();
      } catch (err) { toastError(err); }
    });
    mp3.addEventListener('click', () => run(mp3, 'mp3'));
    wav.addEventListener('click', () => run(wav, 'wav'));
  }

  async function shareSong(r) {
    try {
      let blob = await getMp3(r);
      let file = new File([blob], `${fileBase(r)}.mp3`, { type: blob.type || 'audio/mpeg' });
      if (!navigator.canShare({ files: [file] })) {
        blob = await getWav(r);
        file = new File([blob], `${fileBase(r)}.wav`, { type: 'audio/wav' });
      }
      if (!navigator.canShare({ files: [file] })) throw new Error('이 기기에서는 파일 공유를 지원하지 않아요. ‘저장’을 이용해 주세요.');
      await navigator.share({ files: [file], title: r.title, text: `${r.title} (${AI_LABEL})` });
    } catch (err) { if (err?.name !== 'AbortError') toastError(err); }
  }

  // ------------------------------------------------------------ 내 노래 (store 'songs')
  async function saveSong(r) {
    if (!S.songsOk) return;
    try {
      await ctx.store.put('songs', {
        id: r.id, title: r.title, params: r.params, lyrics: r.params?.lyrics || '', sections: r.sections,
        name: r.name, emoji: r.emoji, color: r.color, gender: r.gender, age: r.age,
        audio: r.blob, mimeType: r.mimeType, durationMs: r.durationMs, lyricsTimings: r.lyricsTimings,
        vocalMode: r.vocalMode, notice: r.notice, aiLabel: AI_LABEL, createdAt: r.createdAt,
        engine: r.engine, key: r.key, bpm: r.bpm, notes: r.notes, cover: !!r.cover,
      });
      ctx.emit('songs-changed');
      renderSongs();
    } catch (err) {
      console.warn('songs.put', err);
      toast('노래는 만들었지만 보관함에 저장하지 못했어요. ‘저장’으로 파일을 남겨 주세요.', 'error');
    }
  }

  async function renderSongs() {
    let songs = [];
    try { songs = (await ctx.store.list('songs')) || []; S.songsOk = true; } catch (err) {
      console.warn('songs.list', err);
      S.songsOk = false;
    }
    songsSec.hidden = !S.songsOk || !songs.length;
    songs.sort((a, b) => (b.createdAt || 0) - (a.createdAt || 0));
    mount(songsList, songs.slice(0, 20).map((s) => {
      const hasAudio = s.audio instanceof Blob;
      const open = h('button', { type: 'button', class: 'row-link mu-song-open', disabled: !hasAudio, onclick: () => openSong(s) },
        h('span', { class: 'avatar avatar-sm', 'aria-hidden': 'true', style: { background: sanitizeColor(s.color, '#E5DBFF') } }, s.emoji || '🎵'),
        h('span', { class: 'row-main' },
          h('span', { class: 'row-title' }, `${s.cover ? '🎤' : '🎵'} ${s.title || '노래'}`),
          h('span', { class: 'row-sub' }, [s.name, s.durationMs ? formatTime(s.durationMs / 1000) : '', formatDate(s.createdAt), hasAudio ? '' : '소리 파일 없음'].filter(Boolean).join(' · '))));
      const del = h('button', { type: 'button', class: 'icon-btn', 'aria-label': `${s.title || '노래'} 지우기`, onclick: () => removeSong(s) }, '🗑');
      return h('div', { class: 'row-item mu-song-row' }, open, del);
    }));
  }

  function openSong(s) {
    if (!(s.audio instanceof Blob)) { toast('이 노래의 소리 파일이 없어요.'); return; }
    if (S.result?.id === s.id) { resultSlot.scrollIntoView({ block: 'start', behavior: 'smooth' }); return; }
    S.lastParams = s.params ? { ...s.params } : null;
    showResult({
      id: s.id, title: s.title, params: s.params, name: s.name, emoji: s.emoji, color: s.color, gender: s.gender, age: s.age,
      blob: s.audio, url: URL.createObjectURL(s.audio), mimeType: s.mimeType || s.audio.type, durationMs: s.durationMs,
      lyricsTimings: s.lyricsTimings, sections: s.sections || [], vocalMode: s.vocalMode, notice: s.notice, createdAt: s.createdAt,
      engine: s.engine || (s.params?.engine) || 'eleven', key: s.key, bpm: s.bpm, notes: s.notes, cover: !!s.cover,
    }, { scroll: true });
  }

  async function removeSong(s) {
    const ok = await confirmSheet({ title: '이 노래를 지울까요?', message: `‘${s.title || '노래'}’를 이 기기에서 지워요. 되돌릴 수 없어요.`, okLabel: '지우기', danger: true });
    if (!ok) return;
    try {
      await ctx.store.remove('songs', s.id);
      if (S.result?.id === s.id) { if (ctx.player.current?.key === playKey()) ctx.player.stop(true); S.result = null; renderResult(); }
      renderSongs();
      toast('노래를 지웠어요.');
    } catch (err) { toastError(err); }
  }

  // ------------------------------------------------------------ AI 가사 (선택, 온라인)
  async function writeLyrics() {
    if (S.lyricsController) return;
    if (S.lyrics.trim()) {
      const ok = await confirmSheet({ title: '가사를 새로 쓸까요?', message: '지금 쓴 가사는 AI가 쓴 새 가사로 바뀌어요.', okLabel: '새로 쓰기' });
      if (!ok) return;
    }
    const before = S.lyrics;
    const d = mdata();
    S.lyricsController = new AbortController();
    try {
      await withLoading(aiBtn, async () => {
        const genreLabel = labelOf(isLocal() ? d.localGenres : d.genres, S.genre);
        const estSec = isLocal() ? 40 : S.lengthSec;
        const r = await ctx.call('ai.writeLyrics', {
          topic: S.topic.trim() || S.title.trim(), title: S.title.trim(), mood: labelOf(d.moods, S.mood), genre: genreLabel,
          lengthSec: estSec, style: !isLocal() && S.styleCheck?.ok && S.styleCheck?.kind !== 'maybe-artist' ? S.style.trim() : '',
        }, { signal: S.lyricsController.signal });
        if (!r?.text) throw new Error('가사를 만들지 못했어요.');
        mount(aiServed, aiServedInfo(r));
        S.lyrics = r.text.slice(0, LYRICS_MAX);
        lyricsIn.value = S.lyrics;
        if (!S.title.trim() && r.title) { S.title = r.title; titleIn.value = r.title; }
        S.pasteWarn = false;
        saveDraft(); renderPaste(); renderFit();
        toast('새로 쓴 가사예요. 마음대로 고쳐 보세요.', 'success', {
          duration: 7000,
          action: before.trim() ? { label: '되돌리기', onClick: () => { S.lyrics = before; lyricsIn.value = before; saveDraft(); renderFit(); } } : undefined,
        });
      }, '가사 쓰는 중…');
    } catch (err) { toastError(err); } finally { S.lyricsController = null; renderGate(); }
  }

  // ------------------------------------------------------------ 이벤트
  titleIn.addEventListener('input', () => { S.title = titleIn.value; saveDraft(); });
  topicIn.addEventListener('input', () => { S.topic = topicIn.value; saveDraft(); });
  keyDown.addEventListener('click', () => { S.keyShift = Math.max(-KEY_RANGE, S.keyShift - 1); saveDraft(); renderKey(); });
  keyUp.addEventListener('click', () => { S.keyShift = Math.min(KEY_RANGE, S.keyShift + 1); saveDraft(); renderKey(); });
  lenIn.addEventListener('input', () => { S.lengthSec = Number(lenIn.value) || 60; renderLen(); renderFit(); saveDraft(); });
  styleIn.addEventListener('input', () => { S.style = styleIn.value; saveDraft(); renderStyleCheck(); });
  lyricsIn.addEventListener('input', () => { S.lyrics = lyricsIn.value; saveDraft(); renderFit(); });
  lyricsIn.addEventListener('paste', (e) => {
    const t = e.clipboardData?.getData('text') || '';
    if (t.split(/\n/).filter((x) => x.trim()).length >= 4 || t.length >= 80) { S.pasteWarn = true; renderPaste(); }
  });
  aiBtn.addEventListener('click', writeLyrics);
  shapeBtn.addEventListener('click', () => {
    const shape = '[1절]\n\n\n[후렴]\n\n\n[2절]\n\n\n[후렴]\n';
    if (S.lyrics.trim()) {
      const add = `\n\n${shape}`;
      if (S.lyrics.length + add.length > LYRICS_MAX) { toast('가사가 너무 길어요.'); return; }
      S.lyrics = `${S.lyrics.replace(/\s+$/, '')}${add}`;
    } else S.lyrics = shape;
    lyricsIn.value = S.lyrics;
    saveDraft(); renderFit();
    lyricsIn.focus();
    const pos = S.lyrics.indexOf('[1절]\n') >= 0 && !S.lyrics.replace(shape, '').trim() ? 6 : S.lyrics.length;
    lyricsIn.setSelectionRange(pos, pos);
  });
  onlineToggle.addEventListener('change', async () => {
    S.onlineEnabled = onlineToggle.checked;
    if (!S.onlineEnabled) S.engine = 'local';
    try { await ctx.saveSettings({ musicOnlineEngine: S.onlineEnabled }); } catch (err) { toastError(err); }
    saveDraft(); refreshAll();
  });
  cta.addEventListener('click', () => generate());
  cancelBtn.addEventListener('click', () => { S.controller?.abort(); });

  ctx.on('player', syncPlayer);
  ctx.on('player-time', (p) => { if (p?.key === playKey() && !ctx.player.isPlaying(playKey())) paintTime(p.ms); });
  ctx.on('online', renderGate);
  ctx.on('ai', renderGate);
  ctx.on('status', () => { if (!S.controller) renderGate(); });
  ctx.on('settings', (s) => {
    const on = !!s?.musicOnlineEngine;
    if (on !== S.onlineEnabled) { S.onlineEnabled = on; if (!on) S.engine = 'local'; refreshAll(); }
  });
  window.addEventListener('online', renderGate);
  window.addEventListener('offline', renderGate);

  let ready = null;
  const prepare = () => {
    if (!ready) {
      ready = Promise.all([ensureMock(ctx), appData.loaded ? null : loadData().catch(() => null), ctx.loadSettings?.().catch(() => null)]).then(() => {
        S.onlineEnabled = !!ctx.settings?.musicOnlineEngine;
        refreshAll(); renderPaste();
      });
    }
    return ready;
  };

  return {
    init() { renderLen(); prepare(); },
    async show() {
      await prepare();
      await ctx.refreshAi?.().catch(() => {});
      renderGate();
      loadVoices();
      renderSongs();
      syncPlayer();
      if (isCover()) cover.show();
    },
    hide() { cancelAnimationFrame(raf); cover.hide(); },
    generate,
  };
}

export default createMusic;
