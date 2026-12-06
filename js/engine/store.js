// store.js — IndexedDB persistence for 목소리 스튜디오 (engine owner).
//
// DB 'voice-studio' v2, object stores:
//   voices    keyPath 'id'   CustomVoice (refAudio Blob 포함)
//   stories   keyPath 'id'   읽기 결과/이야기
//   chats     keyPath 'id'   대화방
//   songs     keyPath 'id'   노래 만들기 결과 (v2 에서 추가: audio Blob, lyrics, lyricsTimings …)
//   settings  key 'main'     설정 객체 하나 (API 키 포함 — 기기 밖으로 보내지 않음)
//   synth     keyPath 'key'  합성 결과 캐시 { key, blob, bytes, durationMs, sampleRate, createdAt, lastUsed }
//                            index 'lastUsed' → 용량 상한(기본 150MB) 넘으면 오래 안 쓴 것부터 지움
//
// IndexedDB 가 없거나 막힌 환경(일부 사생활 보호 모드)에서는 메모리 저장으로 자동 대체한다
// (새로고침하면 사라짐, store.persistent === false).

const DB_NAME = 'voice-studio';
const DB_VERSION = 2; // v2: + 'songs'
const KINDS = ['voices', 'stories', 'chats', 'songs'];
export const DEFAULT_CACHE_CAP = 150 * 1024 * 1024;

let dbPromise = null;
let memory = null; // fallback: Map per store

function reqP(req) {
  return new Promise((resolve, reject) => {
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
}

function txDone(tx) {
  return new Promise((resolve, reject) => {
    tx.oncomplete = () => resolve();
    tx.onabort = tx.onerror = () => reject(tx.error || new Error('IndexedDB transaction failed'));
  });
}

function openDb() {
  if (dbPromise) return dbPromise;
  dbPromise = new Promise((resolve, reject) => {
    if (typeof indexedDB === 'undefined') { reject(new Error('no indexedDB')); return; }
    let req;
    try { req = indexedDB.open(DB_NAME, DB_VERSION); } catch (e) { reject(e); return; }
    req.onupgradeneeded = () => {
      const db = req.result;
      for (const k of KINDS) if (!db.objectStoreNames.contains(k)) db.createObjectStore(k, { keyPath: 'id' });
      if (!db.objectStoreNames.contains('settings')) db.createObjectStore('settings');
      if (!db.objectStoreNames.contains('synth')) {
        const s = db.createObjectStore('synth', { keyPath: 'key' });
        s.createIndex('lastUsed', 'lastUsed');
      }
    };
    req.onsuccess = () => {
      const db = req.result;
      db.onversionchange = () => { db.close(); dbPromise = null; };
      resolve(db);
    };
    req.onerror = () => reject(req.error);
    req.onblocked = () => reject(new Error('IndexedDB blocked'));
  }).catch((e) => {
    console.warn('[store] IndexedDB unavailable, using memory store:', e?.message || e);
    memory = memory || { voices: new Map(), stories: new Map(), chats: new Map(), songs: new Map(), settings: new Map(), synth: new Map() };
    return null;
  });
  return dbPromise;
}

async function withStore(name, mode, fn) {
  const db = await openDb();
  if (!db) return fn(null, memory[name]);
  const tx = db.transaction(name, mode);
  const st = tx.objectStore(name);
  const result = await fn(st, null);
  await txDone(tx);
  return result;
}

function checkKind(kind) {
  if (!KINDS.includes(kind)) throw new Error(`알 수 없는 저장 종류: ${kind}`);
}

export function newId(prefix = 'id') {
  const rnd = (crypto.randomUUID ? crypto.randomUUID().replace(/-/g, '') : Math.random().toString(16).slice(2)).slice(0, 12);
  return `${prefix}_${rnd}`;
}

export const store = {
  get persistent() { return !memory; },
  async open() { await openDb(); return !memory; },

  /** list('chats'|'stories'|'voices'|'songs') → 배열 (updatedAt/createdAt 최신순) */
  async list(kind) {
    checkKind(kind);
    const rows = await withStore(kind, 'readonly', (st, mem) => (st ? reqP(st.getAll()) : [...mem.values()]));
    return rows.sort((a, b) => (b.updatedAt || b.createdAt || 0) - (a.updatedAt || a.createdAt || 0));
  },
  async get(kind, id) {
    checkKind(kind);
    return withStore(kind, 'readonly', (st, mem) => (st ? reqP(st.get(id)) : mem.get(id))).then((v) => v ?? null);
  },
  /** put(kind, obj) — id 가 없으면 만들어 준다. updatedAt 갱신. 저장된 객체를 돌려준다. */
  async put(kind, obj) {
    checkKind(kind);
    if (!obj || typeof obj !== 'object') throw new Error('저장할 객체가 필요해요.');
    const prefix = { voices: 'v', stories: 'story', chats: 'chat', songs: 'song' }[kind];
    const row = { ...obj, id: obj.id || newId(prefix), updatedAt: Date.now() };
    if (!row.createdAt) row.createdAt = row.updatedAt;
    await withStore(kind, 'readwrite', (st, mem) => (st ? reqP(st.put(row)) : mem.set(row.id, row)));
    return row;
  },
  async remove(kind, id) {
    checkKind(kind);
    await withStore(kind, 'readwrite', (st, mem) => (st ? reqP(st.delete(id)) : mem.delete(id)));
    return true;
  },
};

export const settingsStore = {
  async get() {
    const v = await withStore('settings', 'readonly', (st, mem) => (st ? reqP(st.get('main')) : mem.get('main')));
    return { ...(v || {}) };
  },
  /** 부분 갱신. null/undefined 값은 키를 지운다. 갱신된 전체 설정을 돌려준다. */
  async set(patch = {}) {
    const cur = await settingsStore.get();
    const next = { ...cur };
    for (const [k, v] of Object.entries(patch)) {
      if (v === null || v === undefined) delete next[k];
      else next[k] = v;
    }
    await withStore('settings', 'readwrite', (st, mem) => (st ? reqP(st.put(next, 'main')) : mem.set('main', next)));
    return next;
  },
};

/** 합성 결과 캐시 (WAV Blob). 메모리 LRU(최근 40개) + IndexedDB(용량 상한). */
const memCache = new Map();
const MEM_MAX = 40;

export const synthCache = {
  cap: DEFAULT_CACHE_CAP,
  async get(key) {
    if (memCache.has(key)) {
      const v = memCache.get(key);
      memCache.delete(key); memCache.set(key, v);
      return v;
    }
    let row = null;
    try {
      row = await withStore('synth', 'readwrite', async (st, mem) => {
        const r = st ? await reqP(st.get(key)) : mem.get(key);
        if (r) { r.lastUsed = Date.now(); if (st) st.put(r); }
        return r || null;
      });
    } catch (e) { console.warn('[store] cache get failed', e); }
    if (row) memPut(key, row);
    return row;
  },
  async put(key, { blob, durationMs, sampleRate }) {
    const row = { key, blob, bytes: blob.size, durationMs, sampleRate, createdAt: Date.now(), lastUsed: Date.now() };
    memPut(key, row);
    try {
      await withStore('synth', 'readwrite', (st, mem) => (st ? reqP(st.put(row)) : mem.set(key, row)));
      synthCache._maybePrune();
    } catch (e) { console.warn('[store] cache put failed (quota?)', e?.name || e); await synthCache.prune(synthCache.cap / 2).catch(() => {}); }
    return row;
  },
  _pruneTimer: null,
  _maybePrune() {
    clearTimeout(synthCache._pruneTimer);
    synthCache._pruneTimer = setTimeout(() => synthCache.prune().catch(() => {}), 2000);
  },
  /** 총 용량이 cap 을 넘으면 lastUsed 오래된 것부터 지운다. → { bytes, count, removed } */
  async prune(cap = synthCache.cap) {
    return withStore('synth', 'readwrite', async (st, mem) => {
      const rows = st ? await reqP(st.getAll()) : [...mem.values()];
      rows.sort((a, b) => a.lastUsed - b.lastUsed);
      let total = rows.reduce((s, r) => s + (r.bytes || 0), 0);
      let removed = 0;
      for (const r of rows) {
        if (total <= cap) break;
        if (st) st.delete(r.key); else mem.delete(r.key);
        memCache.delete(r.key);
        total -= r.bytes || 0; removed++;
      }
      return { bytes: total, count: rows.length - removed, removed };
    });
  },
  async stats() {
    return withStore('synth', 'readonly', async (st, mem) => {
      const rows = st ? await reqP(st.getAll()) : [...mem.values()];
      return { bytes: rows.reduce((s, r) => s + (r.bytes || 0), 0), count: rows.length };
    });
  },
  async clear() {
    memCache.clear();
    await withStore('synth', 'readwrite', (st, mem) => (st ? reqP(st.clear()) : mem.clear()));
  },
};

function memPut(key, row) {
  memCache.set(key, row);
  while (memCache.size > MEM_MAX) memCache.delete(memCache.keys().next().value);
}
