// ⚙️ 설정: 오프라인 준비, 저장공간, AI 연결, 품질, 설치 방법, 앱 정보
import { h, mount, toast, toastError, formatBytes, progressBar, segmented, chipGroup, confirmSheet, withLoading } from './util.js';
import { screenHead } from './layout.js';

const LICENSES = [
  ['Supertonic 3 음성 모델 — 라이선스(OpenRAIL-M)', 'models/supertonic3/LICENSE'],
  ['Supertonic 3 — 출처·변경 내용·사용 제한 요약', 'models/supertonic3/NOTICE'],
  ['ONNX Runtime Web (MIT)', 'vendor/ort/LICENSE.txt'],
  ['내 노래로 부르기: Open-Unmix UMX-HQ 보컬 분리 모델 (MIT)', 'models/umxhq-vocals/LICENSE'],
  ['Open-Unmix UMX-HQ — 출처·변경 내용', 'models/umxhq-vocals/NOTICE'],
  ['오프라인 복제: Transformers.js (Apache-2.0)', 'vendor/clone/LICENSE-transformers.js.txt'],
  ['오프라인 복제: ONNX Runtime (MIT)', 'vendor/clone/LICENSE-onnxruntime.txt'],
  ['MP3 변환: lamejs (LGPL)', 'vendor/lamejs/LICENSE.txt'],
  ['Claude 연결: Anthropic SDK (Apache-2.0)', 'vendor/anthropic/LICENSE.txt'],
  ['GPT 연결: OpenAI SDK (Apache-2.0)', 'vendor/openai/LICENSE.txt'],
];

const AI_CHOICES = [
  { id: 'auto', label: '자동' },
  { id: 'local', label: '🧠 기기 안 AI' },
  { id: 'claude', label: 'Claude' },
  { id: 'gpt', label: 'GPT' },
  { id: 'gemini', label: 'Gemini' },
];
const AI_CHOICE_DESC = {
  auto: '기기 안 AI → Claude → GPT → Gemini 순서로 쓸 수 있는 것을 고르고, 모두 안 되면 간단 초안을 만들어요.',
  local: '이 기기 안에서만 만들어요(인터넷·키 필요 없음). 모델이 없으면 간단 초안을 만들어요.',
  claude: 'Claude 로만 만들어요. 키가 없거나 오프라인이면 간단 초안을 만들어요.',
  gpt: 'GPT 로만 만들어요. 키가 없거나 오프라인이면 간단 초안을 만들어요.',
  gemini: 'Gemini 로만 만들어요. 키가 없거나 오프라인이면 간단 초안을 만들어요.',
};
/** 2831e6 → ‘2.8GB’ (모델 크기는 10진 단위로 표시) */
const gb = (bytes) => (bytes ? `${(bytes / 1e9).toFixed(1)}GB` : '');

const MODELS = [
  { id: 'supertonic', key: 'supertonic', title: '기본 음성', emoji: '🗣️', desc: '기본 목소리 61개를 인터넷 없이 읽어요.', fallback: '' },
  { id: 'clone-local', key: 'cloneLocal', title: '오프라인 목소리 복제', emoji: '🧬', desc: '녹음한 목소리를 이 기기에서 복제해요. PC·맥 권장 (WebGPU 필요).', fallback: '약 1.5GB' },
];

export function createSettings(ctx, el) {
  const modelBox = h('div', { class: 'stack' });
  const storageBox = h('div');
  const aiBox = h('div', { class: 'stack' });
  const pickBox = h('div', { class: 'stack' });
  const localBox = h('div');
  const keysBox = h('div', { class: 'stack' });
  const extraBox = h('div', { class: 'stack' });
  mount(aiBox,
    h('div', { class: 'ai-sub' }, h('h3', { class: 'ai-sub-title' }, 'AI 고르기'), pickBox),
    h('div', { class: 'ai-sub' }, h('h3', { class: 'ai-sub-title' }, '🧠 기기 안 AI'), localBox),
    h('div', { class: 'ai-sub' }, h('h3', { class: 'ai-sub-title' }, '🌐 온라인 AI 키'),
      h('p', { class: 'muted small' }, '기기 안 AI 가 없거나 큰 작업일 때만 써요. 키는 이 기기에만 저장되고 다시 보여 주지 않아요.'), keysBox),
    h('div', { class: 'ai-sub' }, h('h3', { class: 'ai-sub-title' }, '➕ 선택 추가 기능 · ElevenLabs'),
      h('p', { class: 'muted small' }, '없어도 앱의 모든 기본 기능이 돼요. 무료 요금제는 목소리 복제가 안 돼요.'), extraBox));
  const qualityBox = h('div');
  const installBox = h('div', { class: 'stack' });

  mount(el,
    screenHead(ctx, { title: '설정', large: true }).el,
    h('div', { class: 'screen-body settings' },
      section('📴 오프라인 준비', '한 번 받아 두면 비행기 모드에서도 읽고 저장할 수 있어요.', modelBox),
      section('💾 저장공간', '', storageBox),
      section('🤖 AI 연결', '할 수 있는 건 모두 앱 안에서 하고, 정말 안 되는 것만 온라인으로 해요.', aiBox),
      section('🎚️ 기본 품질', '높을수록 자연스럽지만 조금 느려요.', qualityBox),
      section('📲 앱으로 설치', '홈 화면에 두고 앱처럼 쓰세요.', installBox),
      section('ℹ️ 앱 정보', '', h('div', { class: 'stack small' },
        h('p', null, '목소리 스튜디오 — 서버 없이 기기 안에서 한국어 음성을 만들어요. 온라인 AI(Claude·GPT·Gemini)와 ElevenLabs 는 고를 때만 인터넷과 본인 키를 써요.'),
        h('p', { class: 'notice ai-notice' }, h('span', { class: 'ai-badge' }, 'AI 생성 음성'), ' 이 앱으로 만든 소리는 모두 AI 음성이에요. 올리거나 공유할 때는 AI로 만들었다고 꼭 밝혀 주세요. 저장 파일 이름에도 ‘_AI음성’이 붙어요.'),
        h('p', { class: 'muted' }, '기본 음성 모델: Supertonic 3 (OpenRAIL-M 라이선스) — 동의 없는 사칭, 사람을 속이거나 해를 끼치는 용도로 쓰면 안 돼요. 오프라인 복제: Chatterbox 다국어. 녹음·복제는 본인 또는 동의받은 목소리만 쓰세요.'),
        ctx.mock ? h('p', { class: 'notice notice-warn' }, '🧪 개발용 가짜 엔진(?mock=1)으로 실행 중이에요.') : null,
        ctx.engineError ? h('p', { class: 'notice notice-error' }, `엔진을 불러오지 못했어요: ${ctx.engineError}`) : null)),
      section('📜 라이선스 · 출처', '원문은 영어 텍스트 파일이에요. 누르면 새 탭에서 열려요.', h('ul', { class: 'license-list' },
        LICENSES.map(([label, href]) => h('li', null, h('a', { href, target: '_blank', rel: 'noopener' }, label)))))));

  function section(title, desc, content) {
    return h('section', { class: 'card settings-card' },
      h('h2', { class: 'card-title' }, title),
      desc ? h('p', { class: 'muted small' }, desc) : null,
      content);
  }

  function renderModels() {
    const st = ctx.status();
    mount(modelBox, MODELS.map((m) => {
      const s = st[m.key] || {};
      const dl = ctx.downloads?.[m.id];
      const downloading = s.state === 'downloading' || dl?.active;
      const ratio = dl?.total ? dl.loaded / dl.total : s.progress || 0;
      const size = formatBytes(s.total || s.totalBytes || dl?.total || s.bytes) || m.fallback;
      const canDl = ctx.has('models.download');
      let badge;
      if (s.state === 'ready') badge = h('span', { class: 'badge badge-ok' }, m.id === 'supertonic' ? '✅ 인터넷 없이 사용 가능' : '✅ 준비됨');
      else if (s.state === 'unsupported') badge = h('span', { class: 'badge badge-muted' }, '이 기기 미지원');
      else if (s.state === 'error') badge = h('span', { class: 'badge badge-error' }, '⚠️ 오류');
      else if (downloading) badge = h('span', { class: 'badge badge-accent' }, `받는 중 ${Math.round(ratio * 100)}%`);
      else badge = h('span', { class: 'badge badge-warn' }, '받기 전');
      const bar = progressBar(ratio, downloading ? `${Math.round(ratio * 100)}%${dl?.total ? ` · ${formatBytes(dl.loaded)} / ${formatBytes(dl.total)}` : ''}` : '');
      bar.el.hidden = !downloading;
      const actions = [];
      if (s.state === 'unsupported') {
        actions.push(h('p', { class: 'muted small' }, s.reason || 'WebGPU 를 지원하는 PC·맥 크롬/엣지에서 쓸 수 있어요.'));
      } else if (s.state === 'ready') {
        const del = h('button', { type: 'button', class: 'btn btn-outline btn-danger-outline btn-sm', disabled: !ctx.has('models.remove'), 'aria-label': `${m.title} 모델 삭제` }, '🗑️ 삭제');
        del.addEventListener('click', async () => {
          const ok = await confirmSheet({ title: `${m.title} 모델을 지울까요?`, message: '지우면 다시 받기 전까지 이 기능을 인터넷 없이 쓸 수 없어요.', okLabel: '지우기', danger: true });
          if (!ok) return;
          await withLoading(del, async () => {
            try { await ctx.call('models.remove', m.id); toast('모델을 지웠어요.'); } catch (err) { toastError(err); }
          });
          renderModels(); renderStorage(); ctx.emit('status', ctx.status());
        });
        actions.push(del);
      } else {
        const get = h('button', { type: 'button', class: 'btn btn-primary btn-sm', disabled: downloading || !canDl }, downloading ? '받는 중…' : s.state === 'error' ? '다시 받기' : `📥 받기${size ? ` (${size})` : ''}`);
        get.addEventListener('click', () => ctx.downloadModel(m.id).catch(toastError));
        actions.push(get);
        if (!canDl) actions.push(h('small', { class: 'muted' }, '모델 받기는 준비 중이에요.'));
      }
      return h('div', { class: 'model-card' },
        h('div', { class: 'model-top' },
          h('span', { class: 'model-emoji', 'aria-hidden': 'true' }, m.emoji),
          h('div', { class: 'row-main' },
            h('div', { class: 'row-title' }, m.title, m.id === 'clone-local' ? h('span', { class: 'badge badge-subtle' }, 'PC·맥 권장') : null),
            h('div', { class: 'row-sub' }, `${m.desc}${size ? ` · ${size}` : ''}`)),
          badge),
        s.state === 'error' && s.error ? h('p', { class: 'notice notice-error small' }, String(s.error)) : null,
        bar.el,
        h('div', { class: 'btn-row' }, actions));
    }));
  }

  async function renderStorage() {
    if (!ctx.has('models.estimate')) {
      mount(storageBox, h('p', { class: 'muted small' }, '저장공간 정보는 준비 중이에요.'));
      return;
    }
    try {
      const e = (await ctx.call('models.estimate')) || {};
      const ratio = e.quota ? e.usage / e.quota : 0;
      const bar = progressBar(ratio, `${formatBytes(e.usage) || '0B'} 사용 / ${formatBytes(e.quota) || '?'} 중`);
      const btn = h('button', { type: 'button', class: 'btn btn-outline btn-sm', disabled: e.persisted || !ctx.has('models.persist') }, e.persisted ? '✅ 저장공간 유지 중' : '🔒 저장공간 유지 요청');
      btn.addEventListener('click', () => withLoading(btn, async () => {
        try {
          const ok = await ctx.call('models.persist');
          toast(ok ? '저장공간을 유지해요. 브라우저가 모델을 지우지 않아요.' : '브라우저가 요청을 거절했어요. 홈 화면에 설치하면 허용되는 경우가 많아요.', ok ? 'success' : 'info');
        } catch (err) { toastError(err); }
      }).then(renderStorage));
      mount(storageBox, h('div', { class: 'stack' }, bar.el,
        h('p', { class: 'muted small' }, '저장공간이 부족하면 브라우저가 받은 모델을 지울 수 있어요. 유지 요청을 해 두면 안전해요.'),
        btn));
    } catch (err) {
      mount(storageBox, h('p', { class: 'muted small' }, `저장공간 정보를 읽지 못했어요: ${err?.message || err}`));
    }
  }

  // 키 테스트 결과(이번 실행 동안만): { eleven: { ok, msg }, claude: … }
  const keyCheck = {};

  function keyRow({ id, label, settingKey, placeholder, help }) {
    const connected = Boolean(ctx.ai[id]);
    const check = keyCheck[id];
    const failed = check && !check.ok;
    const input = h('input', { class: 'input', type: 'password', placeholder, autocomplete: 'off', spellcheck: 'false', 'aria-label': `${label} API 키` });
    const saveBtn = h('button', { type: 'submit', class: 'btn btn-primary btn-sm' }, connected ? '키 바꾸기' : '저장하고 테스트');
    const testBtn = h('button', { type: 'button', class: 'btn btn-outline btn-sm', disabled: !connected || !ctx.has('ai.testKey') || !navigator.onLine }, '연결 테스트');
    const offBtn = h('button', { type: 'button', class: 'btn btn-ghost btn-sm', disabled: !connected }, '연결 해제');
    /** 저장된 키로 테스트. 성공 true / 실패 메시지 */
    const runTest = async () => {
      try {
        const r = await ctx.call('ai.testKey', id);
        if (r === false || r?.ok === false) throw new Error(r?.error || r?.message || '키가 맞지 않아요.');
        return true;
      } catch (err) { return err?.message || String(err); }
    };
    const form = h('form', { class: 'key-input-row', autocomplete: 'off' }, input, saveBtn);
    form.addEventListener('submit', (e) => {
      e.preventDefault();
      withLoading(saveBtn, async () => {
        const key = input.value.trim();
        if (!key) { toast('키를 붙여 넣어 주세요.'); input.focus(); return; }
        const canTest = ctx.has('ai.testKey') && navigator.onLine;
        // 실패하면 이전 키로 되돌리기 위해 잠깐만 읽어 둔다(화면·기록에는 남기지 않음)
        let prevKey = '';
        try { prevKey = canTest ? String((await ctx.fn('settings.get')?.())?.[settingKey] || '') : ''; } catch { prevKey = ''; }
        try {
          await ctx.saveSettings({ [settingKey]: key });
          input.value = '';
          if (canTest) {
            const res = await runTest();
            if (res === true) {
              keyCheck[id] = { ok: true };
              toast(`${label} 연결 성공!`, 'success');
            } else {
              await ctx.saveSettings({ [settingKey]: prevKey });
              keyCheck[id] = { ok: false, msg: res, kept: Boolean(prevKey), restored: Boolean(prevKey) };
              toast(`${label} 연결 실패: ${res}`, 'error');
            }
          } else {
            delete keyCheck[id];
            toast(navigator.onLine ? '키를 저장했어요.' : '키를 저장했어요. 인터넷에 연결되면 ‘연결 테스트’를 눌러 확인해 주세요.', 'success');
          }
          prevKey = '';
          await ctx.refreshAi();
        } catch (err) { toastError(err); }
        ctx.onlineVoicesCache = null;
        renderAi();
      });
    });
    testBtn.addEventListener('click', () => withLoading(testBtn, async () => {
      if (!navigator.onLine) { toast('인터넷에 연결되면 테스트할 수 있어요.'); return; }
      const res = await runTest();
      keyCheck[id] = res === true ? { ok: true } : { ok: false, msg: res, kept: true };
      if (res === true) toast(`${label} 연결 성공!`, 'success'); else toast(`${label} 연결 실패: ${res}`, 'error');
      renderAi();
    }));
    offBtn.addEventListener('click', async () => {
      const ok = await confirmSheet({ title: `${label} 연결을 해제할까요?`, message: '이 기기에 저장된 키를 지워요.', okLabel: '해제', danger: true });
      if (!ok) return;
      try { await ctx.saveSettings({ [settingKey]: '' }); delete keyCheck[id]; await ctx.refreshAi(); toast('연결을 해제했어요.'); } catch (err) { toastError(err); }
      ctx.onlineVoicesCache = null;
      renderAi();
    });
    let badge;
    if (failed && check.restored && connected) badge = h('span', { class: 'badge badge-warn' }, '● 이전 키 사용 중');
    else if (failed && (!connected || !check.kept)) badge = h('span', { class: 'badge badge-error' }, '⚠️ 연결 실패');
    else if (failed) badge = h('span', { class: 'badge badge-error' }, '⚠️ 키 확인 필요');
    else if (connected && check?.ok) badge = h('span', { class: 'badge badge-ok' }, '● 연결됨');
    else if (connected) badge = h('span', { class: 'badge badge-ok' }, '● 키 저장됨');
    else badge = h('span', { class: 'badge badge-muted' }, '○ 연결 안 됨');
    const failNote = failed
      ? h('p', { class: 'notice notice-error small', role: 'alert' },
        `${check.msg || '키가 맞지 않아요.'} `,
        check.restored && connected ? '새 키는 저장하지 않고 이전 키를 그대로 두었어요.' : check.kept && connected ? '키를 확인하고 다시 넣어 주세요.' : '키를 저장하지 않았어요. 키를 확인하고 다시 넣어 주세요.')
      : null;
    return h('div', { class: 'key-card' },
      h('div', { class: 'model-top' },
        h('div', { class: 'row-main' }, h('div', { class: 'row-title' }, label), h('div', { class: 'row-sub' }, help)),
        badge),
      failNote,
      form,
      h('div', { class: 'btn-row' }, testBtn, offBtn));
  }

  function renderAi() {
    if (!ctx.has('ai.status') && !ctx.has('settings.set')) {
      mount(aiBox, h('p', { class: 'muted small' }, 'AI 연결은 준비 중이에요.'));
      return;
    }
    renderPicker();
    renderLocal();
    mount(keysBox,
      navigator.onLine ? null : h('p', { class: 'notice notice-warn small' }, '지금은 오프라인이에요. 키 저장은 되지만 테스트와 온라인 AI 는 인터넷이 필요해요.'),
      keyRow({ id: 'claude', label: 'Claude (Anthropic)', settingKey: 'anthropicApiKey', placeholder: 'sk-ant-… (Anthropic API 키)', help: '대본·가사·목소리 설명 · 온라인 1순위' }),
      keyRow({ id: 'gpt', label: 'GPT (OpenAI)', settingKey: 'openaiApiKey', placeholder: 'sk-… (OpenAI API 키)', help: '대본·가사·목소리 설명 · 온라인 2순위' }),
      keyRow({ id: 'gemini', label: 'Gemini (Google)', settingKey: 'geminiApiKey', placeholder: 'AIza… (Gemini API 키)', help: '대본·가사·목소리 설명 · 온라인 3순위' }));
    renderExtras();
  }

  // ------------------------------------------------------------ AI 고르기
  let pickerNow = null;
  function renderPicker() {
    // 한 번만 만들고 ‘지금 맡을 곳’만 바꾼다(다시 그리면 칩의 포커스가 사라짐)
    if (pickerNow && pickBox.contains(pickerNow)) { mount(pickerNow, '지금 맡을 곳: ', h('strong', null, ctx.aiActiveLabel())); return; }
    const cur = AI_CHOICES.some((c) => c.id === ctx.settings.aiProvider) ? ctx.settings.aiProvider : 'auto';
    const desc = h('p', { class: 'muted small', 'aria-live': 'polite' }, AI_CHOICE_DESC[cur]);
    const now = h('p', { class: 'ai-now small' }, '지금 맡을 곳: ', h('strong', null, ctx.aiActiveLabel()));
    pickerNow = now;
    const chips = chipGroup({
      label: 'AI 고르기', value: cur, small: true, options: AI_CHOICES,
      onChange: async (v) => {
        desc.textContent = AI_CHOICE_DESC[v];
        try {
          await ctx.saveSettings({ aiProvider: v });
          await ctx.refreshAi();
          toast(`AI 를 ‘${AI_CHOICES.find((c) => c.id === v)?.label.replace(/^\S+ /, '')}’(으)로 바꿨어요.`);
        } catch (err) { toastError(err); }
      },
    });
    mount(pickBox, chips.el, desc, now);
  }

  // ------------------------------------------------------------ 기기 안 AI (WebLLM)
  const local = { st: null, caps: null, controller: null, progress: 0, text: '', loaded: false };
  async function loadLocal() {
    try {
      const [st, caps] = await Promise.all([
        ctx.has('ai.localStatus') ? ctx.call('ai.localStatus') : null,
        ctx.has('ai.localCapabilities') ? ctx.call('ai.localCapabilities') : null,
      ]);
      local.st = st; local.caps = caps; local.loaded = true;
    } catch (err) { local.st = { state: 'error', error: err?.message || String(err) }; local.loaded = true; }
    renderLocal();
  }
  function renderLocal() {
    if (!ctx.has('ai.localStatus')) { mount(localBox, h('p', { class: 'muted small' }, '기기 안 AI 는 준비 중이에요.')); return; }
    if (!local.loaded) { mount(localBox, h('p', { class: 'muted small' }, '확인하는 중…')); return; }
    const st = local.st || {};
    const caps = local.caps || {};
    const unsupported = st.state === 'unsupported' || caps.supported === false;
    const label = st.label || 'Gemma 4 E2B';
    const size = gb(st.sizeBytes || caps.sizeBytes) || '2.8GB';
    const downloading = st.state === 'downloading' || Boolean(local.controller);
    const ratio = Number.isFinite(local.progress) && local.controller ? local.progress : (st.progress || 0);
    let badge;
    if (unsupported) badge = h('span', { class: 'badge badge-muted' }, '이 기기 미지원');
    else if (st.state === 'ready') badge = h('span', { class: 'badge badge-ok' }, '✅ 준비됨');
    else if (st.state === 'error') badge = h('span', { class: 'badge badge-error' }, '⚠️ 오류');
    else if (downloading) badge = h('span', { class: 'badge badge-accent' }, `받는 중 ${Math.round(ratio * 100)}%`);
    else badge = h('span', { class: 'badge badge-warn' }, '받기 전');
    const bar = progressBar(ratio, downloading ? `${Math.round(ratio * 100)}%${local.text ? ` · ${local.text}` : ''}` : '');
    bar.el.hidden = !downloading;
    const actions = [];
    if (unsupported) {
      actions.push(h('p', { class: 'muted small' }, caps.reason || st.reason || '이 기기에서는 기기 안 AI 를 쓸 수 없어요.'));
    } else if (st.state === 'ready') {
      const del = h('button', { type: 'button', class: 'btn btn-outline btn-danger-outline btn-sm', disabled: !ctx.has('ai.localRemove'), 'aria-label': '기기 안 AI 모델 삭제' }, '🗑️ 삭제');
      del.addEventListener('click', async () => {
        const ok = await confirmSheet({ title: '기기 안 AI 를 지울까요?', message: `${label}(${size})를 이 기기에서 지워요. 지우면 온라인 AI 나 간단 초안으로 대신 만들어요.`, okLabel: '지우기', danger: true });
        if (!ok) return;
        await withLoading(del, async () => {
          try { await ctx.call('ai.localRemove'); toast('기기 안 AI 를 지웠어요.'); } catch (err) { toastError(err); }
        });
        await loadLocal(); await ctx.refreshAi(); renderStorage();
      });
      actions.push(del);
    } else if (downloading) {
      const stop = h('button', { type: 'button', class: 'btn btn-outline btn-sm', disabled: !local.controller }, '받기 멈추기');
      stop.addEventListener('click', () => local.controller?.abort());
      actions.push(stop);
    } else {
      const get = h('button', { type: 'button', class: 'btn btn-primary btn-sm', disabled: !ctx.has('ai.localDownload') }, st.state === 'error' ? '다시 받기' : `📥 받기 (${size})`);
      get.addEventListener('click', () => startLocalDownload(label, size));
      actions.push(get);
    }
    mount(localBox, h('div', { class: 'model-card local-ai-card' },
      h('div', { class: 'model-top' },
        h('span', { class: 'model-emoji', 'aria-hidden': 'true' }, '🧠'),
        h('div', { class: 'row-main' },
          h('div', { class: 'row-title' }, '기기 안 AI', h('span', { class: 'badge badge-subtle' }, '컴퓨터 전용(WebGPU)')),
          h('div', { class: 'row-sub' }, `${label} · ${size} · 대본·가사·목소리 설명을 인터넷 없이 만들어요.`)),
        badge),
      st.state === 'error' && st.error ? h('p', { class: 'notice notice-error small' }, String(st.error)) : null,
      bar.el,
      h('div', { class: 'btn-row' }, actions)));
  }
  async function startLocalDownload(label, size) {
    const ok = await confirmSheet({
      title: `기기 안 AI 를 받을까요? (${size})`,
      message: `${label} 모델(${size})을 이 기기에 받아요. 와이파이에서 받아 주세요. 받은 뒤에는 인터넷 없이 대본·가사·목소리 설명을 만들어요.`,
      okLabel: `📥 받기 (${size})`,
    });
    if (!ok) return;
    local.controller = new AbortController();
    local.progress = 0; local.text = '';
    renderLocal();
    try {
      await ctx.call('ai.localDownload', (p) => {
        local.progress = Number(p?.progress) || 0;
        local.text = p?.total ? `${formatBytes(p.loaded)} / ${formatBytes(p.total)}` : (p?.text ? String(p.text).slice(0, 60) : '');
        renderLocal();
      }, { signal: local.controller.signal });
      toast('기기 안 AI 준비 완료! 이제 인터넷 없이 대본·가사를 써요.', 'success');
    } catch (err) {
      if (err?.name === 'AbortError' || err?.code === 'aborted' || local.controller?.signal.aborted) toast('받기를 멈췄어요.');
      else toastError(err);
    } finally {
      local.controller = null;
      await loadLocal(); await ctx.refreshAi(); renderStorage();
    }
  }
  if (ctx.has('ai.onLocalStatus')) {
    try {
      ctx.fn('ai.onLocalStatus')((st) => {
        local.st = { ...(local.st || {}), ...st };
        local.loaded = true;
        if (Number.isFinite(st?.progress) && local.controller) local.progress = st.progress;
        if (ctx.route === 'settings') renderLocal();
      });
    } catch { /* 이벤트 미지원 */ }
  }

  // ------------------------------------------------------------ 선택 추가 기능 (ElevenLabs)
  function renderExtras() {
    const musicSwitch = h('input', { type: 'checkbox', checked: Boolean(ctx.settings.musicOnlineEngine), 'aria-describedby': 'set-music-online-desc' });
    musicSwitch.addEventListener('change', async () => {
      try {
        await ctx.saveSettings({ musicOnlineEngine: musicSwitch.checked });
        toast(musicSwitch.checked ? '노래 만들기에서 온라인 엔진도 고를 수 있어요.' : '노래는 앱 안 엔진으로만 만들어요.');
      } catch (err) { toastError(err); musicSwitch.checked = !musicSwitch.checked; }
    });
    let cloneNotice = '';
    try { cloneNotice = ctx.fn('ai.cloneInfo')?.()?.eleven?.notice || ''; } catch { cloneNotice = ''; }
    mount(extraBox,
      keyRow({ id: 'eleven', label: 'ElevenLabs', settingKey: 'elevenApiKey', placeholder: 'sk_… (ElevenLabs API 키)', help: '온라인 목소리 읽기 · 온라인 노래 엔진 · 목소리 디자인(온라인)' }),
      h('label', { class: 'switch-row' }, musicSwitch,
        h('span', null, h('strong', null, '🎵 노래 만들기: 온라인 엔진 추가 사용'),
          h('small', { id: 'set-music-online-desc' }, 'ElevenLabs Music(인터넷·유료 요금제·내 키)도 고를 수 있게 해요. 꺼 두면 앱 안 엔진만 써요.'))),
      cloneNotice ? h('p', { class: 'notice small' }, `🧬 온라인 복제: ${cloneNotice}`) : null);
  }

  function renderQuality() {
    const seg = segmented({
      label: '기본 품질',
      value: ctx.settings.defaultQuality || 'normal',
      options: [{ id: 'fast', label: '⚡ 빠르게' }, { id: 'normal', label: '보통' }, { id: 'high', label: '✨ 고품질' }],
      onChange: async (q) => {
        try { await ctx.saveSettings({ defaultQuality: q }); toast('기본 품질을 바꿨어요.'); } catch (err) { toastError(err); }
      },
    });
    mount(qualityBox, seg.el);
  }

  function renderInstall() {
    const standalone = matchMedia('(display-mode: standalone)').matches || navigator.standalone === true;
    const guide = [
      ['📱', 'iPhone · iPad (Safari)', '아래쪽 공유 버튼 → ‘홈 화면에 추가’'],
      ['🤖', 'Android (Chrome)', '오른쪽 위 ⋮ → ‘앱 설치’ 또는 ‘홈 화면에 추가’'],
      ['💻', 'PC (Chrome · Edge)', '주소창 오른쪽의 설치 아이콘(⊕) 누르기'],
      ['🍎', 'Mac (Safari)', '메뉴 막대 파일 → ‘Dock에 추가’'],
    ];
    let installBtn = null;
    if (standalone) {
      installBtn = h('p', { class: 'notice notice-ok' }, '✅ 지금 앱으로 실행 중이에요.');
    } else if (ctx.installPrompt) {
      installBtn = h('button', { type: 'button', class: 'btn btn-primary' }, '📲 앱 설치');
      installBtn.addEventListener('click', async () => {
        const p = ctx.installPrompt;
        if (!p) return;
        try {
          p.prompt();
          const choice = await p.userChoice;
          if (choice?.outcome === 'accepted') toast('설치했어요!', 'success');
        } catch (err) { toastError(err); }
        ctx.installPrompt = null;
        renderInstall();
      });
    }
    mount(installBox, installBtn,
      h('ul', { class: 'guide-list' }, guide.map(([emoji, title, how]) => h('li', null,
        h('span', { class: 'guide-emoji', 'aria-hidden': 'true' }, emoji),
        h('span', null, h('strong', null, title), h('small', null, how))))));
  }

  ctx.on('status', () => { if (ctx.route === 'settings') renderModels(); });
  ctx.on('download', () => { if (ctx.route === 'settings') renderModels(); });
  ctx.on('ai', () => { if (ctx.route === 'settings') renderAi(); });
  ctx.on('settings', (s) => {
    if (ctx.route !== 'settings') return;
    const sw = extraBox.querySelector('.switch-row input');
    if (sw && sw.checked !== Boolean(s?.musicOnlineEngine)) sw.checked = Boolean(s?.musicOnlineEngine);
  });
  ctx.on('install', renderInstall);
  ctx.on('online', () => { if (ctx.route === 'settings') renderAi(); });

  return {
    init() { renderInstall(); },
    show() { renderModels(); renderStorage(); renderAi(); renderQuality(); renderInstall(); loadLocal(); },
  };
}
