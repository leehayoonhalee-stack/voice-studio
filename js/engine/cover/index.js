// cover/index.js — "내 노래로 부르기": a reference song (file or mic) sung again by an app voice with new lyrics.
// Everything runs in the browser (offline once the voice model and the 17.8 MB separation model are cached):
//   ① decode (any format the browser decodes) → stereo 44.1 kHz
//   ② vocal / instrumental separation (separate.js: Open-Unmix UMX-HQ vocals, MIT, onnxruntime-web WASM)
//      — skipped for vocal-only files / self recordings ('vocal' mode)
//   ③ melody: YIN F0 → notes (onset, semitone, duration) → phrases (pitch.js)
//   ④ lyrics: the user's own lines, one syllable per note, spread over the phrases (lyrics.js)
//   ⑤ sing: each phrase spoken by the chosen voice (engine synthPcm) → syllable segmentation → TD-PSOLA onto the
//      extracted notes at their ORIGINAL times (sing/vocal.js), key moved by octaves to suit the voice (keeps the
//      harmony with the instrumental) + a manual ± semitone control (the instrumental is shifted with it)
//   ⑥ mix over the separated instrumental (sing/mix.js, −14 LUFS) → stereo WAV
//
// createCover({ synth, getVoice, engineStatus }) → api   (engine/index.js puts it on engine.cover)
//   api.status() / onStatus(cb) / download(onProgress,{signal}) / remove()        — the separation model
//   api.probe(fileOrBlob) → { durationSec|null, bytes }  (size / WAV header / media metadata; throws too-long before decoding)
//   api.decode(fileOrBlob) → { L, R, sr, durationSec, channels }   (probe first; views of the decoded buffer)
//   api.analyze(fileOrBlob, { mode:'separate'|'vocal', onProgress, signal }) → ref (memory only; Int16 stems,
//        decoded input and the ORT session released)          api.stemBlob(ref, 'vocal'|'acc') → WAV Blob
//   api.limits → { maxSec, warnSec, minSec, maxUnknownBytes, mobile }  (phones: 3–4 min, desktop: 6 min)
//   api.distribute(ref, lyricsText) → [{ text, startSec, endSec, noteCount }]   (one entry per phrase)
//   api.fit(text, notes) → lyrics.fitPhrase result                               (for the "가사 맞추기" counts)
//   api.render(ref, { vocal:{preset}|{voiceId}, lines:[text per phrase], keyShift, withAccomp }, { onProgress, signal, debug })
//        → { blob, url, mimeType, durationMs, lyricsTimings, notes, key, stats, keyInfo, sections }
//   api.deviceHint() → { slow, mobile, reason }

import separator from './separate.js';
import { analyzeMelody } from './pitch.js';
import { distributeLyrics, fitPhrase, lyricLines } from './lyrics.js';
import { analyzeLine, planPhrase, renderPhrase, addBreath } from '../sing/vocal.js';
import { mixSong } from '../sing/mix.js';
import { singingSpec, encodeWavStereo } from '../sing/index.js';
import { median, hzToMidi, clamp } from '../sing/dsp.js';
import { timeStretch, resampleBy } from '../audio-utils.js';

export { lyricLines, fitPhrase, distributeLyrics, analyzeMelody, separator };

const SR = 44100;
/** Desktop limits; phones get less (deviceLimits). maxUnknownBytes: cap for files whose length can't be probed. */
export const LIMITS = { maxSec: 360, warnSec: 240, minSec: 3, maxUnknownBytes: 30e6, mobile: false };
const abortErr = () => Object.assign(new Error('취소했어요.'), { name: 'AbortError', code: 'aborted' });
const coverErr = (msg, code) => Object.assign(new Error(msg), { code });
const tick = () => new Promise((r) => setTimeout(r, 0));
const mmss = (s) => `${Math.floor(s / 60)}:${String(Math.round(s % 60)).padStart(2, '0')}`;

export function deviceHint() {
  const nav = typeof navigator !== 'undefined' ? navigator : {};
  const mobile = /iPhone|iPad|iPod|Android|Mobile/i.test(nav.userAgent || '') || (/Macintosh/.test(nav.userAgent || '') && (nav.maxTouchPoints || 0) > 1);
  const cores = nav.hardwareConcurrency || 4;
  const mem = nav.deviceMemory || 8;
  const slow = mobile || cores <= 4 || mem <= 4;
  return { slow, mobile, cores, mem, reason: slow ? (mobile ? '휴대폰에서는 3분 노래에 몇 분 걸릴 수 있어요.' : '이 기기에서는 조금 오래 걸릴 수 있어요.') : '' };
}

/**
 * Memory budget by device. A 6-minute song needs ~0.5–0.6 GB at its peak (decoded stereo, stems, mix buffers), too much for
 * a phone tab: phones get 3 minutes (4 with ≥ 6 GB reported), low-memory computers 4 minutes.
 */
export function deviceLimits() {
  const h = deviceHint();
  const dm = typeof navigator !== 'undefined' ? navigator.deviceMemory || 0 : 0;
  let maxSec = 360;
  if (h.mobile) maxSec = dm >= 6 ? 240 : 180;
  else if (dm && dm <= 2) maxSec = 240;
  return { maxSec, warnSec: Math.min(240, Math.round(maxSec * 0.67)), minSec: 3, maxUnknownBytes: Math.round((30e6 * maxSec) / 360), mobile: h.mobile };
}

export function tooLongMessage(sec, lim = LIMITS) {
  const where = lim.mobile ? '휴대폰에서는 ' : '';
  const len = sec ? `(${mmss(sec)})` : '';
  return `노래가 너무 길어요${len}. ${where}${Math.round(lim.maxSec / 60)}분 이하로 잘라서 넣어 주세요.`;
}

/** WAV header → duration (no decoding). null if not a WAV. */
async function wavDuration(blob) {
  const ab = await blob.slice(0, 65536).arrayBuffer();
  if (ab.byteLength < 12) return null;
  const dv = new DataView(ab);
  const tag = (o) => String.fromCharCode(dv.getUint8(o), dv.getUint8(o + 1), dv.getUint8(o + 2), dv.getUint8(o + 3));
  if ((tag(0) !== 'RIFF' && tag(0) !== 'RF64') || tag(8) !== 'WAVE') return null;
  let o = 12, byteRate = 0;
  while (o + 8 <= ab.byteLength) {
    const id = tag(o), sz = dv.getUint32(o + 4, true);
    if (id === 'fmt ' && o + 20 <= ab.byteLength) byteRate = dv.getUint32(o + 16, true);
    if (id === 'data') {
      if (!byteRate) return null;
      const bytes = sz === 0xffffffff || sz === 0 || o + 8 + sz > blob.size ? blob.size - o - 8 : sz;
      return bytes / byteRate;
    }
    o += 8 + sz + (sz & 1);
  }
  return null;
}

/** <audio preload=metadata> → duration without decoding the samples. null if unknown (e.g. MediaRecorder webm). */
function mediaDuration(blob, timeoutMs = 6000) {
  if (typeof document === 'undefined' || typeof Audio === 'undefined') return Promise.resolve(null);
  return new Promise((resolve) => {
    const a = new Audio();
    const url = URL.createObjectURL(blob);
    let done = false;
    const fin = (v) => {
      if (done) return; done = true; clearTimeout(timer);
      a.onloadedmetadata = a.onerror = null; a.removeAttribute('src'); try { a.load(); } catch { /* ignore */ }
      URL.revokeObjectURL(url); resolve(v);
    };
    const timer = setTimeout(() => fin(null), timeoutMs);
    a.preload = 'metadata'; a.muted = true;
    a.onloadedmetadata = () => fin(Number.isFinite(a.duration) && a.duration > 0 ? a.duration : null);
    a.onerror = () => fin(null);
    a.src = url;
  });
}

/**
 * Cheap pre-check before any decoding (a 1-hour upload must never reach decodeAudioData): file size, WAV header or
 * media metadata. → { durationSec (null = unknown), bytes }. Throws too-long / too-short / empty.
 */
export async function probe(input, lim = LIMITS) {
  if (!(typeof Blob !== 'undefined' && input instanceof Blob)) return { durationSec: null, bytes: input?.byteLength || 0 };
  const bytes = input.size;
  if (!bytes) throw coverErr('빈 파일이에요. 다른 소리 파일을 골라 주세요.', 'empty');
  // uncompressed upper bound (32-bit float stereo 48 kHz) — anything bigger is too long whatever the format
  if (bytes > (lim.maxSec + 1) * 48000 * 2 * 4 + 1e6) throw coverErr(tooLongMessage(0, lim), 'too-long');
  let durationSec = await wavDuration(input).catch(() => null);
  if (durationSec == null) durationSec = await mediaDuration(input);
  if (durationSec != null) {
    if (durationSec > lim.maxSec + 1) throw coverErr(tooLongMessage(durationSec, lim), 'too-long');
    if (durationSec < lim.minSec - 0.2) throw coverErr('노래가 너무 짧아요. 3초 이상인 파일을 골라 주세요.', 'too-short');
  } else if (bytes > lim.maxUnknownBytes) {
    throw coverErr(`이 파일은 길이를 미리 알 수 없는데 크기가 커요(${Math.round(bytes / 1e6)}MB). ${Math.round(lim.maxSec / 60)}분 이하로 잘라 MP3·M4A·WAV로 넣어 주세요.`, 'too-long');
  }
  return { durationSec, bytes };
}

/** Int16 PCM storage for the kept stems (half the memory of Float32). */
function toPcm16(x) {
  const o = new Int16Array(x.length);
  for (let i = 0; i < x.length; i++) { const v = x[i] > 1 ? 1 : x[i] < -1 ? -1 : x[i]; o[i] = v < 0 ? v * 32768 : v * 32767; }
  return o;
}
function fromPcm16(x, out = new Float32Array(x.length)) {
  for (let i = 0; i < x.length; i++) out[i] = x[i] / 32768;
  return out;
}
/** Int16 L/R → stereo 16-bit WAV Blob (no float copies). */
function wav16(L, R, sr = SR) {
  const n = L.length, buf = new ArrayBuffer(44 + n * 4), v = new DataView(buf);
  const w = (o, s) => { for (let i = 0; i < s.length; i++) v.setUint8(o + i, s.charCodeAt(i)); };
  w(0, 'RIFF'); v.setUint32(4, 36 + n * 4, true); w(8, 'WAVE'); w(12, 'fmt '); v.setUint32(16, 16, true); v.setUint16(20, 1, true);
  v.setUint16(22, 2, true); v.setUint32(24, sr, true); v.setUint32(28, sr * 4, true); v.setUint16(32, 4, true); v.setUint16(34, 16, true);
  w(36, 'data'); v.setUint32(40, n * 4, true);
  const o = new Int16Array(buf, 44, n * 2);
  for (let i = 0; i < n; i++) { o[2 * i] = L[i]; o[2 * i + 1] = R[i]; }
  return new Blob([buf], { type: 'audio/wav' });
}

export const ANALYZE_STAGES = [
  { id: 'decode', label: '노래 파일을 여는 중…', range: [0, 0.04] },
  { id: 'separate', label: '목소리와 반주를 나누는 중…', range: [0.04, 0.86] },
  { id: 'melody', label: '멜로디를 읽는 중…', range: [0.86, 1] },
];
export const RENDER_STAGES = [
  { id: 'voice', label: '목소리로 부르는 중…', range: [0, 0.8] },
  { id: 'accomp', label: '반주를 맞추는 중…', range: [0.8, 0.86] },
  { id: 'mix', label: '믹스하는 중…', range: [0.86, 1] },
];
function progress(stages, onProgress) {
  return (id, frac = 0, extra = '') => {
    const s = stages.find((x) => x.id === id) || stages[0];
    const [a, b] = s.range;
    onProgress?.({ stage: id, ratio: a + (b - a) * clamp(frac, 0, 1), label: s.label + (extra ? ` ${extra}` : '') });
  };
}

/**
 * Any audio Blob/File/ArrayBuffer → stereo Float32 at 44.1 kHz (browser decoder resamples).
 * Pre-checked with probe() first; the decoded length is checked again before anything else is allocated, and the
 * channels are returned as views of the decoded buffer (no copies; R === L for mono). Callers must not modify them.
 */
export async function decode(input, { limits = LIMITS, signal } = {}) {
  await probe(input, limits);
  if (signal?.aborted) throw abortErr();
  const isBuf = input instanceof ArrayBuffer;
  let ab = isBuf ? input.slice(0) : await input.arrayBuffer();
  if (signal?.aborted) throw abortErr();
  const OAC = globalThis.OfflineAudioContext || globalThis.webkitOfflineAudioContext;
  if (!OAC) throw coverErr('이 브라우저는 오디오 파일을 열 수 없어요.', 'no-webaudio');
  const ctx = new OAC(2, 1, SR);
  let buf;
  try {
    buf = await new Promise((res, rej) => { const p = ctx.decodeAudioData(ab, res, rej); if (p?.then) p.then(res, rej); });
  } catch {
    throw coverErr('이 파일은 열 수 없어요. MP3·M4A·WAV 같은 소리 파일을 골라 주세요.', 'decode-failed');
  } finally { ab = null; }
  const durationSec = buf.length / buf.sampleRate;
  if (durationSec > limits.maxSec + 1) throw coverErr(tooLongMessage(durationSec, limits), 'too-long');
  if (signal?.aborted) throw abortErr();
  const L = buf.getChannelData(0);
  const R = buf.numberOfChannels > 1 ? buf.getChannelData(1) : L;
  return { L, R, sr: buf.sampleRate, durationSec, channels: buf.numberOfChannels };
}

/**
 * Key shift for the chosen voice. With the instrumental the melody may only move by octaves (anything else
 * would clash with the original harmony) — the manual ±semitone control moves the instrumental too.
 */
export function chooseShift(notes, { speakHz, gender = 'female', keyShift = 0, octavesOnly = true } = {}) {
  const ms = notes.map((n) => n.midi);
  if (!ms.length) return { shift: keyShift, octave: 0 };
  const sorted = [...ms].sort((a, b) => a - b);
  const med = sorted[sorted.length >> 1], lo = sorted[Math.floor(sorted.length * 0.05)], hi = sorted[Math.floor(sorted.length * 0.95)];
  const speak = hzToMidi(clamp(speakHz || (gender === 'male' ? 115 : gender === 'child' ? 260 : 205), 70, 420));
  const lift = gender === 'male' ? 4 : gender === 'child' ? 2 : 3;
  const target = speak + lift;
  const top = speak + (gender === 'child' ? 9 : 11), bot = speak - 7;
  const cost = (s) => Math.abs(med + s - target) + 1.5 * Math.max(0, hi + s - top) + 1.5 * Math.max(0, bot - (lo + s));
  let best = 0, bc = Infinity;
  const cands = octavesOnly ? [-36, -24, -12, 0, 12, 24] : Array.from({ length: 61 }, (_, i) => i - 30);
  for (const s of cands) { const c = cost(s); if (c < bc - 1e-9) { bc = c; best = s; } }
  return { shift: best + keyShift, octave: octavesOnly ? best / 12 : 0, auto: best, speakMidi: speak, melodyMedian: med };
}

/** Pitch-shift one Float32 channel by `semis` keeping its length (WSOLA stretch + resample). */
function shiftChannel(x, semis) {
  const r = 2 ** (semis / 12);
  const y = resampleBy(timeStretch(x, SR, 1 / r), r);
  const out = new Float32Array(x.length); out.set(y.subarray(0, Math.min(y.length, x.length)));
  return out;
}

/** Instrumental AudioBuffer from the Int16 stems (one channel converted at a time), optionally shifted. */
function accompBuffer(accL, accR, length, semis = 0) {
  const OAC = globalThis.OfflineAudioContext || globalThis.webkitOfflineAudioContext;
  const ctx = new OAC(2, Math.max(1, length), SR);
  const b = ctx.createBuffer(2, Math.max(1, length), SR);
  if (accL) {
    [accL, accR || accL].forEach((src, ch) => {
      const dst = b.getChannelData(ch);
      if (!semis) { fromPcm16(src.length > length ? src.subarray(0, length) : src, dst); return; }
      dst.set(shiftChannel(fromPcm16(src), semis).subarray(0, length));
    });
  }
  return b;
}

export function createCover({ synth, getVoice, engineStatus, limits: limitsOverride } = {}) {
  const limits = { ...deviceLimits(), ...(limitsOverride || {}) };
  let templatesP = null;
  const templates = () => (templatesP ||= fetch(new URL('../../../data/templates.json', import.meta.url))
    .then((r) => (r.ok ? r.json() : { templates: [] })).then((j) => j.templates || []).catch(() => []));

  /** vocal param → { voice, spec, gender, f0Hz, label, engine } (presets + the user's own voices only) */
  async function resolveVocal(vocal = {}) {
    if (vocal.voiceId) {
      const v = await getVoice?.(vocal.voiceId);
      if (!v) throw coverErr('저장된 목소리를 찾을 수 없어요.', 'voice-not-found');
      if (v.engine === 'device') throw coverErr('기기 내장 음성은 노래로 만들 수 없어요.', 'voice-not-eligible');
      if (v.consent && v.consent.given === false) throw coverErr('동의 확인이 없는 목소리는 쓸 수 없어요.', 'voice-not-eligible');
      if (/^eleven/.test(v.engine) && typeof navigator !== 'undefined' && !navigator.onLine) throw coverErr('이 목소리는 ElevenLabs 목소리라 인터넷이 필요해요.', 'offline');
      const gender = v.gender === 'male' ? 'male' : v.age === 'child' ? 'child' : 'female';
      return { voice: { engine: v.engine, id: v.id, ...(v.engine === 'supertonic' ? { style: v.style || v.data?.style, mix: v.mix || v.data?.mix } : {}) }, spec: v.spec, gender, f0Hz: v.qa?.f0Hz || null, label: v.name || '내 목소리', engine: v.engine, kind: 'my-voice' };
    }
    const list = await templates();
    const t = list.find((x) => x.id === vocal.preset) || list.find((x) => x.id === 'f-20s-jia');
    if (!t) return { voice: { engine: 'supertonic', style: 'F1' }, spec: {}, gender: 'female', f0Hz: 190, label: '기본 목소리', engine: 'supertonic', kind: 'preset' };
    const gender = t.age === 'child' ? 'child' : t.gender === 'male' ? 'male' : 'female';
    return { voice: t.voice, spec: t.spec, gender, f0Hz: t.qa?.f0Hz || null, label: t.name, presetId: t.id, engine: 'supertonic', kind: 'preset' };
  }

  /**
   * input: the File/Blob (decoded here, then dropped). The returned ref keeps only Int16 stems (vocal, accL, accR —
   * accL/accR null in 'vocal' mode) + the notes; the separation worker (ORT session + WASM heap) is shut down afterwards.
   */
  async function analyze(input, { mode = 'separate', onProgress, signal, name = '' } = {}) {
    const t0 = performance.now();
    const prog = progress(ANALYZE_STAGES, onProgress);
    const stats = {};
    prog('decode', 0);
    let d = await decode(input, { limits, signal });
    if (signal?.aborted) throw abortErr();
    if (d.durationSec < limits.minSec) throw coverErr('노래가 너무 짧아요. 3초 이상인 파일을 골라 주세요.', 'too-short');
    const n = d.L.length, durationSec = d.durationSec;
    stats.decodeMs = Math.round(performance.now() - t0);
    prog('decode', 1);
    let vocal = new Float32Array(n), accL = null, accR = null;
    if (mode === 'separate') {
      const st = await separator.status();
      if (st.state !== 'ready') throw coverErr('목소리·반주 나누기 모델을 먼저 받아 주세요.', 'no-sep-model');
      const ts = performance.now();
      prog('separate', 0);
      let v;
      try {
        v = await separator.separate(d.L, d.R, { signal, onProgress: (f) => prog('separate', f, `${Math.round(f * 100)}%`) });
      } finally { separator.release(); } // free the ORT session / WASM heap (re-created next time, ~0.2–0.5 s)
      stats.separateMs = Math.round(performance.now() - ts);
      if (signal?.aborted) throw abortErr();
      // in place: v.L / v.R become the instrumental (mix − vocal)
      const vL = v.L, vR = v.R, L = d.L, R = d.R;
      for (let i = 0; i < n; i++) { vocal[i] = 0.5 * (vL[i] + vR[i]); vL[i] = L[i] - vL[i]; vR[i] = R[i] - vR[i]; }
      d = null; v = null;
      accL = toPcm16(vL); accR = toPcm16(vR);
    } else {
      const L = d.L, R = d.R;
      for (let i = 0; i < n; i++) vocal[i] = 0.5 * (L[i] + R[i]);
      d = null;
    }
    if (signal?.aborted) throw abortErr();
    prog('melody', 0);
    await tick();
    const mel = analyzeMelody(vocal, SR);
    stats.melodyMs = mel.stats.ms;
    stats.totalMs = Math.round(performance.now() - t0);
    if (mel.notes.length < 3) throw coverErr('노래하는 목소리(멜로디)를 찾지 못했어요. 목소리가 또렷한 부분이 있는 파일인지 확인해 주세요.', 'no-melody');
    if (signal?.aborted) throw abortErr();
    const vocal16 = toPcm16(vocal);
    vocal = null;
    prog('melody', 1);
    return {
      id: `ref_${Date.now().toString(36)}`, name, mode, durationSec, length: n, pcm: 'int16',
      vocal: vocal16, accL, accR, notes: mel.notes, phrases: mel.phrases, tuning: mel.tuning,
      track: { hop: mel.track.hop, midi: mel.track.midi }, stats,
      range: { lo: Math.min(...mel.notes.map((x) => x.semitone)), hi: Math.max(...mel.notes.map((x) => x.semitone)) },
    };
  }

  /** WAV Blob of a kept stem ('vocal' | 'acc') for listening. */
  function stemBlob(ref, which) {
    if (!ref) return null;
    if (which === 'acc') return ref.accL ? wav16(ref.accL, ref.accR || ref.accL) : null;
    return wav16(ref.vocal, ref.vocal);
  }

  const phraseNotes = (ref, i) => ref.notes.slice(ref.phrases[i].from, ref.phrases[i].to);

  async function render(ref, params = {}, { onProgress, signal, debug = false } = {}) {
    if (typeof synth !== 'function') throw coverErr('목소리 엔진을 찾을 수 없어요.', 'no-synth');
    if (!ref?.notes?.length) throw coverErr('먼저 기준 노래를 분석해 주세요.', 'no-ref');
    const t0 = performance.now();
    const stats = {};
    const prog = progress(RENDER_STAGES, onProgress);
    const vocalInfo = await resolveVocal(params.vocal || {});
    const st = engineStatus?.()?.supertonic?.state;
    if (vocalInfo.engine === 'supertonic' && st && !['ready', 'unknown'].includes(st)) throw coverErr('기본 목소리 모델을 먼저 받아 주세요.', 'no-model');
    const withAccomp = params.withAccomp !== false && !!ref.accL;
    const lines = params.lines || distributeLyrics(ref.phrases, ref.notes, params.lyrics || '').map((l) => l.text);
    // fit every phrase
    const jobs = [];
    ref.phrases.forEach((p, i) => {
      const text = String(lines[i] || '').trim();
      if (!text) return;
      const f = fitPhrase(text, phraseNotes(ref, i));
      if (f.notes.length) jobs.push({ i, ...f });
    });
    if (!jobs.length) throw coverErr('부를 가사가 없어요. 한글 가사를 써 주세요.', 'empty-lyrics');
    // ⑤ pass 1: speak every phrase, keep only its PCM + speaking pitch (the key needs the median over ALL phrases —
    //    a TTS voice drifts by several semitones between phrases). Pass 2 below re-analyses one phrase at a time
    //    (deterministic, same result) so the full syllable analyses are never all alive together.
    const spec = singingSpec(params.spec || vocalInfo.spec);
    // a cancel returns at once even if the voice engine / offline mix can't stop mid-call (their late result is dropped)
    const untilAbort = signal ? new Promise((_, rej) => { if (signal.aborted) rej(abortErr()); else signal.addEventListener('abort', () => rej(abortErr()), { once: true }); }) : null;
    untilAbort?.catch(() => {});
    const orAbort = (p) => (untilAbort ? Promise.race([p, untilAbort]) : p);
    const tv = performance.now();
    const f0s = [];
    for (let k = 0; k < jobs.length; k++) {
      if (signal?.aborted) throw abortErr();
      prog('voice', (k / jobs.length) * 0.7, `(${k + 1}/${jobs.length}줄)`);
      const r = await orAbort(synth(jobs[k].text, vocalInfo.voice, spec, { signal }));
      if (signal?.aborted) throw abortErr();
      if (r.sampleRate !== SR) throw coverErr('목소리 샘플레이트가 맞지 않아요.', 'bad-rate');
      const an = analyzeLine(r.pcm, SR, jobs[k].syllables);
      if (an.speakF0 > 0) f0s.push(an.speakF0);
      jobs[k].pcm = r.pcm;
      if (k === jobs.length - 1) jobs[k].an = an; // the last one is used right away
      await tick();
    }
    stats.ttsMs = Math.round(performance.now() - tv);
    const measured = median(f0s);
    const keyShift = clamp(Math.round(params.keyShift || 0), -6, 6);
    const sung = jobs.flatMap((j) => j.notes);
    const keyInfo = chooseShift(sung, { speakHz: measured || vocalInfo.f0Hz, gender: vocalInfo.gender, keyShift, octavesOnly: withAccomp });
    const shift = keyInfo.shift;
    const tp = performance.now();
    const vocal = new Float32Array(ref.length + SR * 2);
    let prevEnd = 0;
    for (let k = 0; k < jobs.length; k++) {
      if (signal?.aborted) throw abortErr();
      const j = jobs[k];
      const an = j.an || analyzeLine(j.pcm, SR, j.syllables);
      j.an = null; j.pcm = null;
      const notes = j.notes.map((x) => ({ midi: x.midi + shift, startSec: x.startSec, durSec: x.durSec }));
      const pitchNotes = j.notes.flatMap((x) => x.sub).map((s2) => ({ midi: s2.midi + shift, startSec: s2.startSec, durSec: s2.durSec }));
      const plan = planPhrase(an, notes, { seed: 97 + j.i, pitchNotes });
      if (k > 0 && plan.start - prevEnd > 0.45) addBreath(vocal, SR, plan.start - 0.33, { seed: j.i + 3, level: 0.012 });
      renderPhrase(an, plan, vocal, SR, { seed: j.i + 1 });
      prevEnd = plan.end;
      j.sungNotes = notes;
      prog('voice', 0.7 + 0.3 * ((k + 1) / jobs.length));
      await tick();
    }
    stats.psolaMs = Math.round(performance.now() - tp);
    // ⑥ instrumental + mix
    if (signal?.aborted) throw abortErr();
    prog('accomp', 0);
    await tick();
    const ta = performance.now();
    // vocal-only: a 1-sample silent buffer (mixSong uses the longer of the two) instead of a full-length one
    const accBuf = withAccomp ? accompBuffer(ref.accL, ref.accR, ref.length, keyShift) : accompBuffer(null, null, 1);
    stats.accompMs = Math.round(performance.now() - ta);
    prog('accomp', 1);
    if (signal?.aborted) throw abortErr();
    prog('mix', 0);
    const tm = performance.now();
    // pseudo song for mixSong: bpm 60 → beats are seconds (ducking follows the sung phrases)
    const flat = [];
    const phrasesForMix = jobs.map((j) => { const a = flat.length; for (const x of j.sungNotes) flat.push({ startBeat: x.startSec, beats: x.durSec }); return { notes: [a, flat.length] }; });
    const vocalCopy = debug ? Float32Array.from(vocal) : null;
    const { L, R, lufs } = await orAbort(mixSong(vocal, accBuf, { style: withAccomp ? 'pop' : 'ballad', bpm: 60, phrases: phrasesForMix, notes: flat },
      { sr: SR, slap: false, accBelowDb: 3, duckDb: 2 }));
    if (signal?.aborted) throw abortErr(); // cancelled while the offline mix was rendering: no result
    const blob = encodeWavStereo(L, R, SR);
    if (signal?.aborted) throw abortErr();
    stats.mixMs = Math.round(performance.now() - tm);
    stats.totalMs = Math.round(performance.now() - t0);
    stats.lufs = Math.round(lufs * 10) / 10;
    stats.speakF0 = Math.round(measured || 0);
    prog('mix', 1);
    onProgress?.({ stage: 'done', ratio: 1, label: '완성!' });
    // karaoke timings (per syllable) + melody view (bpm 60 → beats = seconds)
    const tlines = jobs.map((j) => {
      const syl = j.syllables.map((s, q) => ({ text: s.ch, startMs: Math.round(j.sungNotes[q].startSec * 1000), endMs: Math.round((j.sungNotes[q].startSec + j.sungNotes[q].durSec) * 1000), space: s.wordEnd }));
      const words = []; let cur = null;
      for (const s of syl) { if (!cur) cur = { text: '', startMs: s.startMs, endMs: s.endMs }; cur.text += s.text; cur.endMs = s.endMs; if (s.space) { words.push(cur); cur = null; } }
      if (cur) words.push(cur);
      return { text: j.text, section: '', startMs: syl[0].startMs, endMs: syl[syl.length - 1].endMs, words, syllables: syl };
    });
    const res = {
      blob, url: URL.createObjectURL(blob), mimeType: 'audio/wav', durationMs: Math.round((L.length / SR) * 1000),
      lyricsTimings: { lines: tlines, approximate: false, perSyllable: true },
      notes: { bpm: 60, notes: jobs.flatMap((j) => j.sungNotes.map((n, q) => ({ s: j.syllables[q].ch, m: Math.round(n.midi), b: Math.round(n.startSec * 100) / 100, d: Math.round(n.durSec * 100) / 100 }))) },
      key: shift ? `원곡보다 ${shift > 0 ? '+' : ''}${shift}` : '원곡 음높이', keyInfo: { ...keyInfo, withAccomp },
      vocalLabel: vocalInfo.label, vocalMode: vocalInfo.kind, presetId: vocalInfo.presetId || null, engine: 'local', cover: true,
      sections: [{ label: '가사', lines: jobs.map((j) => j.text) }], stats, withAccomp,
    };
    if (debug) {
      res.stems = { vocal: vocalCopy, sr: SR };
      res.jobs = jobs.map((j) => ({ i: j.i, text: j.text, fit: j.fit, notes: j.sungNotes, pitchNotes: j.notes.flatMap((n) => n.sub).map((s) => ({ ...s, midi: s.midi + shift })) }));
    }
    return res;
  }

  return {
    status: () => separator.status(),
    onStatus: (cb) => separator.onStatus(cb),
    download: (onProgress, opts) => separator.download(onProgress, opts),
    remove: () => separator.remove(),
    info: () => separator.info(),
    decode: (input, o = {}) => decode(input, { limits, ...o }),
    probe: (input) => probe(input, limits),
    analyze,
    stemBlob,
    distribute: (ref, text) => distributeLyrics(ref.phrases, ref.notes, text),
    fit: (text, notes) => fitPhrase(text, notes),
    phraseNotes,
    lyricLines,
    render,
    resolveVocal,
    deviceHint,
    chooseShift,
    limits,
    tooLongMessage: (sec) => tooLongMessage(sec, limits),
    model: { id: separator.id, label: separator.label, license: 'MIT', source: 'https://doi.org/10.5281/zenodo.3370489' },
  };
}

export default createCover;
