// device.js — built-in speechSynthesis (play-only "light mode"). Engine owner.
// The Web Speech API cannot hand back audio samples, so this backend can only PLAY:
//   status()  → { state:'unavailable'|'ready', koreanVoices: n }
//   voices()  → [{ name, lang, local, default }]  (ko-* first)
//   speak(text, ref, { speed, pitch, volume, signal, onBoundary }) → Promise<void> (resolves when finished)
//   stop()
// synthesize() throws code 'DEVICE_PLAY_ONLY' (engine.synthesize handles device refs via speak()).

const synth = typeof speechSynthesis !== 'undefined' ? speechSynthesis : null;
let voiceList = [];
let voicesReady = null;

function loadVoices() {
  if (!synth) return Promise.resolve([]);
  if (voicesReady) return voicesReady;
  voicesReady = new Promise((resolve) => {
    const read = () => { voiceList = synth.getVoices() || []; return voiceList; };
    if (read().length) { resolve(voiceList); return; }
    const t = setTimeout(() => resolve(read()), 1500);
    synth.addEventListener?.('voiceschanged', () => { clearTimeout(t); resolve(read()); }, { once: true });
  });
  return voicesReady;
}

const isKo = (v) => /^ko([-_]|$)/i.test(v.lang || '');

function pickVoice(name) {
  if (name) {
    const exact = voiceList.find((v) => v.name === name) || voiceList.find((v) => v.name.startsWith(name));
    if (exact) return exact;
  }
  return voiceList.find((v) => isKo(v) && v.default) || voiceList.find(isKo) || null;
}

const backend = {
  id: 'device',
  playOnly: true,
  async status() {
    if (!synth) return { state: 'unavailable', koreanVoices: 0 };
    await loadVoices();
    const n = voiceList.filter(isKo).length;
    return { state: n > 0 ? 'ready' : 'unavailable', koreanVoices: n };
  },
  async voices() {
    await loadVoices();
    return voiceList.map((v) => ({ name: v.name, lang: v.lang, local: v.localService, default: v.default }))
      .sort((a, b) => (isKo(b) - isKo(a)) || a.name.localeCompare(b.name));
  },
  async download() { return backend.status(); },
  async remove() { /* nothing stored */ },
  async synthesize() {
    throw Object.assign(new Error('기기 내장 음성은 재생만 할 수 있어요 (파일 저장 불가).'), { code: 'DEVICE_PLAY_ONLY' });
  },
  /** Speak and resolve when done. speed/pitch/volume follow VoiceSpec (pitch in semitones). */
  async speak(text, ref = {}, { speed = 1, pitch = 0, volume = 1, signal, onBoundary } = {}) {
    if (!synth) throw Object.assign(new Error('이 브라우저는 기기 내장 음성을 지원하지 않아요.'), { code: 'DEVICE_UNAVAILABLE' });
    await loadVoices();
    const u = new SpeechSynthesisUtterance(text);
    const v = pickVoice(ref.name);
    if (v) { u.voice = v; u.lang = v.lang; } else u.lang = 'ko-KR';
    u.rate = Math.min(2, Math.max(0.5, speed));
    u.pitch = Math.min(2, Math.max(0, 2 ** (pitch / 12)));
    u.volume = Math.min(1, Math.max(0, volume));
    return new Promise((resolve, reject) => {
      const stop = () => { synth.cancel(); reject(Object.assign(new Error('취소됨'), { name: 'AbortError' })); };
      if (signal?.aborted) { stop(); return; }
      signal?.addEventListener('abort', stop, { once: true });
      u.onend = () => { signal?.removeEventListener('abort', stop); resolve(); };
      u.onerror = (e) => {
        signal?.removeEventListener('abort', stop);
        if (e.error === 'interrupted' || e.error === 'canceled') reject(Object.assign(new Error('취소됨'), { name: 'AbortError' }));
        else reject(new Error(`기기 음성 오류: ${e.error || 'unknown'}`));
      };
      if (onBoundary) u.onboundary = onBoundary;
      synth.speak(u);
    });
  },
  stop() { synth?.cancel(); },
};

export default backend;
