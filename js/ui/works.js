// 📁 내 작품: 대화방 / 읽기 기록 / 내 목소리
import { h, mount, segmented, avatar, emptyState, formatDate, toast, toastError, openSheet, confirmSheet, normalizeSpec, lsGet, lsSet } from './util.js';
import { voiceRefOf, ENGINE_LABEL, myVoiceKind } from './data.js';
import { screenHead } from './layout.js';
import { playButton } from './voice-common.js';
import { openExportSheet } from './voice-common.js';
import { renderReading } from './read.js';
import { visibleVoices } from './voices.js';

const SEG_KEY = 'vs_works_seg';

export function createWorks(ctx, el) {
  let seg = lsGet(SEG_KEY, 'chats');
  const list = h('div', { class: 'row-list works-list' });
  const segCtl = segmented({
    label: '내 작품 종류', value: seg,
    options: [{ id: 'chats', label: '💬 대화방' }, { id: 'stories', label: '🎧 읽기 기록' }, { id: 'voices', label: '🎙️ 내 목소리' }],
    onChange: (v) => { seg = v; lsSet(SEG_KEY, v); render(); },
  });
  mount(el,
    h('div', { class: 'sticky-top' }, screenHead(ctx, { title: '내 작품', large: true }).el, h('div', { class: 'filter-bar' }, segCtl.el)),
    h('div', { class: 'screen-body' }, list));

  const audioCache = new Map(); // key -> { sig, result }

  async function chatAudio(chat, onProgress) {
    const sig = JSON.stringify([chat.cast.map((c) => [c.id, c.voice, c.spec]), chat.lines.map((l) => [l.castId, l.text, l.pauseAfterMs])]);
    const hit = audioCache.get(`chat:${chat.id}`);
    if (hit && hit.sig === sig) return hit.result;
    const ids = new Set(chat.cast.map((c) => c.id));
    const lines = chat.lines.filter((l) => String(l.text || '').trim() && ids.has(l.castId));
    if (!lines.length) throw new Error('대사가 없는 대화방이에요.');
    const result = await ctx.call('renderConversation', {
      cast: chat.cast.map((c) => ({ id: c.id, name: c.name, voice: c.voice, spec: normalizeSpec(c.spec) })),
      lines: lines.map((l) => ({ id: l.id, castId: l.castId, text: l.text, pauseAfterMs: Number(l.pauseAfterMs) || 0 })),
    }, onProgress || (() => {}), {});
    if (!result.url && result.blob) result.url = URL.createObjectURL(result.blob);
    audioCache.set(`chat:${chat.id}`, { sig, result });
    return result;
  }

  async function storyAudio(story) {
    const sig = JSON.stringify([story.text, story.voice, story.spec]);
    const hit = audioCache.get(`story:${story.id}`);
    if (hit && hit.sig === sig) return hit.result;
    const result = await renderReading(ctx, story);
    audioCache.set(`story:${story.id}`, { sig, result });
    return result;
  }

  const blobOf = async (r) => r.blob || (await fetch(r.url)).blob();
  const saveBtn = (label, onclick) => h('button', { type: 'button', class: 'icon-btn', 'aria-label': label, title: label, onclick }, '⬇');

  async function renderChats() {
    let chats = [];
    try { chats = (await ctx.store.list('chats')) || []; } catch (err) { toastError(err); }
    chats = chats.filter((c) => c && Array.isArray(c.cast) && Array.isArray(c.lines)).sort((a, b) => (b.updatedAt || 0) - (a.updatedAt || 0));
    if (!chats.length) {
      mount(list, emptyState('💬', '저장된 대화방이 없어요', '대화방 탭에서 새 대화를 만들어 보세요.', h('a', { class: 'btn btn-outline', href: '#chat' }, '💬 대화방으로')));
      return;
    }
    mount(list, chats.map((c) => h('div', { class: 'row-item' },
      h('a', { class: 'row-link', href: `#chat/${encodeURIComponent(c.id)}` },
        h('div', { class: 'avatar-stack' }, c.cast.slice(0, 3).map((p) => avatar(p, 'avatar-sm'))),
        h('div', { class: 'row-main' }, h('div', { class: 'row-title' }, c.title || '대화방'), h('div', { class: 'row-sub' }, `대사 ${c.lines.length}개 · ${formatDate(c.updatedAt)}`))),
      playButton(ctx, { key: `works-chat:${c.id}:${c.updatedAt}`, title: `${c.title || '대화방'} 전체 듣기`, getReq: async () => { toast('대화를 만드는 중이에요…'); const r = await chatAudio(c); return { url: r.url, title: c.title, subtitle: '내 작품 · 대화방' }; } }),
      saveBtn(`${c.title || '대화방'} 저장·공유`, () => openExportSheet(ctx, { title: c.title, getWav: async () => blobOf(await chatAudio(c)) })))));
  }

  async function renderStories() {
    let stories = [];
    try { stories = (await ctx.store.list('stories')) || []; } catch (err) { toastError(err); }
    stories.sort((a, b) => (Number(new Date(b.createdAt)) || 0) - (Number(new Date(a.createdAt)) || 0));
    if (!stories.length) {
      mount(list, emptyState('🎧', '읽기 기록이 없어요', '텍스트 읽기에서 ▶ 를 누르면 여기에 남아요.', h('a', { class: 'btn btn-outline', href: '#read' }, '🎧 텍스트 읽기')));
      return;
    }
    mount(list, stories.map((s) => {
      const more = h('button', { type: 'button', class: 'icon-btn', 'aria-label': `${s.title || '읽기'} 더 보기` }, '⋯');
      more.addEventListener('click', () => {
        const sheet = openSheet({
          title: s.title || '읽기', size: 'sheet-sm',
          body: h('div', { class: 'menu-list' },
            h('button', { type: 'button', class: 'menu-item', onclick: () => { sheet.close(); ctx.openStory?.(s); location.hash = '#read'; } }, h('span', { class: 'menu-emoji' }, '✏️'), h('strong', null, '텍스트 읽기에서 열기')),
            h('button', { type: 'button', class: 'menu-item', onclick: () => { sheet.close(); openExportSheet(ctx, { title: s.title || '읽기', getWav: async () => blobOf(await storyAudio(s)) }); } }, h('span', { class: 'menu-emoji' }, '⬇️'), h('strong', null, '저장·공유')),
            h('button', {
              type: 'button', class: 'menu-item is-danger',
              onclick: async () => {
                sheet.close();
                if (!(await confirmSheet({ title: '읽기 기록을 지울까요?', message: '되돌릴 수 없어요.', okLabel: '지우기', danger: true }))) return;
                try { await ctx.store.remove('stories', s.id); toast('지웠어요.'); render(); ctx.emit('stories-changed'); } catch (err) { toastError(err); }
              },
            }, h('span', { class: 'menu-emoji' }, '🗑️'), h('strong', null, '삭제'))),
        });
      });
      return h('div', { class: 'row-item' },
        h('a', { class: 'row-link', href: '#read', onclick: () => ctx.openStory?.(s) },
          avatar({ emoji: s.voiceEmoji || '🎧', color: s.voiceColor || '#FFE8CC' }, 'avatar-sm'),
          h('div', { class: 'row-main' }, h('div', { class: 'row-title' }, s.title || '읽기'), h('div', { class: 'row-sub' }, `${s.voiceName || ''} · ${formatDate(s.createdAt)}`))),
        playButton(ctx, { key: `works-story:${s.id}`, title: `${s.title || '읽기'} 듣기`, getReq: async () => { const r = await storyAudio(s); return { url: r.url, title: s.title, subtitle: s.voiceName || '읽기 기록' }; } }),
        more);
    }));
  }

  async function renderVoices() {
    const voices = await visibleVoices(ctx);
    if (!voices.length) {
      mount(list, emptyState('🎙️', '아직 내 목소리가 없어요', '녹음·파일·AI·조합으로 나만의 목소리를 만들 수 있어요.', h('a', { class: 'btn btn-outline', href: '#add-voice' }, '🎙️ 내 목소리 등록')));
      return;
    }
    const counts = {};
    for (const v of voices) counts[v.engine] = (counts[v.engine] || 0) + 1;
    mount(list,
      h('p', { class: 'muted' }, `모두 ${voices.length}개 · ${Object.entries(counts).map(([k, n]) => `${ENGINE_LABEL[k] || k} ${n}`).join(' · ')}`),
      voices.map((v) => h('div', { class: 'row-item' },
        h('a', { class: 'row-link', href: `#voice/${encodeURIComponent(`my:${v.id}`)}` },
          avatar(v, 'avatar-sm'),
          h('div', { class: 'row-main' }, h('div', { class: 'row-title' }, v.name || '내 목소리'), h('div', { class: 'row-sub' }, `${myVoiceKind(v)} · ${formatDate(v.createdAt)}`))),
        playButton(ctx, { key: `mine:${v.id}`, title: `${v.name || '내 목소리'} 들어 보기`, getReq: () => ({ text: '안녕하세요. 제 목소리예요.', voice: voiceRefOf(v), spec: v.spec, title: v.name, subtitle: '내 목소리' }) }))));
  }

  function render() {
    if (seg === 'chats') return renderChats();
    if (seg === 'stories') return renderStories();
    return renderVoices();
  }

  ctx.on('voices-changed', () => { if (seg === 'voices' && ctx.route === 'works') render(); });

  return { show: render, init: () => {} };
}
