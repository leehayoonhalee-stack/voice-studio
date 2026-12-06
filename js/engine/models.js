// models.js — model file download / cache / removal / storage estimate (engine owner).
//
// Files live in Cache Storage under MODEL_CACHE, keyed by their absolute same-origin URL, so that
//   • the Supertonic worker reads them directly (caches.match) — works before the SW controls the page,
//   • sw.js serves them for any fetch of models/** or vendor/ort/*.wasm (cache-first).
// Download = per-file streaming fetch with progress, size (+ sha256 when given) verification,
// up to 5 attempts per file with HTTP Range resume (falls back to restart if the server ignores Range).
// Already-complete files are skipped, so an interrupted download resumes per file.

export const MODEL_CACHE = 'voice-studio-models-v1';

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function abortError() {
  return Object.assign(new Error('다운로드를 취소했어요.'), { name: 'AbortError' });
}

async function openCache() {
  if (typeof caches === 'undefined') throw new Error('이 브라우저는 오프라인 저장(Cache Storage)을 지원하지 않아요.');
  return caches.open(MODEL_CACHE);
}

/** Which of these URLs are already cached? → Set of urls */
export async function cachedUrls(urls) {
  const have = new Set();
  try {
    const c = await openCache();
    for (const u of urls) if (await c.match(u)) have.add(u);
  } catch { /* none */ }
  return have;
}

async function sha256(buf) {
  if (!crypto?.subtle) return null;
  const d = await crypto.subtle.digest('SHA-256', buf);
  return [...new Uint8Array(d)].map((b) => b.toString(16).padStart(2, '0')).join('');
}

/** Fetch one file with progress + Range-resume retries. Returns a Blob. */
async function fetchWithResume(url, { size, onBytes, signal, attempts = 5 }) {
  const chunks = [];
  let received = 0;
  let lastErr = null;
  for (let attempt = 0; attempt < attempts; attempt++) {
    if (signal?.aborted) throw abortError();
    try {
      const headers = received > 0 ? { Range: `bytes=${received}-` } : {};
      const res = await fetch(url, { headers, signal, cache: 'no-store' });
      if (received > 0 && res.status === 200) { // server ignored Range → restart
        onBytes(-received); chunks.length = 0; received = 0;
      } else if (!res.ok && res.status !== 206) {
        throw Object.assign(new Error(`HTTP ${res.status}`), { status: res.status });
      }
      if (!res.body) {
        const b = new Uint8Array(await res.arrayBuffer());
        chunks.push(b); received += b.length; onBytes(b.length);
      } else {
        const reader = res.body.getReader();
        for (;;) {
          const { done, value } = await reader.read();
          if (done) break;
          chunks.push(value); received += value.length; onBytes(value.length);
        }
      }
      if (size && received !== size) throw new Error(`크기가 맞지 않아요 (${received}/${size})`);
      return new Blob(chunks);
    } catch (e) {
      if (e?.name === 'AbortError' || signal?.aborted) throw abortError();
      if (e?.status === 404) throw new Error(`파일이 없어요: ${url.split('/').pop()}`);
      lastErr = e;
      if (size && received > size) { onBytes(-received); chunks.length = 0; received = 0; }
      await sleep(Math.min(8000, 800 * 2 ** attempt));
    }
  }
  throw new Error(`다운로드 실패: ${url.split('/').pop()} (${lastErr?.message || lastErr})`);
}

/**
 * Download files into MODEL_CACHE.
 * @param {{url:string,size?:number,sha256?:string,type?:string}[]} files
 * @param {(p:{loaded:number,total:number,file:string})=>void} onProgress
 */
export async function downloadFiles(files, onProgress = () => {}, { signal } = {}) {
  const cache = await openCache();
  const total = files.reduce((s, f) => s + (f.size || 0), 0);
  let loaded = 0;
  const have = await cachedUrls(files.map((f) => f.url));
  for (const f of files) if (have.has(f.url)) loaded += f.size || 0;
  onProgress({ loaded, total, file: '' });
  for (const f of files) {
    if (have.has(f.url)) continue;
    const name = f.url.split('/').pop();
    let blob = await fetchWithResume(f.url, {
      size: f.size, signal,
      onBytes: (n) => { loaded += n; onProgress({ loaded, total, file: name }); },
    });
    if (f.sha256) {
      const h = await sha256(await blob.arrayBuffer());
      if (h && h !== f.sha256) {
        loaded -= blob.size;
        blob = await fetchWithResume(f.url, { size: f.size, signal, onBytes: (n) => { loaded += n; onProgress({ loaded, total, file: name }); } });
        const h2 = await sha256(await blob.arrayBuffer());
        if (h2 && h2 !== f.sha256) throw new Error(`파일이 손상됐어요: ${name}`);
      }
    }
    const type = f.type || (name.endsWith('.json') ? 'application/json' : name.endsWith('.mjs') ? 'text/javascript'
      : name.endsWith('.wasm') ? 'application/wasm' : 'application/octet-stream');
    await cache.put(f.url, new Response(blob, { headers: { 'Content-Type': type, 'Content-Length': String(blob.size) } }));
  }
  onProgress({ loaded: total, total, file: '' });
  return { total };
}

export async function removeUrls(urls) {
  try {
    const c = await openCache();
    for (const u of urls) await c.delete(u);
  } catch { /* nothing cached */ }
}

/** Bytes currently cached for these urls (uses Content-Length; falls back to blob size). */
export async function cachedBytes(urls) {
  let n = 0;
  try {
    const c = await openCache();
    for (const u of urls) {
      const r = await c.match(u);
      if (!r) continue;
      const cl = Number(r.headers.get('Content-Length'));
      n += cl > 0 ? cl : (await r.blob()).size;
    }
  } catch { /* none */ }
  return n;
}

export async function estimate() {
  const out = { usage: 0, quota: 0, persisted: false };
  try {
    if (navigator.storage?.estimate) Object.assign(out, await navigator.storage.estimate());
    if (navigator.storage?.persisted) out.persisted = await navigator.storage.persisted();
  } catch { /* unsupported */ }
  return { usage: out.usage || 0, quota: out.quota || 0, persisted: !!out.persisted };
}

export async function persist() {
  try {
    if (navigator.storage?.persisted && await navigator.storage.persisted()) return true;
    if (navigator.storage?.persist) return await navigator.storage.persist();
  } catch { /* unsupported */ }
  return false;
}
