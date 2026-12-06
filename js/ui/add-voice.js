// 🎙️ 내 목소리 등록 (#add-voice): 방법 고르기 → 녹음/파일/설명/조합 → 만드는 방법 → 이름·저장
import {
  h, mount, toast, toastError, normalizeSpec, makeId, formatTime, formatBytes, progressBar, chipGroup,
  sanitizeColor, EMOJIS, GENDER_LABEL, AGE_LABEL, errMsg, emptyState, withLoading, swatchRow, segmented,
} from './util.js';
import { data, BASE_STYLE_OPTIONS, templateById } from './data.js';
import { screenHead, screenFoot, bigTile, roundAction } from './layout.js';
import { createSpecEditor } from './spec-editor.js';
import { speak, aiServedInfo } from './voice-common.js';

const PASSAGE = '안녕하세요. 저는 지금 제 목소리를 등록하고 있어요. 오늘은 날씨가 맑아서 산책하기 좋은 날이에요. '
  + '가끔은 천천히, 가끔은 조금 빠르게, 평소에 말하는 그대로 편하게 읽어 볼게요. 하나, 둘, 셋, 넷, 다섯.';
const TEST_LINE = '안녕하세요. 새로 만든 제 목소리예요. 잘 들리나요?';
const MIN_SEC = 10;
const MAX_SEC = 30;

const FLOW = {
  record: ['method', 'capture', 'engine', 'info'],
  file: ['method', 'capture', 'engine', 'info'],
  lookalike: ['method', 'capture', 'match', 'info'],
  design: ['method', 'design', 'info'],
  mix: ['method', 'mix', 'info'],
};
const STEP_NAME = { method: '방법', capture: '목소리', engine: '만드는 방법', match: '닮은 후보', design: '설명', mix: '조합', info: '이름' };
const LOOK_LABEL = '비슷한 목소리 · 정확한 복제 아님';

export function createAddVoice(ctx, el) {
  let S = fresh();
  function fresh() {
    return {
      method: null, step: 0,
      ref: null, refUrl: null,
      rec: null, recStart: 0, recTimer: null, level: 0,
      engine: null, consent: false,
      // mode 'app': 앱 안 AI 설계(기기 안 AI → 온라인 AI → 간단 초안) · 'online': ElevenLabs 목소리 디자인(선택)
      design: { mode: 'app', description: '', sampleText: '안녕하세요. 오늘 하루도 즐겁게 보내세요.', result: null, pick: null, previews: [], onlinePick: null },
      look: { mode: 'record', found: null, foundFor: null, pick: null, consent: false, busy: false, progress: 0, step: '', error: '' },
      mix: { style: 'F1', mixWeights: null, templateId: '', spec: normalizeSpec({}), test: '안녕하세요. 제가 직접 만든 목소리예요.' },
      meta: { name: '', emoji: '🎙️', color: '#E5DBFF', gender: 'female', age: '30s', description: '' },
      saving: false,
    };
  }

  const head = screenHead(ctx, { title: '내 목소리 등록', back: '#voices' });
  const backBtn = head.el.querySelector('.back-btn');
  backBtn.replaceWith(backBtn.cloneNode(true));
  head.el.querySelector('.back-btn').addEventListener('click', () => goBack());
  const dots = h('div', { class: 'step-dots', 'aria-label': '진행 단계' });
  const body = h('div', { class: 'screen-body add-voice' });
  const footHint = h('p', { class: 'foot-hint', id: 'add-voice-hint', 'aria-live': 'polite', hidden: true });
  const primary = h('button', { type: 'button', class: 'btn btn-primary btn-xl btn-block', 'aria-describedby': 'add-voice-hint' }, '다음');
  const foot = screenFoot(footHint, primary);
  mount(el, h('div', { class: 'sticky-top' }, head.el, dots), body, foot);

  const steps = () => (S.method ? FLOW[S.method] : ['method']);
  const stepId = () => steps()[S.step];

  function goBack() {
    if (S.rec) stopRecording(true);
    if (S.step > 0) { S.step -= 1; if (S.step === 0) S.method = null; render(); window.scrollTo(0, 0); return; }
    ctx.back('#voices');
  }
  function next() { S.step = Math.min(S.step + 1, steps().length - 1); render(); window.scrollTo(0, 0); }

  function renderDots() {
    const list = S.method ? FLOW[S.method] : ['method', 'capture', 'engine', 'info'];
    mount(dots, list.map((id, i) => h('span', { class: `step-dot ${i === S.step ? 'is-current' : ''} ${i < S.step ? 'is-done' : ''}` },
      h('span', { class: 'dot', 'aria-hidden': 'true' }), h('span', { class: 'dot-label' }, STEP_NAME[id]))));
  }

  /** 하단 주 버튼. 꺼져 있으면 hint 로 이유를 버튼 위에 한 줄 보여 준다 */
  function setPrimary(label, enabled, onClick, visible = true, hint = '') {
    foot.hidden = !visible;
    primary.textContent = label;
    primary.disabled = !enabled;
    primary.onclick = onClick;
    footHint.textContent = !enabled && hint ? hint : '';
    footHint.hidden = !(!enabled && hint);
    ctx.emit('layout');
  }

  // ------------------------------------------------------------ 단계 1: 방법
  function stepMethod() {
    const designReady = ctx.has('ai.designVoice') && ctx.has('ai.saveDesignedVoice');
    const lookReady = ctx.has('clone.findLookalikes') && ctx.has('clone.createLookalike') && ctx.has('recorder.start');
    const choose = (m) => { S.method = m; S.step = 1; render(); window.scrollTo(0, 0); };
    // 휴대폰처럼 오프라인 복제가 안 되는 기기에서는 ‘닮은 목소리 찾기’를 맨 위에 크게
    const cloneUnsupported = ctx.status().cloneLocal.state === 'unsupported';
    const phoneLike = cloneUnsupported || Boolean(ctx.capabilities().isMobile);
    const cloneNote = cloneUnsupported && !ctx.ai?.eleven ? 'PC 권장' : '';
    const lookTile = bigTile({
      icon: '🪞', title: '닮은 목소리 찾기', sub: '내 목소리와 비슷한 기본 목소리를 찾아요 · 인터넷 없이',
      color: 'teal', cls: 'is-featured', flag: '무료 · 휴대폰 OK',
      onclick: () => choose('lookalike'), disabled: !lookReady, note: lookReady ? '' : '준비 중',
    });
    const tiles = [
      bigTile({ icon: '🎙️', title: '녹음해서 복제', sub: '10~30초 읽기', color: 'violet', onclick: () => choose('record'), disabled: !ctx.has('recorder.start'), note: ctx.has('recorder.start') ? cloneNote : '준비 중' }),
      bigTile({ icon: '📁', title: '파일로 복제', sub: '음성 파일로', color: 'orange', onclick: () => choose('file'), disabled: !ctx.has('recorder.fromFile'), note: ctx.has('recorder.fromFile') ? cloneNote : '준비 중' }),
      bigTile({ icon: '✨', title: '설명으로 만들기', sub: 'AI · 인터넷 없어도 OK', color: 'sky', onclick: () => choose('design'), disabled: !designReady, note: designReady ? '' : '준비 중' }),
      bigTile({ icon: '🎛️', title: '직접 조합', sub: '슬라이더로', color: 'pink', onclick: () => choose('mix') }),
    ];
    mount(body,
      h('p', { class: 'lead' }, '어떻게 목소리를 만들까요?'),
      h('div', { class: 'tile-grid' }, phoneLike ? [lookTile, ...tiles] : [...tiles, lookTile]),
      cloneNote ? h('p', { class: 'notice tile-reason small' }, '🎙️📁 복제는 이 기기에서 오프라인으로 할 수 없어요(PC·맥 권장). 휴대폰에서는 ‘닮은 목소리 찾기’를 써 보세요.') : null,
      h('p', { class: 'hint center' }, '녹음·파일·닮은 목소리는 사람 목소리를 써요. 본인 목소리이거나 당사자 동의가 꼭 필요해요.'));
    setPrimary('', false, null, false);
  }

  // ------------------------------------------------------------ 단계 2: 녹음 / 파일
  function stepCapture() {
    if (S.method === 'record') return stepRecord();
    if (S.method === 'file') return stepFile();
    // 닮은 목소리: 녹음 또는 파일
    const seg = segmented({
      label: '목소리 넣는 방법', value: S.look.mode,
      options: [{ id: 'record', label: '🎙️ 녹음하기' }, { id: 'file', label: '📁 파일 올리기' }],
      onChange: (v) => { if (S.rec) stopRecording(true); S.look.mode = v; setRef(null); render(); },
    });
    const intro = h('div', { class: 'stack look-intro' },
      h('p', { class: 'lead' }, '내 목소리를 들려주세요'),
      h('p', { class: 'hint' }, '높이·빠르기·음색을 재서, 앱에 있는 기본 목소리 중 가장 닮은 조합을 찾아요. 소리는 이 기기 밖으로 나가지 않아요.'),
      seg.el);
    return S.look.mode === 'file' ? stepFile(intro) : stepRecord(intro);
  }

  function previewBlock() {
    if (!S.ref) return null;
    const sec = (S.ref.durationMs || 0) / 1000;
    const warnings = [...(S.ref.warnings || [])];
    const engineSaidShort = (S.ref.warningCodes || []).includes('short') || warnings.some((w) => /짧아요/.test(w));
    if (sec && sec < MIN_SEC && !engineSaidShort) {
      warnings.unshift(S.method === 'record'
        ? `${sec.toFixed(1)}초예요. 최소 ${MIN_SEC}초는 녹음해야 다음으로 넘어갈 수 있어요.`
        : `${sec.toFixed(1)}초로 짧아요. ${MIN_SEC}초 이상이면 더 닮게 만들어져요.`);
    }
    return h('div', { class: 'card preview-card' },
      h('div', { class: 'section-head' }, h('h3', { class: 'section-title small' }, '미리 듣기'), h('span', { class: 'muted small' }, sec ? `${sec.toFixed(1)}초` : '')),
      h('audio', { controls: true, src: S.refUrl, preload: 'metadata', class: 'preview-audio' }),
      warnings.length ? h('ul', { class: 'warn-list' }, warnings.map((w) => h('li', null, `⚠️ ${w}`))) : h('p', { class: 'ok-text' }, '✅ 좋아요! 다음으로 넘어가세요.'));
  }

  function setRef(ref) {
    if (S.refUrl) URL.revokeObjectURL(S.refUrl);
    S.ref = ref;
    S.refUrl = ref?.blob ? URL.createObjectURL(ref.blob) : null;
  }

  function stepRecord(prefix = null) {
    const recording = Boolean(S.rec);
    const elapsed = recording ? (Date.now() - S.recStart) / 1000 : (S.ref?.durationMs || 0) / 1000;
    const recBtn = h('button', { type: 'button', class: `rec-button ${recording ? 'is-recording' : ''}`, 'aria-label': recording ? '녹음 멈추기' : '녹음 시작' },
      h('span', { class: 'rec-ring', 'aria-hidden': 'true' }),
      h('span', { class: 'rec-icon', 'aria-hidden': 'true' }, recording ? '■' : '🎙️'));
    recBtn.style.setProperty('--level', String(S.level || 0));
    const timer = h('div', { class: 'rec-timer', 'aria-live': 'off' }, `${formatTime(elapsed)} / ${formatTime(MAX_SEC)}`);
    recBtn.addEventListener('click', () => (S.rec ? stopRecording() : startRecording()));
    mount(body,
      prefix,
      h('div', { class: 'passage card' },
        h('p', { class: 'field-label' }, '📖 이 글을 편하게 읽어 주세요'),
        h('p', { class: 'passage-text' }, PASSAGE)),
      h('div', { class: 'rec-stage' }, recBtn, timer,
        h('p', { class: 'hint center' }, recording ? '읽는 중이에요… 다 읽으면 ■ 를 눌러 주세요.' : S.ref ? '다시 녹음하려면 버튼을 누르세요.' : `조용한 곳에서 ${MIN_SEC}~${MAX_SEC}초 녹음해 주세요.`)),
      previewBlock());
    S.ui = { recBtn, timer };
    const sec = (S.ref?.durationMs || 0) / 1000;
    if (S.ref && !recording && sec && sec < MIN_SEC) {
      setPrimary(`조금 더 길게 녹음해 주세요 (최소 ${MIN_SEC}초)`, false, null, true, `지금 ${sec.toFixed(1)}초 · 버튼을 눌러 다시 녹음해 주세요.`);
    } else {
      setPrimary('다음', Boolean(S.ref) && !recording, next, true, recording ? '다 읽으면 ■ 를 눌러 녹음을 멈춰 주세요.' : '먼저 🎙️ 를 눌러 녹음해 주세요.');
    }
  }

  async function startRecording() {
    try {
      ctx.player.stop(true);
      setRef(null);
      const rec = await ctx.call('recorder.start');
      if (!rec || typeof rec.stop !== 'function') throw new Error('녹음을 시작하지 못했어요.');
      S.rec = rec;
      S.recStart = Date.now();
      try { rec.level?.((lv) => { S.level = Math.max(0, Math.min(1, Number(lv) || 0)); S.ui?.recBtn.style.setProperty('--level', String(S.level)); }); } catch { /* 레벨 미지원 */ }
      S.recTimer = setInterval(() => {
        const sec = (Date.now() - S.recStart) / 1000;
        if (S.ui?.timer) S.ui.timer.textContent = `${formatTime(sec)} / ${formatTime(MAX_SEC)}`;
        if (sec >= MAX_SEC) stopRecording();
      }, 250);
      render();
    } catch (err) {
      S.rec = null;
      const msg = err?.name === 'NotAllowedError' ? '마이크 사용을 허용해 주세요. (브라우저 주소창의 권한 설정)' : errMsg(err);
      toast(msg, 'error');
    }
  }

  async function stopRecording(discard = false) {
    const rec = S.rec;
    S.rec = null;
    clearInterval(S.recTimer);
    S.level = 0;
    if (!rec) return;
    try {
      const ref = await rec.stop();
      if (!discard) setRef(ref);
    } catch (err) {
      if (!discard) toastError(err);
    }
    if (!discard) render();
  }

  function stepFile(prefix = null) {
    const input = h('input', { type: 'file', accept: 'audio/*', class: 'sr-only', id: 'voice-file' });
    const pick = h('label', { class: 'file-drop', for: 'voice-file' },
      h('span', { class: 'file-icon', 'aria-hidden': 'true' }, '📁'),
      h('strong', null, S.ref ? '다른 파일 고르기' : '음성 파일 고르기'),
      h('small', null, 'mp3 · m4a · wav 등 · 한 사람 목소리만 10~30초가 좋아요'));
    input.addEventListener('change', async () => {
      const file = input.files?.[0];
      if (!file) return;
      mount(pick, h('span', { class: 'spinner', 'aria-hidden': 'true' }), h('strong', null, '파일 읽는 중…'));
      try {
        setRef(await ctx.call('recorder.fromFile', file));
      } catch (err) { toastError(err); }
      render();
    });
    mount(body, prefix || h('p', { class: 'lead' }, '목소리가 담긴 파일을 골라 주세요.'), input, pick, previewBlock());
    setPrimary('다음', Boolean(S.ref), next, true, '먼저 음성 파일을 골라 주세요.');
  }

  // ------------------------------------------------------------ 단계 3: 만드는 방법
  function stepEngine() {
    const st = ctx.status().cloneLocal;
    const dl = ctx.downloads?.['clone-local'];
    const gate = ctx.aiGate();
    const elevenReady = ctx.has('clone.createEleven');
    let elevenNotice = '';
    try { elevenNotice = ctx.fn('ai.cloneInfo')?.()?.eleven?.notice || ''; } catch { elevenNotice = ''; }
    const localApi = ctx.has('clone.createLocal');
    let localReason = '';
    let localNote = '인터넷 없이 이 기기에서';
    if (!localApi) localReason = '오프라인 복제는 준비 중이에요.';
    else if (st.state === 'unsupported') localReason = st.reason || '이 기기는 지원하지 않아요 (PC·맥 권장).';
    else if (st.state === 'downloading' || dl?.active) localNote = `모델 받는 중 ${Math.round((dl?.total ? dl.loaded / dl.total : st.progress || 0) * 100)}%`;
    else if (st.state !== 'ready') localNote = `처음 한 번 모델 받기 (${formatBytes(st.total || st.bytes) || '약 1.5GB'})`;
    const elevenReason = !elevenReady ? '온라인 복제는 준비 중이에요.' : gate.ok ? '' : gate.reason;

    const consent = h('input', { type: 'checkbox', checked: S.consent });
    consent.addEventListener('change', () => { S.consent = consent.checked; updatePrimary(); });
    const localBtn = roundAction({ icon: '📴', label: '오프라인\n(이 기기)', note: localNote, filled: S.engine === 'local', pressed: S.engine === 'local', disabled: Boolean(localReason), reason: localReason, onclick: () => { S.engine = 'local'; render(); } });
    const elevenBtn = roundAction({ icon: '🌐', label: '온라인\n(AI)', note: elevenNotice ? 'ElevenLabs · 유료 요금제 필요' : 'ElevenLabs · 인터넷 필요', filled: S.engine === 'eleven', pressed: S.engine === 'eleven', disabled: Boolean(elevenReason), reason: elevenReason, onclick: () => { S.engine = 'eleven'; render(); } });
    let extra = null;
    if (S.engine !== 'local' && elevenNotice) {
      // 온라인 복제는 유료 요금제가 필요하다는 것부터 알린다(무료 요금제는 복제 안 됨)
      extra = h('div', { class: 'card notice-card eleven-notice', role: 'note' },
        h('p', null, h('strong', null, '💳 먼저 알아 두세요'), ' ', elevenNotice),
        elevenReason ? h('p', { class: 'muted small' }, elevenReason) : null,
        h('p', { class: 'muted small' }, '무료로 쓰려면 ← 뒤로 가서 ‘닮은 목소리 찾기’를 써 보세요(정확한 복제는 아니에요).'));
    } else if (S.engine === 'local' && st.state !== 'ready' && !localReason) {
      const downloading = st.state === 'downloading' || dl?.active;
      const bar = progressBar(dl?.total ? dl.loaded / dl.total : st.progress || 0, downloading ? '받는 중…' : '');
      bar.el.hidden = !downloading;
      const getBtn = h('button', { type: 'button', class: 'btn btn-outline btn-block', disabled: downloading }, downloading ? '받는 중…' : `📥 오프라인 복제 모델 받기 (${formatBytes(st.total || st.bytes) || '약 1.5GB'})`);
      getBtn.addEventListener('click', () => ctx.downloadModel('clone-local').then(() => render()).catch(toastError));
      extra = h('div', { class: 'card notice-card' },
        h('p', null, '오프라인으로 만들려면 복제 모델을 한 번 받아야 해요. 와이파이에서 받아 주세요. PC·맥을 권장해요.'),
        getBtn, bar.el);
    }
    mount(body,
      h('label', { class: 'consent card' }, consent, h('span', null, h('strong', null, '본인 목소리이거나 당사자 동의를 받았습니다'), h('small', null, '다른 사람의 목소리를 허락 없이 복제하면 안 돼요.'))),
      h('p', { class: 'lead' }, '어디에서 만들까요?'),
      h('div', { class: 'round-row' }, localBtn, elevenBtn),
      extra);
    function updatePrimary() {
      const ok = S.consent && ((S.engine === 'local' && !localReason && st.state === 'ready') || (S.engine === 'eleven' && !elevenReason));
      let hint = '';
      if (!S.consent && !S.engine) hint = '동의에 체크하고, 만들 곳(오프라인·온라인)을 골라 주세요.';
      else if (!S.consent) hint = '위의 동의에 체크해 주세요.';
      else if (!S.engine) hint = localReason && elevenReason ? '지금 이 기기에서 쓸 수 있는 방법이 없어요. 위의 안내를 확인해 주세요.' : '만들 곳을 골라 주세요: 📴 오프라인 또는 🌐 온라인';
      else if (S.engine === 'local' && st.state !== 'ready') hint = '먼저 오프라인 복제 모델을 받아 주세요.';
      setPrimary('다음', ok, next, true, hint);
    }
    updatePrimary();
  }

  // ------------------------------------------------------------ 단계 2: 설명으로 (앱 안 AI · 선택: ElevenLabs)
  function stepDesign() {
    if (S.design.mode === 'online') return stepDesignOnline();
    const D = S.design;
    const desc = h('textarea', { class: 'input textarea', rows: '3', maxlength: '500', value: D.description, placeholder: '예: 30대 여성, 차분하고 따뜻한 라디오 진행자 목소리', 'aria-label': '목소리 설명' });
    desc.addEventListener('input', () => { D.description = desc.value; });
    const sample = h('input', { class: 'input', type: 'text', maxlength: '200', value: D.sampleText, 'aria-label': '미리 듣기 문장' });
    sample.addEventListener('input', () => { D.sampleText = sample.value; });
    const voices = D.result?.voices || [];
    const makeBtn = h('button', { type: 'button', class: 'btn btn-outline btn-lg btn-block' }, voices.length ? '🔁 다시 만들기' : '✨ 후보 3개 만들기');
    const list = h('div', { class: 'row-list design-list' }, voices.map((v, i) => {
      const selected = D.pick === v.id;
      const av = h('span', { class: 'avatar', 'aria-hidden': 'true' }, v.emoji || '🙂');
      av.style.background = sanitizeColor(v.color);
      const sub = [GENDER_LABEL[v.gender], AGE_LABEL[v.age], v.persona].filter(Boolean).join(' · ');
      return h('div', { class: `row-item ${selected ? 'is-selected' : ''}` },
        av,
        h('div', { class: 'row-main' }, h('div', { class: 'row-title' }, v.name || `후보 ${i + 1}`), h('div', { class: 'row-sub' }, sub)),
        h('button', {
          type: 'button', class: 'icon-btn btn-play', 'aria-label': `${v.name || `후보 ${i + 1}`} 미리 듣기`,
          onclick: (e) => withLoading(e.currentTarget, async () => {
            try {
              await speak(ctx, { key: `design:${v.id}:${D.sampleText}`, text: D.sampleText.trim() || TEST_LINE, voice: v.voice, spec: v.spec, title: v.name || `후보 ${i + 1}`, subtitle: '설명으로 만든 목소리', owner: 'design' });
            } catch (err) { if (err?.name !== 'AbortError') toastError(err); }
          }),
        }, '▶'),
        h('button', { type: 'button', class: `btn btn-sm ${selected ? 'btn-primary' : 'btn-outline'}`, 'aria-pressed': String(selected), 'aria-label': `${v.name || `후보 ${i + 1}`} ${selected ? '선택됨' : '고르기'}`, onclick: () => pickDesign(v) }, selected ? '✓ 선택' : '고르기'));
    }));
    makeBtn.addEventListener('click', () => withLoading(makeBtn, async () => {
      if (D.description.trim().length < 5) { toast('목소리 설명을 조금 더 자세히 적어 주세요.'); desc.focus(); return; }
      try {
        const r = await ctx.call('ai.designVoice', { description: D.description.trim(), count: 3 });
        if (!r?.voices?.length) throw new Error('후보를 받지 못했어요. 설명을 바꿔 다시 시도해 주세요.');
        D.result = r;
        D.pick = null;
        render();
      } catch (err) { toastError(err); }
    }, `만드는 중… (${ctx.aiActiveLabel()})`));
    const onlineItem = ctx.has('ai.designVoiceOnline')
      ? h('details', { class: 'more-menu' },
        h('summary', { class: 'link-btn' }, '⋯ 다른 방법'),
        h('div', { class: 'stack small' },
          h('button', { type: 'button', class: 'btn btn-ghost btn-sm', onclick: () => { D.mode = 'online'; render(); } }, '🌐 ElevenLabs 목소리 디자인으로 만들기 (선택 · 키 필요)'),
          h('p', { class: 'muted small' }, 'ElevenLabs 계정의 온라인 목소리가 돼요. 인터넷과 ElevenLabs 키가 필요해요.')))
      : null;
    mount(body,
      h('p', { class: 'hint' }, `설명을 읽고 앱 안의 기본 목소리로 비슷한 목소리를 설계해요. 지금은 ‘${ctx.aiActiveLabel()}’(으)로 만들어요.`),
      h('label', { class: 'field' }, h('span', { class: 'field-label' }, '어떤 목소리인가요?'), desc),
      h('label', { class: 'field' }, h('span', { class: 'field-label' }, '미리 듣기 문장'), sample),
      makeBtn,
      D.result ? aiServedInfo(D.result) : null,
      voices.length ? h('div', { class: 'stack' }, h('p', { class: 'field-label' }, '마음에 드는 후보를 골라 주세요'), list) : null,
      onlineItem);
    setPrimary('다음', Boolean(D.pick), () => next(), true,
      voices.length ? '마음에 드는 후보를 하나 골라 주세요.' : '설명을 쓰고 ‘후보 3개 만들기’를 눌러 주세요.');
  }

  function pickDesign(v) {
    S.design.pick = v.id;
    // 고른 후보의 이름·모습을 저장 단계에 미리 채운다(바꿀 수 있음)
    Object.assign(S.meta, {
      name: S.meta.name || v.name || '', emoji: v.emoji || S.meta.emoji, color: v.color || S.meta.color,
      gender: v.gender || S.meta.gender, age: v.age || S.meta.age, description: v.persona || v.description || S.design.description,
    });
    render();
    body.querySelector('[aria-pressed="true"]')?.focus();
  }

  /** (선택) ElevenLabs 목소리 디자인: 예전 온라인 흐름 */
  function stepDesignOnline() {
    const D = S.design;
    const gate = ctx.aiGate();
    const back = h('button', { type: 'button', class: 'btn btn-ghost btn-sm', onclick: () => { D.mode = 'app'; render(); } }, '← 앱 안에서 만들기로');
    if (!gate.ok) {
      mount(body, back, emptyState('🌐', 'ElevenLabs 를 지금 쓸 수 없어요', gate.reason, h('a', { class: 'btn btn-outline', href: '#settings' }, '⚙️ AI 연결 설정')));
      setPrimary('다음', false, null, true, 'ElevenLabs 키가 없으면 ‘앱 안에서 만들기’를 써 주세요.');
      return;
    }
    const desc = h('textarea', { class: 'input textarea', rows: '3', maxlength: '500', value: D.description, placeholder: '예: 30대 여성, 차분하고 따뜻한 라디오 진행자 목소리', 'aria-label': '목소리 설명' });
    desc.addEventListener('input', () => { D.description = desc.value; });
    const sample = h('input', { class: 'input', type: 'text', maxlength: '200', value: D.sampleText, 'aria-label': '미리 듣기 문장' });
    sample.addEventListener('input', () => { D.sampleText = sample.value; });
    const makeBtn = h('button', { type: 'button', class: 'btn btn-outline btn-lg btn-block' }, D.previews.length ? '🔁 다시 만들기' : '🌐 미리 듣기 3개 만들기');
    const list = h('div', { class: 'row-list' }, D.previews.map((p, i) => {
      const selected = D.onlinePick === p.id;
      return h('div', { class: `row-item ${selected ? 'is-selected' : ''}` },
        h('button', { type: 'button', class: 'icon-btn btn-play', 'aria-label': `후보 ${i + 1} 듣기`, onclick: () => ctx.player.play({ url: p.audioUrl, title: `후보 ${i + 1}`, subtitle: 'ElevenLabs 목소리 디자인', owner: 'design', key: `design-online:${p.id}` }).catch(toastError) }, '▶'),
        h('div', { class: 'row-main' }, h('div', { class: 'row-title' }, `후보 ${i + 1}`), h('div', { class: 'row-sub' }, p.durationMs ? `${(p.durationMs / 1000).toFixed(1)}초` : 'ElevenLabs')),
        h('button', { type: 'button', class: `btn btn-sm ${selected ? 'btn-primary' : 'btn-outline'}`, 'aria-pressed': String(selected), onclick: () => { D.onlinePick = p.id; render(); } }, selected ? '✓ 선택' : '고르기'));
    }));
    makeBtn.addEventListener('click', () => withLoading(makeBtn, async () => {
      if (D.description.trim().length < 5) { toast('목소리 설명을 조금 더 자세히 적어 주세요.'); desc.focus(); return; }
      try {
        D.previews = (await ctx.call('ai.designVoiceOnline', { description: D.description.trim(), sampleText: D.sampleText.trim() || '안녕하세요.' })) || [];
        D.onlinePick = null;
        if (!D.previews.length) throw new Error('후보를 받지 못했어요. 설명을 바꿔 다시 시도해 주세요.');
        render();
      } catch (err) { toastError(err); }
    }, '만드는 중…'));
    mount(body,
      back,
      h('p', { class: 'notice small' }, '🌐 ElevenLabs 목소리 디자인(선택 추가 기능): 인터넷·내 ElevenLabs 키·크레딧을 써요.'),
      h('label', { class: 'field' }, h('span', { class: 'field-label' }, '어떤 목소리인가요?'), desc),
      h('label', { class: 'field' }, h('span', { class: 'field-label' }, '미리 듣기 문장'), sample),
      makeBtn,
      D.previews.length ? h('div', { class: 'stack' }, h('p', { class: 'field-label' }, '마음에 드는 후보를 골라 주세요'), list) : null);
    setPrimary('다음', Boolean(D.onlinePick), () => { if (!S.meta.description) S.meta.description = D.description; next(); }, true,
      D.previews.length ? '마음에 드는 후보를 하나 골라 주세요.' : '설명을 쓰고 ‘미리 듣기 3개 만들기’를 눌러 주세요.');
  }

  // ------------------------------------------------------------ 단계 3: 닮은 후보 (닮은 목소리 찾기)
  async function runLookalike() {
    const L = S.look;
    if (L.busy || !S.ref) return;
    L.busy = true; L.error = ''; L.progress = 0; L.step = 'analyze';
    stepMatch();
    try {
      const found = await ctx.call('clone.findLookalikes', { ref: S.ref }, {
        onProgress: (p) => { L.progress = Number(p?.progress) || 0; L.step = p?.step || L.step; if (stepId() === 'match') paintLookProgress(); },
      });
      if (!found?.candidates?.length) throw new Error('닮은 후보를 찾지 못했어요. 조용한 곳에서 다시 녹음해 주세요.');
      L.found = found; L.foundFor = S.ref; L.pick = null;
    } catch (err) {
      L.error = err?.name === 'AbortError' ? '취소했어요. 다시 찾으려면 ‘다시 찾기’를 눌러 주세요.' : errMsg(err);
    } finally {
      L.busy = false;
      if (stepId() === 'match') stepMatch();
    }
  }
  let lookProg = null;
  function paintLookProgress() {
    if (!lookProg) return;
    const L = S.look;
    lookProg.set(L.progress, L.step === 'refine' ? `후보를 직접 들어 보며 비교하는 중… ${Math.round(L.progress * 100)}%` : `목소리 특징을 재는 중… ${Math.round(L.progress * 100)}%`);
  }
  function stepMatch() {
    const L = S.look;
    if (!L.busy && !L.error && (!L.found || L.foundFor !== S.ref)) { runLookalike(); return; }
    if (L.busy) {
      lookProg = progressBar(L.progress, '');
      paintLookProgress();
      mount(body, h('div', { class: 'stack center-block' },
        h('p', { class: 'lead' }, '🪞 닮은 목소리를 찾는 중이에요'),
        h('p', { class: 'hint' }, '이 기기 안에서 비교해요. 인터넷이 없어도 돼요.'),
        lookProg.el));
      setPrimary('찾는 중…', false, null, true, '');
      return;
    }
    lookProg = null;
    if (L.error) {
      const retry = h('button', { type: 'button', class: 'btn btn-outline', onclick: () => { L.error = ''; L.found = null; runLookalike(); } }, '🔁 다시 찾기');
      mount(body, emptyState('⚠️', '닮은 목소리를 찾지 못했어요', L.error, retry));
      setPrimary('다음', false, null, true, '← 뒤로 가서 다시 녹음하거나 ‘다시 찾기’를 눌러 주세요.');
      return;
    }
    const cands = L.found.candidates;
    const myBtn = h('button', { type: 'button', class: 'btn btn-outline btn-sm', disabled: !S.refUrl, onclick: () => ctx.player.play({ url: S.refUrl, title: '내 녹음', subtitle: '비교해서 들어 보세요', owner: 'look', key: 'look:ref' }).catch(toastError) }, '▶ 내 녹음 듣기');
    const rows = cands.map((c, i) => {
      const selected = L.pick === i;
      const pct = Math.round(Number(c.similarity) || 0);
      const meter = h('span', { class: 'sim-meter', 'aria-hidden': 'true' }, h('span', { class: 'sim-fill' }));
      meter.firstChild.style.width = `${Math.max(2, Math.min(100, pct))}%`;
      const sp = c.spec || {};
      const desc = [GENDER_LABEL[c.gender], sp.speed && sp.speed !== 1 ? `속도 ${Number(sp.speed).toFixed(2)}배` : null, sp.pitch ? `음높이 ${sp.pitch > 0 ? '+' : ''}${sp.pitch}` : null].filter(Boolean).join(' · ');
      return h('div', { class: `row-item look-cand ${selected ? 'is-selected' : ''}` },
        h('span', { class: 'cand-no', 'aria-hidden': 'true' }, String(i + 1)),
        h('div', { class: 'row-main' },
          h('div', { class: 'row-title' }, `후보 ${i + 1} · `, h('span', { class: 'nowrap' }, `닮은 정도 ${pct}%`)),
          meter,
          desc ? h('div', { class: 'row-sub' }, desc) : null),
        h('button', {
          type: 'button', class: 'icon-btn btn-play', 'aria-label': `후보 ${i + 1} 미리 듣기`,
          onclick: (e) => withLoading(e.currentTarget, async () => {
            try { await speak(ctx, { key: `look:${i}:${JSON.stringify(c.voice)}:${JSON.stringify(sp)}`, text: TEST_LINE, voice: c.voice, spec: sp, title: `닮은 후보 ${i + 1}`, subtitle: `닮은 정도 ${pct}%`, owner: 'look' }); } catch (err) { if (err?.name !== 'AbortError') toastError(err); }
          }),
        }, '▶'),
        h('button', { type: 'button', class: `btn btn-sm ${selected ? 'btn-primary' : 'btn-outline'}`, 'aria-pressed': String(selected), 'aria-label': `후보 ${i + 1} ${selected ? '선택됨' : '고르기'}`, onclick: () => { L.pick = i; Object.assign(S.meta, { gender: c.gender || S.meta.gender, emoji: S.meta.emoji === '🎙️' ? '🪞' : S.meta.emoji }); render(); body.querySelectorAll('.look-cand [aria-pressed]')[i]?.focus(); } }, selected ? '✓ 선택' : '고르기'));
    });
    const consent = h('input', { type: 'checkbox', checked: L.consent });
    consent.addEventListener('change', () => { L.consent = consent.checked; updatePrimary(); });
    mount(body,
      h('div', { class: 'section-head' }, h('p', { class: 'lead' }, '가장 닮은 후보 3개예요'), myBtn),
      h('p', { class: 'notice small look-honest' },
        '닮은 정도는 목소리 높이·빠르기·음색을 비교한 대략적인 값이에요. 앱에 있는 기본 목소리 안에서 고른 거라 ',
        h('strong', null, '똑같은 목소리는 아니에요.'),
        L.found.refined ? ' 후보를 직접 만들어 들어 보고 비교했어요.' : ' 이 기기에서는 빠른 비교만 했어요. 들어 보고 골라 주세요.'),
      h('div', { class: 'row-list' }, rows),
      h('label', { class: 'consent card' }, consent, h('span', null, h('strong', null, '본인 목소리이거나 당사자 동의를 받았습니다'), h('small', null, '다른 사람 목소리와 닮게 만들어 사칭하면 안 돼요.'))));
    function updatePrimary() {
      let hint = '';
      if (L.pick === null && !L.consent) hint = '후보를 하나 고르고 동의에 체크해 주세요.';
      else if (L.pick === null) hint = '마음에 드는 후보를 하나 골라 주세요.';
      else if (!L.consent) hint = '아래 동의에 체크해 주세요.';
      setPrimary('다음', L.pick !== null && L.consent, next, true, hint);
    }
    updatePrimary();
  }

  // ------------------------------------------------------------ 단계 2: 직접 조합
  function stepMix() {
    const M = S.mix;
    const styleSel = h('select', { class: 'input', 'aria-label': '기본 목소리', value: M.style }, BASE_STYLE_OPTIONS.map((o) => h('option', { value: o.id }, o.label)));
    styleSel.addEventListener('change', () => { M.style = styleSel.value; M.mixWeights = null; M.templateId = ''; tplSel.value = ''; });
    const tplSel = h('select', { class: 'input', 'aria-label': '템플릿에서 불러오기', value: M.templateId },
      h('option', { value: '' }, '— 템플릿에서 불러오기 —'),
      data.categories.map((c) => h('optgroup', { label: `${c.emoji || ''} ${c.name}` },
        data.templates.filter((t) => t.category === c.id).map((t) => h('option', { value: t.id }, t.name)))));
    const specEd = createSpecEditor({ spec: M.spec, mode: 'all', onChange: (s) => { M.spec = s; } });
    tplSel.addEventListener('change', () => {
      const t = templateById(tplSel.value);
      if (!t) return;
      M.templateId = t.id;
      M.style = t.voice?.style || 'F1';
      M.mixWeights = t.voice?.mix ? { ...t.voice.mix } : null;
      styleSel.value = M.style;
      M.spec = normalizeSpec(t.spec);
      specEd.set(M.spec);
      Object.assign(S.meta, { gender: t.gender, age: t.age, emoji: t.emoji || S.meta.emoji, color: t.color || S.meta.color });
      toast(`‘${t.name}’ 설정을 불러왔어요.`);
    });
    const test = h('input', { class: 'input', type: 'text', maxlength: '200', value: M.test, 'aria-label': '시험 문장' });
    test.addEventListener('input', () => { M.test = test.value; });
    const testBtn = h('button', { type: 'button', class: 'btn btn-outline btn-lg' }, '▶ 시험 듣기');
    testBtn.addEventListener('click', () => withLoading(testBtn, async () => {
      try {
        await speak(ctx, { key: `mix:${M.style}:${JSON.stringify(M.mixWeights)}:${JSON.stringify(M.spec)}:${M.test}`, text: M.test || TEST_LINE, voice: mixVoice(), spec: M.spec, title: '직접 조합', subtitle: '시험 듣기' });
      } catch (err) { toastError(err); }
    }));
    // 시험 듣기는 슬라이더 위에 두어, 조절하면서 바로 들어 볼 수 있게
    mount(body,
      h('div', { class: 'form-grid-2' },
        h('label', { class: 'field' }, h('span', { class: 'field-label' }, '기본 목소리'), styleSel),
        h('label', { class: 'field' }, h('span', { class: 'field-label' }, '또는 템플릿'), tplSel)),
      h('div', { class: 'mix-test' },
        h('label', { class: 'field' }, h('span', { class: 'field-label' }, '시험 문장'), test),
        testBtn),
      specEd.el);
    setPrimary('다음', true, next);
  }

  function mixVoice() {
    const M = S.mix;
    return M.mixWeights ? { engine: 'supertonic', style: M.style, mix: { ...M.mixWeights } } : { engine: 'supertonic', style: M.style };
  }

  // ------------------------------------------------------------ 마지막: 이름·저장
  function stepInfo() {
    const m = S.meta;
    const nameIn = h('input', { class: 'input', type: 'text', maxlength: '30', value: m.name, placeholder: '예: 내 목소리, 엄마 목소리', 'aria-label': '이름', autocomplete: 'off' });
    const emojiIn = h('input', { class: 'input emoji-input', type: 'text', maxlength: '4', value: m.emoji, 'aria-label': '이모지' });
    const preview = h('div', { class: 'info-preview' });
    const paint = () => {
      const av = h('span', { class: 'avatar avatar-lg', 'aria-hidden': 'true' }, m.emoji || '🎙️');
      av.style.background = sanitizeColor(m.color);
      mount(preview, av, h('strong', null, m.name || '이름을 지어 주세요'));
    };
    nameIn.addEventListener('input', () => { m.name = nameIn.value; paint(); updatePrimary(); });
    emojiIn.addEventListener('input', () => { m.emoji = emojiIn.value || '🎙️'; paint(); });
    const genderChips = chipGroup({ label: '성별', small: true, value: m.gender, options: Object.entries(GENDER_LABEL).map(([id, label]) => ({ id, label })), onChange: (v) => { m.gender = v; } });
    const ageChips = chipGroup({ label: '나이대', small: true, value: m.age, options: Object.entries(AGE_LABEL).map(([id, label]) => ({ id, label })), onChange: (v) => { m.age = v; } });
    const prog = progressBar(0, '');
    prog.el.hidden = true;
    paint();
    mount(body,
      preview,
      S.method === 'lookalike' ? h('p', { class: 'notice small' }, `🪞 저장하면 ‘${LOOK_LABEL}’으로 표시되고, 이름 뒤에 ‘닮은 목소리’가 붙어요.`) : null,
      h('label', { class: 'field' }, h('span', { class: 'field-label' }, '이름'), nameIn),
      h('div', { class: 'field' }, h('span', { class: 'field-label' }, '이모지'),
        h('div', { class: 'emoji-line' }, emojiIn, h('div', { class: 'emoji-row' }, EMOJIS.slice(0, 12).map((em) => h('button', { type: 'button', class: 'emoji-pick', 'aria-label': `이모지 ${em}`, onclick: () => { m.emoji = em; emojiIn.value = em; paint(); } }, em))))),
      h('div', { class: 'field' }, h('span', { class: 'field-label' }, '색'),
        swatchRow(m.color, (col) => { m.color = col; paint(); })),
      h('div', { class: 'field' }, h('span', { class: 'field-label' }, '성별'), genderChips.el),
      h('div', { class: 'field' }, h('span', { class: 'field-label' }, '나이대'), ageChips.el),
      prog.el);
    S.ui = { prog };
    function updatePrimary() { setPrimary(S.saving ? '만드는 중…' : '💾 저장', Boolean(m.name.trim()) && !S.saving, save, true, S.saving ? '' : '이름을 지어 주세요.'); }
    updatePrimary();
  }

  async function save() {
    const m = S.meta;
    const name = m.name.trim().slice(0, 30);
    if (!name || S.saving) return;
    const meta = { gender: m.gender, age: m.age, emoji: m.emoji || '🎙️', color: sanitizeColor(m.color), description: m.description || '' };
    S.saving = true;
    primary.disabled = true;
    primary.textContent = '만드는 중…';
    const prog = S.ui?.prog;
    if (prog) { prog.el.hidden = false; prog.indeterminate(true); prog.set(0, S.engine === 'eleven' || (S.method === 'design' && S.design.mode === 'online') ? 'ElevenLabs 에서 만드는 중…' : '목소리 만드는 중…'); }
    const onProgress = (p) => {
      if (!prog) return;
      const r = typeof p === 'number' ? p : p?.total ? p.loaded / p.total : p?.progress;
      if (Number.isFinite(r)) { prog.indeterminate(false); prog.set(r, `목소리 만드는 중 ${Math.round(r * 100)}%`); }
    };
    try {
      let voice;
      if (S.method === 'record' || S.method === 'file') {
        voice = S.engine === 'local'
          ? await ctx.call('clone.createLocal', { name, ref: S.ref, meta }, { onProgress })
          : await ctx.call('clone.createEleven', { name, ref: S.ref, meta }, { onProgress });
      } else if (S.method === 'lookalike') {
        const cand = S.look.found?.candidates?.[S.look.pick];
        if (!cand) throw new Error('닮은 후보를 먼저 골라 주세요.');
        voice = await ctx.call('clone.createLookalike', {
          name, ref: S.ref,
          meta: { consent: S.look.consent === true, candidate: cand, found: S.look.found, emoji: meta.emoji, color: meta.color, age: meta.age, source: S.look.mode },
        }, { onProgress });
      } else if (S.method === 'design' && S.design.mode === 'online') {
        voice = await ctx.call('ai.saveDesignedVoice', { previewId: S.design.onlinePick, name, description: S.design.description, meta });
      } else if (S.method === 'design') {
        const d = (S.design.result?.voices || []).find((v) => v.id === S.design.pick);
        if (!d) throw new Error('후보를 먼저 골라 주세요.');
        voice = await ctx.call('ai.saveDesignedVoice', {
          design: { ...d, emoji: meta.emoji, color: meta.color, gender: meta.gender, age: meta.age, persona: d.persona, description: meta.description || d.description },
          name, servedBy: S.design.result?.servedBy || null,
        });
      } else {
        voice = {
          id: makeId('v'), name, engine: 'supertonic', ...meta, createdAt: Date.now(),
          data: { style: S.mix.style, mix: S.mix.mixWeights || undefined, templateId: S.mix.templateId || null }, spec: normalizeSpec(S.mix.spec),
        };
        await ctx.call('voices.save', voice);
      }
      if (!voice?.id) throw new Error('목소리를 저장하지 못했어요.');
      ctx.emit('voices-changed');
      toast(S.method === 'lookalike' ? `‘${voice.name || name}’를 만들었어요 · ${LOOK_LABEL}` : `‘${name}’ 목소리를 만들었어요!`, 'success');
      const id = voice.id;
      reset();
      // 기록을 바꿔 끼워서, 상세 화면에서 ← 를 누르면 등록 마법사가 아니라 목록으로 간다
      ctx.replace(`#voice/${encodeURIComponent(`my:${id}`)}`);
    } catch (err) {
      toastError(err);
      S.saving = false;
      if (prog) prog.el.hidden = true;
      if (stepId() === 'info') stepInfo();
    }
  }

  function reset() {
    if (S.rec) stopRecording(true);
    if (S.refUrl) URL.revokeObjectURL(S.refUrl);
    S = fresh();
  }

  function render() {
    renderDots();
    const id = stepId();
    if (id === 'capture') ctx.player?.stop?.(true); // 녹음 화면에서는 미니 플레이어를 닫는다
    if (id === 'method') stepMethod();
    else if (id === 'capture') stepCapture();
    else if (id === 'engine') stepEngine();
    else if (id === 'design') stepDesign();
    else if (id === 'match') stepMatch();
    else if (id === 'mix') stepMix();
    else stepInfo();
  }

  ctx.on('status', () => { if (stepId() === 'engine') stepEngine(); });
  ctx.on('download', () => { if (stepId() === 'engine') stepEngine(); });
  ctx.on('ai', () => { if (stepId() === 'method') stepMethod(); });

  return {
    show() { render(); },
    hide() { if (S.rec) stopRecording(true).then(render); },
    reset() { reset(); render(); },
  };
}
