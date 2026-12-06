// sw.js — 목소리 스튜디오 service worker (engine owner).
// Register from the site root page:  navigator.serviceWorker.register('./sw.js', { scope: './' })
// All URLs are relative to the SW scope, so it works under any sub-path (e.g. /voice-studio/).
//
// Caches
//   voice-studio-app-<VERSION>   app shell + data + small vendor files (precached best-effort, refreshed on use)
//   voice-studio-runtime-v1      large vendor runtimes fetched on demand (ORT wasm, clone/AI bundles)
//   voice-studio-models-v1       model files written by js/engine/models.js (NOT touched on SW update)
//   voice-studio-clone-v1*       clone engineer's model cache (never touched here)
//   voice-studio-llm-v1*         기기 안 AI (WebLLM) weights written by js/engine/llm/local.js (never touched here)
// Strategies
//   navigations, *.html/js/mjs/css/json/webmanifest (same origin) → network-first (4 s timeout, HTTP-cache
//     revalidated with cache:'no-cache' so data/templates.json etc. are never stale online) → cache → index.html
//   models/**.onnx, vendor/**, icons/**, images                     → cache-first (model cache, app, runtime) → network
//   models/**.json (manifest etc.)                                   → network-first → model cache
//   cross-origin (ElevenLabs, Anthropic, Hugging Face), non-GET, Range requests → not intercepted
// Missing files never break install (each precache entry is optional).

const VERSION = 'v10'; // v3: + 노래 만들기 (music); v4: + in-app singing engine (js/engine/sing/*); v5: + offline-first AI layer (llm/*), 닮은 목소리 (lookalike); v6: QA 수정(간단 초안 주제, 상세 버튼 위치, 지금 맡을 곳); v8: + 내 노래로 부르기 (js/engine/cover/*, js/ui/music-cover.js); v9: 문장 사이 실내 공기 소리(엔진 e8)
const APP_CACHE = `voice-studio-app-${VERSION}`;
const RUNTIME_CACHE = 'voice-studio-runtime-v1';
const MODEL_CACHE = 'voice-studio-models-v1';
const KEEP = new Set([APP_CACHE, RUNTIME_CACHE, MODEL_CACHE, 'voice-studio-clone-v1']);
// 다른 모듈이 직접 관리하는 큰 모델 캐시: 이름이 이것으로 시작하면 절대 지우지 않는다
const KEEP_PREFIXES = ['voice-studio-llm-v1', 'voice-studio-clone-v1'];
const isKept = (k) => KEEP.has(k) || KEEP_PREFIXES.some((p) => k.startsWith(p));

const PRECACHE = [
  './', 'index.html', 'manifest.webmanifest', 'css/app.css', 'js/app.js', 'js/gate.js',
  'js/ui/add-voice.js', 'js/ui/chat.js', 'js/ui/ctx.js', 'js/ui/data.js', 'js/ui/home.js', 'js/ui/layout.js',
  'js/ui/player.js', 'js/ui/read.js', 'js/ui/settings.js', 'js/ui/spec-editor.js', 'js/ui/template-browser.js', 'js/ui/util.js',
  'js/ui/voice-common.js', 'js/ui/voice-detail.js', 'js/ui/voice-picker.js', 'js/ui/voices.js', 'js/ui/works.js',
  'js/engine/index.js', 'js/engine/effects.js', 'js/engine/audio-utils.js', 'js/engine/store.js', 'js/engine/models.js',
  'js/engine/mp3-worker.js', 'js/engine/text-ko.js', 'js/engine/backends/supertonic.js', 'js/engine/backends/supertonic.worker.js',
  'js/engine/backends/device.js', 'js/engine/backends/clone-local.js', 'js/engine/backends/clone-local.worker.js',
  'js/engine/backends/eleven.js', 'js/engine/recorder.js', 'js/engine/ai.js',
  'js/engine/llm/tasks.js', 'js/engine/llm/providers.js', 'js/engine/llm/rules.js', 'js/engine/llm/local.js', 'js/engine/llm/local.worker.js',
  'js/engine/lookalike.js',
  'js/engine/music.js', 'js/ui/music.js', 'css/music.css',
  'js/engine/sing/index.js', 'js/engine/sing/compose.js', 'js/engine/sing/vocal.js', 'js/engine/sing/arrange.js', 'js/engine/sing/mix.js', 'js/engine/sing/dsp.js',
  'js/ui/music-cover.js', 'js/engine/cover/index.js', 'js/engine/cover/separate.js', 'js/engine/cover/separate.worker.js', 'js/engine/cover/pitch.js', 'js/engine/cover/lyrics.js',
  'data/templates.json', 'data/demo-chats.json', 'data/base-voices.json',
  'icons/icon-192.png', 'icons/icon-512.png', 'icons/apple-touch-icon.png', 'icons/icon-maskable-512.png',
  ...['child', 'teen', '20s', '30s', '40s', '50s', '60s'].flatMap((a) => [`icons/portraits/female-${a}.jpg`, `icons/portraits/male-${a}.jpg`]),
  'icons/portraits/fairy.jpg', 'icons/portraits/robot.jpg',
  'vendor/lamejs/lamejs.js', 'vendor/ort/ort.webgpu.min.mjs', 'vendor/ort/ort.wasm.min.mjs',
  'vendor/ort/ort-wasm-simd-threaded.mjs', 'vendor/ort/ort-wasm-simd-threaded.asyncify.mjs',
  'vendor/anthropic/sdk.js', 'vendor/openai/sdk.js',
];

const scopeURL = new URL(self.registration ? self.registration.scope : './', self.location.href);
const abs = (p) => new URL(p, scopeURL).href;

self.addEventListener('install', (event) => {
  event.waitUntil((async () => {
    const cache = await caches.open(APP_CACHE);
    await Promise.allSettled(PRECACHE.map(async (p) => {
      const res = await fetch(abs(p), { cache: 'no-cache' });
      if (res.ok && res.status === 200) await cache.put(abs(p), res);
    }));
    await self.skipWaiting();
  })());
});

self.addEventListener('activate', (event) => {
  event.waitUntil((async () => {
    for (const k of await caches.keys()) if (k.startsWith('voice-studio-') && !isKept(k)) await caches.delete(k);
    await self.clients.claim();
  })());
});

self.addEventListener('message', (event) => {
  if (event.data === 'SKIP_WAITING' || event.data?.type === 'SKIP_WAITING') self.skipWaiting();
  if (event.data?.type === 'VERSION') event.source?.postMessage({ type: 'VERSION', version: VERSION });
});

async function matchAny(req, names, { ignoreSearch = false } = {}) {
  for (const n of names) {
    try {
      const c = await caches.open(n);
      const r = await c.match(req, { ignoreVary: true, ignoreSearch });
      if (r) return r;
    } catch { /* ignore */ }
  }
  return null;
}

function timeout(ms) { return new Promise((_, rej) => setTimeout(() => rej(new Error('timeout')), ms)); }

async function networkFirst(req, cacheName, { fallbackIndex = false, timeoutMs = 4000 } = {}) {
  try {
    const fresh = req.mode === 'navigate' ? fetch(req.url, { cache: 'no-cache', credentials: 'same-origin' }) : fetch(req, { cache: 'no-cache' });
    const res = await Promise.race([fresh, timeout(timeoutMs)]);
    if (res && res.ok && res.status === 200 && res.type === 'basic') {
      const copy = res.clone();
      caches.open(cacheName).then((c) => c.put(req, copy)).catch(() => {});
    }
    if (res && (res.ok || !fallbackIndex)) return res;
    throw new Error(`HTTP ${res && res.status}`);
  } catch (e) {
    const names = [cacheName, APP_CACHE, RUNTIME_CACHE, MODEL_CACHE];
    const hit = (await matchAny(req, names)) || (req.mode === 'navigate' ? await matchAny(req, names, { ignoreSearch: true }) : null);
    if (hit) return hit;
    if (fallbackIndex) {
      const idx = (await matchAny(abs('index.html'), [APP_CACHE])) || (await matchAny(abs('./'), [APP_CACHE]));
      if (idx) return idx;
    }
    return new Response('오프라인이라 이 파일을 불러올 수 없어요.', { status: 503, headers: { 'Content-Type': 'text/plain; charset=utf-8' } });
  }
}

async function cacheFirst(req, putIn) {
  const hit = await matchAny(req, [MODEL_CACHE, APP_CACHE, RUNTIME_CACHE]);
  if (hit) return hit;
  const res = await fetch(req);
  if (putIn && res.ok && res.status === 200 && res.type === 'basic') {
    const copy = res.clone();
    caches.open(putIn).then((c) => c.put(req, copy)).catch(() => {});
  }
  return res;
}

self.addEventListener('fetch', (event) => {
  const req = event.request;
  if (req.method !== 'GET') return;
  const url = new URL(req.url);
  if (url.origin !== self.location.origin) return;
  if (!url.href.startsWith(scopeURL.href)) return;
  if (req.headers.has('range')) return;
  const path = url.href.slice(scopeURL.href.length); // relative to scope
  if (req.mode === 'navigate') {
    event.respondWith(networkFirst(req, APP_CACHE, { fallbackIndex: true }));
    return;
  }
  if (path.startsWith('models/')) {
    if (/\.json$/i.test(url.pathname)) event.respondWith(networkFirst(req, MODEL_CACHE, { timeoutMs: 6000 }));
    else event.respondWith(cacheFirst(req, null)); // model weights are cached only by the download manager
    return;
  }
  if (path.startsWith('vendor/ort/') && /\.wasm$/i.test(url.pathname)) {
    event.respondWith(cacheFirst(req, null)); // stored in the model cache by models.download('supertonic')
    return;
  }
  if (path.startsWith('vendor/') && /\.(wasm|js|mjs)$/i.test(url.pathname)) {
    event.respondWith(cacheFirst(req, RUNTIME_CACHE));
    return;
  }
  if (/\.(html?|m?js|css|json|webmanifest)$/i.test(url.pathname) || path === '') {
    event.respondWith(networkFirst(req, APP_CACHE));
    return;
  }
  event.respondWith(cacheFirst(req, RUNTIME_CACHE));
});
