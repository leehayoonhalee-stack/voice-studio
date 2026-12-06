// 합성 후 재생 + ▶ 버튼 상태 공용
import * as utilRef from './util.js';

const { h, toastError, normalizeSpec } = utilRef;

const cache = new Map(); // key -> { url, blob, sig }
const MAX_CACHE = 40;
let busyKey = null;

function remember(key, value) {
  cache.delete(key);
  cache.set(key, value);
  while (cache.size > MAX_CACHE) {
    const [oldKey, old] = cache.entries().next().value;
    cache.delete(oldKey);
    if (old?.ownUrl && old.url) setTimeout(() => URL.revokeObjectURL(old.url), 30_000);
  }
}

export function sigOf(req) {
  return JSON.stringify([req.text, req.voice, normalizeSpec(req.spec)]);
}

/** 짧은 해시(재생 키에 내용 서명을 넣을 때) */
export function hashOf(str) {
  let x = 2166136261;
  const s = String(str);
  for (let i = 0; i < s.length; i += 1) { x ^= s.charCodeAt(i); x = Math.imul(x, 16777619); }
  return (x >>> 0).toString(36);
}

/** 재생 키 = 이름 + 글·목소리·효과 서명 → 글을 고치면 다른 키가 되어 새로 만든다 */
export function playKey(prefix, req) {
  return `${prefix}:${hashOf(sigOf(req))}`;
}

export const AI_LABEL = 'AI 생성 음성';

const SERVED_EMOJI = { local: '🧠', claude: '✳️', gpt: '🟢', gemini: '🔷', rules: '📝' };
/**
 * AI 결과를 누가 만들었는지: servedBy.label 배지 + (간단 초안이면) ‘간단 초안’ 배지 + 안내(notice) 한 줄.
 * 결과 객체가 없거나 servedBy 가 없으면 null.
 */
export function aiServedInfo(result) {
  const sb = result?.servedBy;
  if (!sb && !result?.notice) return null;
  const label = sb?.label || '';
  const draft = Boolean(sb?.draft || result?.draft);
  const badges = [];
  if (label) badges.push(h('span', { class: `served-badge is-${sb.provider || 'x'}` }, `${SERVED_EMOJI[sb.provider] || '🤖'} ${label}`));
  if (draft && label !== '간단 초안') badges.push(h('span', { class: 'served-badge is-rules' }, '📝 간단 초안'));
  return h('div', { class: 'ai-served', role: 'status' },
    badges.length ? h('div', { class: 'ai-served-badges' }, h('span', { class: 'muted small' }, '만든 곳'), badges) : null,
    result?.notice ? h('p', { class: 'ai-served-notice' }, String(result.notice)) : null,
    draft && !result?.notice ? h('p', { class: 'muted small' }, '간단 초안은 정해진 틀로 만든 거예요. 마음대로 고쳐 쓰세요.') : null);
}

/** 문장을 합성(캐시)해서 돌려준다 */
export async function synth(ctx, { key, text, voice, spec }, opts) {
  const sig = sigOf({ text, voice, spec });
  const hit = key ? cache.get(key) : null;
  if (hit && hit.sig === sig) return hit;
  const r = await ctx.call('synthesize', { text, voice, spec: normalizeSpec(spec) }, opts || {});
  if (!r || (!r.url && !r.blob)) throw new Error('음성을 만들지 못했어요.');
  const url = r.url || URL.createObjectURL(r.blob);
  const value = { url, blob: r.blob, sig, durationMs: r.durationMs, ownUrl: !r.url };
  if (key) remember(key, value);
  return value;
}

/** 합성 + 미니 플레이어로 재생 */
export async function speak(ctx, { key, text, voice, spec, title, subtitle, owner = 'sample' }) {
  if (!String(text || '').trim()) throw new Error('읽을 문장이 없어요.');
  const cached = key ? cache.get(key) : null;
  if (key && ctx.player.current?.key === key && (!cached || cached.sig === sigOf({ text, voice, spec }))) {
    ctx.player.toggle();
    return;
  }
  busyKey = key;
  refreshPlayButtons(ctx);
  try {
    const r = await synth(ctx, { key, text, voice, spec });
    await ctx.player.play({ url: r.url, title, subtitle, owner, key });
  } finally {
    busyKey = null;
    refreshPlayButtons(ctx);
  }
}

/** ▶ 버튼: getReq() 가 { text, voice, spec, title, subtitle } 를 돌려준다 */
export function playButton(ctx, { key, getReq, label = '▶', title = '들어 보기', cls = 'btn-play' }) {
  const btn = h('button', { type: 'button', class: `icon-btn ${cls}`, 'aria-label': title, title, dataset: { playKey: key, playLabel: label } }, label);
  btn.addEventListener('click', async (e) => {
    e.stopPropagation();
    if (ctx.player.current?.key === key) { ctx.player.toggle(); return; }
    try {
      const req = await getReq();
      if (!req) return;
      if (req.url) {
        await ctx.player.play({ url: req.url, title: req.title, subtitle: req.subtitle, owner: 'sample', key });
        return;
      }
      await speak(ctx, { key, ...req });
    } catch (err) {
      toastError(err);
    }
  });
  syncButton(ctx, btn);
  return btn;
}

function syncButton(ctx, btn) {
  const key = btn.dataset.playKey;
  const playing = ctx.player.isPlaying(key);
  const busy = busyKey === key;
  btn.classList.toggle('is-playing', playing);
  btn.classList.toggle('is-busy', busy);
  btn.textContent = busy ? '…' : playing ? '❚❚' : btn.dataset.playLabel;
  btn.setAttribute('aria-pressed', String(playing));
}

export function refreshPlayButtons(ctx) {
  document.querySelectorAll('[data-play-key]').forEach((btn) => syncButton(ctx, btn));
}

export function installPlayButtonSync(ctx) {
  ctx.on('player', () => refreshPlayButtons(ctx));
}

/**
 * 저장·공유 시트: WAV / MP3 / (가능하면) 공유
 * getWav: async () => Blob(audio/wav)
 */
export function openExportSheet(ctx, { title, filename, getWav, onSaved }) {
  const { openSheet: open, h: el, withLoading: busy, downloadBlob: dl, toast: t, toastError: te, sanitizeFilename: sf } = utilRef;
  const base = `${sf(filename || title)}_AI음성`;
  const item = (emoji, label, sub) => el('button', { type: 'button', class: 'menu-item' },
    el('span', { class: 'menu-emoji', 'aria-hidden': 'true' }, emoji), el('span', null, el('strong', null, label), el('small', null, sub)));
  const wav = item('🎵', 'WAV로 저장', '원음 그대로 · 파일이 커요');
  const mp3 = item('🎧', 'MP3로 저장', '용량이 작아 공유하기 좋아요');
  const canShare = typeof navigator.canShare === 'function';
  const share = canShare ? item('📤', '공유하기', '메신저·메일로 보내기 (MP3)') : null;
  const sheet = open({
    title: '저장하기', subtitle: title, size: 'sheet-sm',
    body: el('div', { class: 'stack' },
      el('p', { class: 'notice ai-notice' }, el('span', { class: 'ai-badge' }, AI_LABEL), ' AI로 만든 음성이에요. 공유할 때 AI로 만들었다고 밝혀 주세요.'),
      el('div', { class: 'menu-list' }, wav, mp3, share)),
  });
  const getBlob = async (fmt) => {
    const w = await getWav();
    if (!w) throw new Error('저장할 소리가 없어요.');
    return fmt === 'mp3' ? ctx.call('toMp3', w) : w;
  };
  const run = (btn, fmt) => busy(btn, async () => {
    try {
      const blob = await getBlob(fmt);
      dl(blob, `${base}.${fmt}`);
      t(`${fmt.toUpperCase()} 파일을 저장했어요.`, 'success');
      onSaved?.(fmt);
      sheet.close();
    } catch (err) { te(err); }
  });
  wav.addEventListener('click', () => run(wav, 'wav'));
  mp3.addEventListener('click', () => run(mp3, 'mp3'));
  share?.addEventListener('click', () => busy(share, async () => {
    try {
      let blob = await getBlob('mp3');
      let file = new File([blob], `${base}.mp3`, { type: blob.type || 'audio/mpeg' });
      if (!navigator.canShare({ files: [file] })) {
        blob = await getWav();
        file = new File([blob], `${base}.wav`, { type: 'audio/wav' });
      }
      if (!navigator.canShare({ files: [file] })) throw new Error('이 기기에서는 파일 공유를 지원하지 않아요. 저장을 이용해 주세요.');
      await navigator.share({ files: [file], title });
      onSaved?.('share');
      sheet.close();
    } catch (err) { if (err?.name !== 'AbortError') te(err); }
  }));
  return sheet;
}
