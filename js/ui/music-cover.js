// 🎤 노래 만들기 → "내 노래로 부르기" (#music 의 두 번째 모드). js/ui/music.js 가 만들고 끼워 넣는다.
// 기준 노래(파일·녹음) → [목소리·반주 나누기] → 멜로디 읽기 → 내 가사 → (보컬 카드는 music.js 공용) → 음 높이·반주 → 부르기.
// 엔진: engine.cover (js/engine/cover/index.js). 모두 기기 안에서 처리하고, 기준 노래는 저장하지 않는다(메모리에만).
// 실제 가수 목소리는 흉내 내지 않는다: 부르는 목소리는 앱 목소리(프리셋) 또는 사용자가 직접 등록한 목소리뿐이다.
import { h, mount, toast, toastError, segmented, progressBar, formatTime, formatBytes, lsGet, lsSet } from './util.js';

const DRAFT_KEY = 'vs_cover_draft';
const KEY_RANGE = 6;
const REC_MAX_SEC = 180;
const ACCEPT = 'audio/*,.mp3,.m4a,.aac,.wav,.ogg,.oga,.opus,.flac,.webm';

const fmtSec = (s) => formatTime(Math.max(0, s || 0));

export function createCoverPanel(ctx, hooks = {}) {
  const C = () => ctx.engine?.cover || null;
  const draft = lsGet(DRAFT_KEY, {});
  const S = {
    file: null,          // { blob, name, durationSec, source:'file'|'mic', url }  (no decoded audio kept)
    kind: 'song',        // 'song' (반주 있음 → 나누기) | 'vocal' (목소리만 / 녹음)
    ref: null,           // engine.cover.analyze 결과 (메모리에만)
    refKey: '',
    lyrics: draft.lyrics || '',
    overrides: {},       // phrase index → text (가사 맞추기에서 고친 줄)
    keyShift: Number.isFinite(draft.keyShift) ? draft.keyShift : 0,
    withAccomp: draft.withAccomp !== false,
    sep: { state: 'unknown' },
    sepDl: null,         // { loaded, total } while downloading
    sepController: null,
    analyzing: null,     // AbortController
    rec: null,           // recording in progress
    lastLines: null,
    showAlign: false,
    loadGen: 0,          // file-load token: only the latest pick may commit
    loading: null,       // { name } while a picked file is being checked
    kindPicked: null,    // the sound type the user chose themselves (kept for the next file)
  };
  const saveDraft = () => lsSet(DRAFT_KEY, { lyrics: S.lyrics, keyShift: S.keyShift, withAccomp: S.withAccomp });

  // object URLs: revoke at once unless the player is still using one; those wait until playback moves on
  const retired = new Set();
  function retireUrl(u) {
    if (!u) return;
    if (ctx.player?.uses?.(u)) retired.add(u);
    else setTimeout(() => URL.revokeObjectURL(u), 1000);
  }
  function sweepUrls() {
    for (const u of retired) if (!ctx.player?.uses?.(u)) { retired.delete(u); URL.revokeObjectURL(u); }
  }
  ctx.on?.('player', sweepUrls);
  ctx.on?.('player-ended', sweepUrls);

  // ------------------------------------------------------------ ① 기준 노래
  const fileIn = h('input', { type: 'file', accept: ACCEPT, class: 'cv-file-input', 'aria-label': '기준 노래 파일', tabindex: '-1' });
  const pickBtn = h('button', { type: 'button', class: 'btn btn-secondary' }, '📁 노래 파일 고르기');
  const recBtn = h('button', { type: 'button', class: 'btn btn-outline' }, '🎙️ 직접 불러서 녹음');
  const recSlot = h('div', { class: 'cv-rec', hidden: true, 'aria-live': 'polite' });
  const fileSlot = h('div', { class: 'cv-file', hidden: true });
  const kindSlot = h('div', { class: 'field cv-kind', hidden: true });
  const sepSlot = h('div', { class: 'cv-sep', 'aria-live': 'polite' });
  const warnSlot = h('div', { class: 'cv-warn' });
  const analyzeBtn = h('button', { type: 'button', class: 'btn btn-primary btn-lg cv-analyze' }, '🔍 멜로디 읽기');
  const anBar = progressBar(0, '');
  const anCancel = h('button', { type: 'button', class: 'btn btn-outline cv-an-cancel' }, '취소');
  const anBusy = h('div', { class: 'cv-an-busy', hidden: true }, h('div', { class: 'cv-an-main' }, anBar.el), anCancel);
  const melodySlot = h('div', { class: 'cv-melody', 'aria-live': 'polite' });

  const refCard = h('section', { class: 'card mu-card cv-card', 'aria-labelledby': 'cv-h1' },
    h('h2', { class: 'mu-step', id: 'cv-h1' }, h('span', { class: 'mu-step-no' }, '1'), '기준 노래'),
    h('p', { class: 'hint mu-step-desc' }, '부르고 싶은 노래 파일을 넣거나, 직접 불러서(흥얼거려도 돼요) 녹음해요. 그 노래의 멜로디와 박자 그대로 새 가사를 불러 줘요.'),
    h('p', { class: 'notice cv-rights' }, h('strong', null, '🎼 권리가 있는 노래만 써 주세요.'), ' 직접 만든 곡이나 사용 허락을 받은 곡, 또는 혼자 듣는 용도로만 써 주세요. 실제 가수의 목소리는 흉내 내지 않아요 — 앱 목소리나 내가 등록한 목소리로 불러요.'),
    h('div', { class: 'btn-row btn-row-2' }, pickBtn, recBtn),
    fileIn, recSlot, fileSlot, kindSlot, sepSlot, warnSlot, analyzeBtn, anBusy, melodySlot);

  // ------------------------------------------------------------ ② 새 가사
  const lyricsIn = h('textarea', { class: 'input mu-lyrics cv-lyrics', rows: '8', maxlength: '3000', 'aria-label': '새 가사',
    placeholder: '한 줄에 한 소절씩 내 가사를 써 주세요.\n예)\n창문을 열면 바람이 불어\n오늘도 너를 생각해' });
  lyricsIn.value = S.lyrics;
  const fitSlot = h('div', { class: 'mu-fit', 'aria-live': 'polite' });
  const alignBtn = h('button', { type: 'button', class: 'link-btn cv-align-btn', 'aria-expanded': 'false' }, '🎯 가사 맞추기 (소절마다 고치기)');
  const alignSlot = h('div', { class: 'cv-align', hidden: true });
  const lyricsCard = h('section', { class: 'card mu-card cv-card', 'aria-labelledby': 'cv-h2' },
    h('h2', { class: 'mu-step', id: 'cv-h2' }, h('span', { class: 'mu-step-no' }, '2'), '새 가사'),
    h('p', { class: 'hint mu-step-desc' }, '내가 쓴 가사로 불러요. 음 하나에 한 글자씩, 한 줄이 한 소절이 돼요. 원곡 가사는 저작권이 있을 수 있으니 넣지 말아 주세요.'),
    lyricsIn, fitSlot, alignBtn, alignSlot);

  // ------------------------------------------------------------ ④ 음 높이 · 반주 (보컬 카드 다음)
  const keyValue = h('span', { class: 'mu-key-value', 'aria-live': 'polite' });
  const keyDown = h('button', { type: 'button', class: 'btn btn-outline mu-key-btn', 'aria-label': '반음 낮게' }, '− 낮게');
  const keyUp = h('button', { type: 'button', class: 'btn btn-outline mu-key-btn', 'aria-label': '반음 높게' }, '높게 +');
  const accToggle = h('input', { type: 'checkbox', class: 'mu-switch-input', 'aria-describedby': 'cv-acc-desc' });
  const accDesc = h('small', { id: 'cv-acc-desc' });
  const optsCard = h('section', { class: 'card mu-card cv-card', 'aria-labelledby': 'cv-h4' },
    h('h2', { class: 'mu-step', id: 'cv-h4' }, h('span', { class: 'mu-step-no' }, '4'), '음 높이 · 반주'),
    h('div', { class: 'field' }, h('span', { class: 'field-label' }, '음 높이'),
      h('div', { class: 'mu-key' }, keyDown, keyValue, keyUp),
      h('span', { class: 'hint' }, '고른 목소리에 맞게 한 옥타브씩 자동으로 맞춰요. 반음씩 옮기면 반주도 같이 옮겨요.')),
    h('label', { class: 'mu-switch' }, accToggle, h('span', { class: 'mu-switch-ui', 'aria-hidden': 'true' }),
      h('span', { class: 'mu-switch-text' }, h('strong', null, '반주 넣기'), accDesc)));

  // ------------------------------------------------------------ 상태 그리기
  const changed = () => hooks.onChange?.();

  function renderFile() {
    const f = S.file;
    pickBtn.disabled = !!S.loading;
    if (S.loading) {
      fileSlot.hidden = false; kindSlot.hidden = true; mount(kindSlot);
      mount(fileSlot, h('div', { class: 'cv-file-row is-loading', 'aria-busy': 'true' },
        h('span', { class: 'cv-file-icon', 'aria-hidden': 'true' }, '⏳'),
        h('span', { class: 'cv-file-main' }, h('strong', { class: 'cv-file-name' }, S.loading.name), h('small', null, '파일을 여는 중…'))));
      return;
    }
    fileSlot.hidden = !f;
    kindSlot.hidden = !f;
    if (!f) { mount(fileSlot); mount(kindSlot); return; }
    const play = h('button', { type: 'button', class: 'btn btn-outline btn-sm cv-mini' }, '▶ 듣기');
    play.addEventListener('click', () => ctx.player.play({ url: f.url, title: f.name, subtitle: '🎼 기준 노래', owner: 'music', key: `cover-src:${f.url}` }).catch(toastError));
    mount(fileSlot, h('div', { class: 'cv-file-row' },
      h('span', { class: 'cv-file-icon', 'aria-hidden': 'true' }, f.source === 'mic' ? '🎙️' : '🎼'),
      h('span', { class: 'cv-file-main' }, h('strong', { class: 'cv-file-name' }, f.name), h('small', null, `${fmtSec(f.durationSec)} · ${f.source === 'mic' ? '직접 녹음' : '파일'}`)),
      play));
    mount(kindSlot, h('span', { class: 'field-label' }, '이 소리는?'),
      segmented({ options: [{ id: 'song', label: '반주 있는 노래' }, { id: 'vocal', label: '목소리만 있어요' }], value: S.kind, label: '기준 노래 종류',
        onChange: (v) => { S.kind = v; S.kindPicked = v; invalidate(); renderAll(); } }).el,
      h('span', { class: 'hint' }, S.kind === 'song'
        ? '목소리와 반주를 나눈 뒤, 목소리에서 멜로디를 읽고 반주 위에 새로 불러요.'
        : '나누지 않고 그대로 멜로디를 읽어요(반주 없이 목소리만 나와요). 직접 녹음이나 목소리만 있는 파일에 좋아요.'));
  }

  function renderSep() {
    if (!S.file || S.kind !== 'song') { mount(sepSlot); return; }
    const st = S.sep;
    if (st.state === 'ready') {
      mount(sepSlot, h('p', { class: 'hint cv-sep-ok' }, '✅ 목소리·반주 나누기 준비됨 · 인터넷 없이 돼요'));
      return;
    }
    const size = formatBytes((st.modelBytes || 17826433) + (st.runtimeBytes || 0));
    const busy = st.state === 'downloading' || !!S.sepDl;
    const bar = progressBar(0, '');
    if (busy) {
      const r = S.sepDl?.total ? S.sepDl.loaded / S.sepDl.total : st.progress || 0;
      bar.set(r, `${Math.round(r * 100)}%${S.sepDl?.total ? ` · ${formatBytes(S.sepDl.loaded)} / ${formatBytes(S.sepDl.total)}` : ''}`);
    }
    const dlBtn = h('button', { type: 'button', class: 'btn btn-primary', disabled: busy || !navigator.onLine }, busy ? '받는 중…' : `📥 받기 (${size})`);
    dlBtn.addEventListener('click', downloadSep);
    const noAcc = h('button', { type: 'button', class: 'link-btn' }, '나누지 않고 반주 없이 만들기 ›');
    noAcc.addEventListener('click', () => { S.kind = 'vocal'; S.kindPicked = 'vocal'; invalidate(); renderAll(); toast('반주 없이 목소리만 만들어요. 반주가 큰 노래는 멜로디를 잘못 읽을 수 있어요.'); });
    mount(sepSlot, h('div', { class: `notice ${st.state === 'error' ? 'notice-warn' : ''} cv-sep-card` },
      h('strong', null, '📥 목소리·반주 나누기 모델이 필요해요'),
      h('p', null, `노래에서 목소리와 반주를 이 기기 안에서 나눠요. 처음 한 번만 받으면(${size}) 그다음부터는 인터넷 없이 돼요.`),
      st.state === 'error' ? h('p', { class: 'small' }, `받지 못했어요: ${st.error || '알 수 없는 오류'}`) : null,
      !navigator.onLine ? h('p', { class: 'small' }, '지금은 오프라인이에요. 인터넷에 연결되면 받을 수 있어요.') : null,
      busy ? bar.el : null,
      h('div', { class: 'cv-sep-actions' }, dlBtn, noAcc)));
  }

  function renderWarn() {
    const out = [];
    const c = C();
    if (S.file && c) {
      const lim = c.limits || { warnSec: 240, maxSec: 360 };
      if (S.file.durationSec > lim.maxSec + 1) out.push(h('p', { class: 'notice notice-error' }, c.tooLongMessage ? c.tooLongMessage(S.file.durationSec) : `노래가 너무 길어요(${fmtSec(S.file.durationSec)}).`));
      else if (S.file.durationSec > lim.warnSec) out.push(h('p', { class: 'notice notice-warn' }, `⏳ ${fmtSec(S.file.durationSec)} 길이의 노래예요. 길수록 오래 걸리고 메모리를 많이 써요.${lim.mobile ? ` 휴대폰에서는 ${Math.round(lim.maxSec / 60)}분까지 넣을 수 있어요.` : ''} 1~3분 길이를 권장해요.`));
      const hint = c.deviceHint?.();
      if (hint?.slow && S.kind === 'song') out.push(h('p', { class: 'notice notice-warn' }, `⏳ ${hint.reason} 목소리·반주 나누기는 기기 성능을 많이 써요. 화면을 켜 둔 채 기다려 주세요.`));
    }
    mount(warnSlot, out);
  }

  function noteSvg(notes, { width = 0 } = {}) {
    if (!notes?.length) return null;
    const ms = notes.map((n) => n.semitone ?? Math.round(n.midi));
    const lo = Math.min(...ms) - 1, hi = Math.max(...ms) + 1;
    const t0 = notes[0].startSec, t1 = notes[notes.length - 1].startSec + notes[notes.length - 1].durSec;
    const pxS = width ? Math.max(8, width / Math.max(1, t1 - t0)) : 22, rowH = 6;
    const W = Math.ceil((t1 - t0) * pxS) + 8, H = (hi - lo + 1) * rowH + 8;
    const NS = 'http://www.w3.org/2000/svg';
    const svg = document.createElementNS(NS, 'svg');
    svg.setAttribute('viewBox', `0 0 ${W} ${H}`); svg.setAttribute('width', String(W)); svg.setAttribute('height', String(H));
    svg.setAttribute('role', 'img'); svg.setAttribute('aria-label', `읽어 낸 멜로디: 음 ${notes.length}개`);
    for (const n of notes) {
      const r = document.createElementNS(NS, 'rect');
      const m = n.semitone ?? Math.round(n.midi);
      r.setAttribute('x', 4 + (n.startSec - t0) * pxS); r.setAttribute('y', 4 + (hi - m) * rowH);
      r.setAttribute('width', Math.max(2, n.durSec * pxS - 1)); r.setAttribute('height', rowH - 1); r.setAttribute('rx', 2);
      r.setAttribute('class', 'mu-nv-note');
      svg.append(r);
    }
    return svg;
  }

  function renderMelody() {
    const busy = !!S.analyzing;
    analyzeBtn.hidden = busy || !S.file || !!S.ref;
    analyzeBtn.disabled = !canAnalyze();
    anBusy.hidden = !busy;
    if (!S.ref) { mount(melodySlot); return; }
    const r = S.ref;
    const sungSec = r.notes.reduce((a, n) => a + n.durSec, 0);
    const btns = [];
    if (r.accL) {
      const vBtn = h('button', { type: 'button', class: 'btn btn-outline btn-sm' }, '▶ 나눈 목소리');
      const aBtn = h('button', { type: 'button', class: 'btn btn-outline btn-sm' }, '▶ 나눈 반주');
      vBtn.addEventListener('click', () => playStem('vocal'));
      aBtn.addEventListener('click', () => playStem('acc'));
      btns.push(vBtn, aBtn);
    }
    const again = h('button', { type: 'button', class: 'link-btn' }, '다시 읽기');
    again.addEventListener('click', () => { invalidate(); renderAll(); analyze(); });
    mount(melodySlot,
      h('p', { class: 'mu-fit-line is-ok' }, `🎵 멜로디를 읽었어요: 음 ${r.notes.length}개 · 소절 ${r.phrases.length}개`),
      h('p', { class: 'hint' }, `노래 ${fmtSec(r.durationSec)} 중 부르는 부분 약 ${fmtSec(sungSec)} · 처리 ${((r.stats?.totalMs || 0) / 1000).toFixed(1)}초${r.stats?.separateMs ? ` (나누기 ${(r.stats.separateMs / 1000).toFixed(1)}초)` : ''}`),
      h('div', { class: 'mu-notes cv-notes', tabindex: '0', 'aria-label': '읽어 낸 멜로디 (옆으로 밀어서 보기)' }, noteSvg(r.notes)),
      btns.length ? h('div', { class: 'cv-stem-row' }, btns, again) : h('div', { class: 'cv-stem-row' }, again));
  }

  const stemUrls = {};
  async function playStem(which) {
    const r = S.ref;
    if (!r) return;
    const c = C();
    if (!c?.stemBlob) return;
    stemUrls[r.id] ||= {};
    for (const k of Object.keys(stemUrls)) if (k !== r.id) { retireUrl(stemUrls[k].vocal); retireUrl(stemUrls[k].acc); delete stemUrls[k]; }
    if (!stemUrls[r.id][which]) { const b = c.stemBlob(r, which); if (!b) return; stemUrls[r.id][which] = URL.createObjectURL(b); }
    const u = stemUrls[r.id][which];
    ctx.player.play({ url: u, title: which === 'vocal' ? '나눈 목소리' : '나눈 반주', subtitle: '🎼 기준 노래에서 나눔', owner: 'music', key: `cover-stem:${which}:${r.id}` }).catch(toastError);
  }

  // 가사 ↔ 소절
  function currentLines() {
    const c = C();
    if (!S.ref || !c) return [];
    const auto = c.distribute(S.ref, S.lyrics).map((l) => l.text);
    return auto.map((t, i) => (S.overrides[i] !== undefined ? S.overrides[i] : t));
  }

  function renderFit() {
    const c = C();
    const lines = c?.lyricLines ? c.lyricLines(S.lyrics) : [];
    const syl = lines.join('').replace(/\s/g, '').length;
    if (!S.ref) {
      mount(fitSlot, h('p', { class: 'hint' }, S.lyrics.trim() ? `${lines.length}줄 · 한글 ${syl}글자 · 멜로디를 읽으면 음 개수와 맞춰 볼게요.` : '가사를 써 주세요. 멜로디를 먼저 읽으면 몇 글자가 필요한지 알려 줘요.'));
      alignBtn.hidden = true; alignSlot.hidden = true;
      return;
    }
    const n = S.ref.notes.length;
    const all = currentLines();
    const used = all.join('').replace(/\s/g, '').length;
    const diff = used - n;
    const state = !used ? 'empty' : Math.abs(diff) <= Math.max(2, n * 0.08) ? 'ok' : diff < 0 ? 'short' : 'long';
    mount(fitSlot,
      h('p', { class: `mu-fit-line ${state === 'ok' ? 'is-ok' : state === 'empty' ? 'is-info' : 'is-warn'}` },
        state === 'empty' ? `음 ${n}개예요. 한글 ${n}글자 정도 써 주세요.`
          : state === 'ok' ? `🎯 음 ${n}개 · 가사 ${used}글자 — 잘 맞아요`
            : state === 'short' ? `음 ${n}개 · 가사 ${used}글자 — 글자가 ${-diff}개 모자라요. 몇 음은 한 글자를 길게 늘여 불러요.`
              : `음 ${n}개 · 가사 ${used}글자 — 글자가 ${diff}개 많아요. 긴 음을 나눠서 불러요.`),
      h('p', { class: 'hint' }, `소절 ${S.ref.phrases.length}개 · 가사 ${lines.length}줄${lines.length && lines.length !== S.ref.phrases.length ? ' (소절 수에 맞춰 자동으로 나눠요)' : ''}`));
    alignBtn.hidden = !S.lyrics.trim();
    alignBtn.setAttribute('aria-expanded', String(S.showAlign));
    alignSlot.hidden = !S.showAlign || !S.lyrics.trim();
    if (S.showAlign) renderAlign(all);
  }

  function renderAlign(all = currentLines()) {
    const c = C();
    const rows = S.ref.phrases.map((p, i) => {
      const notes = c.phraseNotes(S.ref, i);
      const inp = h('input', { class: 'input cv-align-in', type: 'text', maxlength: '120', value: all[i] || '', 'aria-label': `${i + 1}번째 소절 가사` });
      const badge = h('span', { class: 'cv-align-badge' });
      const paint = () => {
        const f = c.fit(inp.value, notes);
        const k = f.syllables.length;
        badge.textContent = !k ? `음 ${notes.length} · 비어 있음` : k === notes.length ? `음 ${notes.length} · ${k}자 ✓` : `음 ${notes.length} · ${k}자`;
        badge.className = `cv-align-badge ${!k ? 'is-empty' : k === notes.length ? 'is-ok' : 'is-off'}`;
      };
      paint();
      inp.addEventListener('input', () => { S.overrides[i] = inp.value; paint(); renderFitSummaryOnly(); changed(); });
      const play = h('button', { type: 'button', class: 'icon-btn cv-align-play', 'aria-label': `${i + 1}번째 소절 원곡 듣기` }, '▶');
      play.addEventListener('click', () => {
        if (!S.file) return;
        ctx.player.play({ url: S.file.url, title: S.file.name, subtitle: '🎼 기준 노래', owner: 'music', key: `cover-src:${S.file.url}`, startMs: Math.max(0, p.startSec * 1000 - 300) }).catch(toastError);
      });
      return h('div', { class: 'cv-align-row' },
        h('span', { class: 'cv-align-time' }, fmtSec(p.startSec)), play, inp, badge);
    });
    const reset = h('button', { type: 'button', class: 'btn btn-outline btn-sm' }, '↺ 자동으로 다시 나누기');
    reset.addEventListener('click', () => { S.overrides = {}; renderFit(); changed(); });
    mount(alignSlot, h('p', { class: 'hint' }, '소절마다 부를 가사를 고칠 수 있어요. 음 개수와 글자 수가 같으면 가장 또렷해요. ▶로 원곡 그 부분을 들어 보세요.'), rows, reset);
  }
  function renderFitSummaryOnly() {
    // keep the inputs (and focus) — only refresh the first summary lines
    const n = S.ref.notes.length;
    const used = currentLines().join('').replace(/\s/g, '').length;
    const first = fitSlot.firstElementChild;
    if (first) first.textContent = `음 ${n}개 · 가사 ${used}글자${Math.abs(used - n) <= Math.max(2, n * 0.08) ? ' — 잘 맞아요' : ''}`;
  }

  function renderKey() {
    const k = S.keyShift;
    keyValue.textContent = k === 0 ? '자동' : k > 0 ? `자동 +${k}` : `자동 ${k}`;
    keyDown.disabled = k <= -KEY_RANGE;
    keyUp.disabled = k >= KEY_RANGE;
  }
  function renderAcc() {
    const has = !!S.ref?.accL || (!S.ref && S.kind === 'song');
    accToggle.disabled = !has;
    accToggle.checked = has && S.withAccomp;
    accDesc.textContent = has ? '나눈 반주 위에 불러요. 끄면 목소리만 나와요(아카펠라).' : '반주가 없는 기준 노래라 목소리만 나와요.';
  }

  function renderAll() { renderFile(); renderSep(); renderWarn(); renderMelody(); renderFit(); renderKey(); renderAcc(); changed(); }

  // ------------------------------------------------------------ 동작
  function invalidate() {
    if (S.analyzing) S.analyzing.abort();
    S.ref = null; S.overrides = {};
    for (const k of Object.keys(stemUrls)) { retireUrl(stemUrls[k].vocal); retireUrl(stemUrls[k].acc); delete stemUrls[k]; }
  }

  function canAnalyze() {
    if (!S.file || S.loading || S.analyzing || !C()) return false;
    if (S.kind === 'song' && S.sep.state !== 'ready') return false;
    const lim = C().limits || { maxSec: 360 };
    return S.file.durationSec <= lim.maxSec + 1;
  }

  async function refreshSep() {
    const c = C();
    if (!c?.status) { S.sep = { state: 'unavailable' }; return; }
    try { S.sep = await c.status(); } catch (err) { S.sep = { state: 'error', error: err?.message }; }
  }

  async function downloadSep() {
    const c = C();
    if (!c || S.sepDl) return;
    S.sepDl = { loaded: 0, total: 0 };
    S.sepController = new AbortController();
    renderSep();
    let last = 0;
    try {
      await c.download((p) => {
        S.sepDl = { loaded: p.loaded || 0, total: p.total || 0 };
        const now = Date.now(); if (now - last > 200) { last = now; renderSep(); }
      }, { signal: S.sepController.signal });
      toast('목소리·반주 나누기 모델을 받았어요. 이제 인터넷 없이 쓸 수 있어요.', 'success');
    } catch (err) { if (err?.name !== 'AbortError') toastError(err, '모델을 받지 못했어요: '); } finally {
      S.sepDl = null; S.sepController = null;
      await refreshSep();
      renderAll();
    }
  }

  /**
   * A picked / recorded file: checked cheaply (size, header, metadata — never fully decoded unless its length can't be
   * known otherwise) and kept only as the Blob. Overlapping picks: only the latest commits (load token).
   */
  async function setFile(blob, name, source) {
    const c = C();
    if (!c) { toast('노래 부르기 기능을 불러오지 못했어요.'); return; }
    const gen = ++S.loadGen;
    invalidate(); // the old reference can't be analysed / used while the new one loads
    S.loading = { name: name || '기준 노래' };
    renderAll();
    try {
      let { durationSec } = await c.probe(blob);
      if (durationSec == null && gen === S.loadGen) durationSec = (await c.decode(blob)).durationSec; // e.g. recorder webm
      if (gen !== S.loadGen) return; // a newer pick won
      retireUrl(S.file?.url);
      invalidate();
      S.file = { blob, name: name || '기준 노래', durationSec, source, url: URL.createObjectURL(blob) };
      S.kind = source === 'mic' ? 'vocal' : S.kindPicked || 'song';
    } catch (err) {
      if (gen !== S.loadGen) return;
      if (err?.code === 'too-long' || err?.code === 'too-short' || err?.code === 'empty') toast(err.message, 'error', { duration: 9000 });
      else toastError(err);
    } finally {
      if (gen === S.loadGen) { S.loading = null; renderAll(); }
    }
  }

  async function analyze({ fromRun = false, signal = null } = {}) {
    const c = C();
    if (!c || !S.file) return null;
    if (S.ref) return S.ref;
    if (!canAnalyze()) {
      if (S.kind === 'song' && S.sep.state !== 'ready') toast('먼저 목소리·반주 나누기 모델을 받아 주세요.');
      return null;
    }
    const ac = new AbortController();
    const file = S.file;
    S.analyzing = ac;
    // the main 취소 (generation) also stops an analysis it started
    const onOuter = () => ac.abort();
    if (signal) { if (signal.aborted) ac.abort(); else signal.addEventListener('abort', onOuter, { once: true }); }
    anBar.set(0.01, '준비하는 중…');
    renderMelody(); changed();
    try {
      const ref = await c.analyze(file.blob, {
        mode: S.kind === 'song' ? 'separate' : 'vocal', signal: ac.signal, name: file.name,
        onProgress: (p) => { if (ac.signal.aborted) return; anBar.set(p.ratio || 0, `${p.label || ''} ${Math.round((p.ratio || 0) * 100)}%`); if (fromRun) hooks.onProgress?.(p); },
      });
      if (ac.signal.aborted || S.file !== file) return null;
      S.ref = ref;
      if (!fromRun) toast(`멜로디를 읽었어요: 음 ${ref.notes.length}개. 이제 가사를 써 주세요.`, 'success');
      return ref;
    } catch (err) {
      if (err?.name === 'AbortError' || err?.code === 'aborted') { if (!fromRun) toast('멜로디 읽기를 취소했어요.'); }
      else if (err?.code === 'no-melody' || err?.code === 'too-long') toast(err.message, 'error', { duration: 8000 });
      else toastError(err);
      return null;
    } finally {
      signal?.removeEventListener('abort', onOuter);
      if (S.analyzing === ac) S.analyzing = null;
      renderAll();
    }
  }

  async function startRecording() {
    const rc = ctx.engine?.recorder;
    if (S.rec) return;
    if (typeof rc?.start !== 'function') { toast('이 기기에서는 녹음을 할 수 없어요. 파일을 골라 주세요.'); return; }
    let rec;
    try { rec = rc.start({ maxSeconds: REC_MAX_SEC }); } catch (err) { toastError(err); return; }
    S.rec = rec;
    const meter = h('span', { class: 'cv-meter-fill' });
    const time = h('span', { class: 'cv-rec-time' }, '0:00');
    const stop = h('button', { type: 'button', class: 'btn btn-primary' }, '■ 녹음 끝');
    const cancel = h('button', { type: 'button', class: 'btn btn-ghost' }, '취소');
    recSlot.hidden = false;
    mount(recSlot, h('div', { class: 'cv-rec-card' },
      h('div', { class: 'cv-rec-head' }, h('span', { class: 'cv-rec-dot', 'aria-hidden': 'true' }), h('strong', null, '녹음 중'), time),
      h('span', { class: 'cv-meter', 'aria-hidden': 'true' }, meter),
      h('p', { class: 'hint' }, `노래를 불러 주세요(가사 없이 ‘라라라’도 좋아요). 조용한 곳에서, 최대 ${REC_MAX_SEC / 60}분.`),
      h('div', { class: 'btn-row btn-row-2' }, cancel, stop)));
    const off = rec.level?.((l) => { meter.style.width = `${Math.round((l.level || 0) * 100)}%`; time.textContent = fmtSec((l.elapsedMs || 0) / 1000); });
    const end = () => { off?.(); S.rec = null; recSlot.hidden = true; mount(recSlot); };
    cancel.addEventListener('click', () => { rec.cancel?.(); end(); });
    stop.addEventListener('click', () => rec.stop());
    try {
      await rec.ready;
      const ref = await rec.done;
      end();
      if (ref?.blob) await setFile(ref.blob, `내 녹음 (${fmtSec((ref.durationMs || 0) / 1000)})`, 'mic');
      // only level warnings matter here (the length advice is for voice cloning)
      (ref?.warnings || []).filter((w, i) => ['clipping', 'quiet', 'silent', 'noisy'].includes(ref.warningCodes?.[i])).slice(0, 1).forEach((w) => toast(w, 'info', { duration: 6000 }));
    } catch (err) {
      end();
      if (err?.name !== 'AbortError' && err?.code !== 'cancelled') toastError(err, '녹음하지 못했어요: ');
    }
  }

  // 이벤트
  pickBtn.addEventListener('click', () => fileIn.click());
  fileIn.addEventListener('change', () => { const f = fileIn.files?.[0]; fileIn.value = ''; if (f) setFile(f, f.name, 'file'); });
  recBtn.addEventListener('click', startRecording);
  analyzeBtn.addEventListener('click', () => analyze());
  anCancel.addEventListener('click', () => S.analyzing?.abort());
  lyricsIn.addEventListener('input', () => { S.lyrics = lyricsIn.value; S.overrides = {}; saveDraft(); renderFit(); changed(); });
  alignBtn.addEventListener('click', () => { S.showAlign = !S.showAlign; renderFit(); });
  keyDown.addEventListener('click', () => { S.keyShift = Math.max(-KEY_RANGE, S.keyShift - 1); saveDraft(); renderKey(); });
  keyUp.addEventListener('click', () => { S.keyShift = Math.min(KEY_RANGE, S.keyShift + 1); saveDraft(); renderKey(); });
  accToggle.addEventListener('change', () => { S.withAccomp = accToggle.checked; saveDraft(); });
  ctx.on('online', () => renderSep());

  return {
    cardsBefore: [refCard, lyricsCard],
    cardsAfter: [optsCard],
    async show() {
      // follow model changes made elsewhere (removed in 설정, downloaded in another tab of the app)
      if (!S.unsubSep && C()?.onStatus) S.unsubSep = C().onStatus((st) => { if (!S.sepDl) { S.sep = st; renderSep(); renderWarn(); changed(); } });
      await refreshSep(); renderAll();
    },
    /** reason the CTA is disabled ('' = ready) */
    reason() {
      if (!C()) return '노래 부르기 기능을 불러오지 못했어요.';
      if (S.rec) return '녹음을 끝내 주세요.';
      if (S.loading) return '노래 파일을 여는 중이에요…';
      if (!S.file) return '기준 노래를 먼저 골라 주세요.';
      if (S.analyzing) return '멜로디를 읽는 중이에요…';
      if (S.file.durationSec > (C().limits?.maxSec ?? 360) + 1) return C().tooLongMessage?.(S.file.durationSec) || '노래가 너무 길어요.';
      if (S.kind === 'song' && S.sep.state !== 'ready' && !S.ref) return '목소리·반주 나누기 모델을 받거나 ‘목소리만 있어요’를 골라 주세요.';
      if (!S.lyrics.trim()) return '새 가사를 써 주세요.';
      return '';
    },
    busy: () => !!S.analyzing,
    hasRef: () => !!S.ref,
    /** analyse (if needed) then render with the given vocal param → engine result + params */
    async run({ vocal, signal, onProgress }) {
      const c = C();
      let ref = S.ref;
      if (!ref) {
        onProgress?.({ stage: 'separate', ratio: 0, label: '멜로디를 읽는 중…' });
        hooks.onProgress = onProgress;
        try { ref = await analyze({ fromRun: true, signal }); } finally { hooks.onProgress = null; }
        if (signal?.aborted) throw Object.assign(new Error('취소했어요.'), { name: 'AbortError', code: 'aborted' });
        if (!ref) throw Object.assign(new Error('멜로디를 읽지 못했어요.'), { code: 'aborted-analyze', silent: true });
      }
      if (signal?.aborted) throw Object.assign(new Error('취소했어요.'), { name: 'AbortError', code: 'aborted' });
      const lines = currentLines();
      const params = { vocal, lines, keyShift: S.keyShift, withAccomp: S.withAccomp && !!ref.accL };
      const r = await c.render(ref, params, { signal, onProgress });
      return { r, params: { ...params, lyrics: S.lyrics, cover: true, refName: S.file?.name || '', refDurationSec: ref.durationSec } };
    },
    stages: () => (S.ref ? [['voice', '목소리'], ['accomp', '반주'], ['mix', '믹스']] : [['separate', '나누기'], ['melody', '멜로디'], ['voice', '목소리'], ['mix', '믹스']]),
    refName: () => S.file?.name || '',
    hide() { S.rec?.cancel?.(); },
  };
}

export default createCoverPanel;
