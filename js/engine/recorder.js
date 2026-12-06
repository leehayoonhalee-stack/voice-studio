// recorder.js — reference-voice capture for voice cloning (owned by the clone engineer).
//
// default export: { fromFile(file, opts?), start(opts?) }
//   fromFile(file: File|Blob)  → Promise<Ref>
//   start()                    → Recording (returned synchronously; call inside the user's tap handler so
//                                 iOS lets the AudioContext start)
//       rec.ready              Promise<void>      resolves when the mic is live (rejects on permission error)
//       rec.level(cb)          cb({ level 0..1, db, peak, clipping, elapsedMs }) ~20×/s; returns unsubscribe
//       rec.elapsedMs()        number
//       rec.stop()             Promise<Ref>       (also resolves by itself at MAX_SECONDS → same promise)
//       rec.done               Promise<Ref>       the same promise as stop() returns
//       rec.cancel()           stops and discards
//       rec.mimeType           container actually recorded ('audio/mp4' on iOS Safari, 'audio/webm;codecs=opus' on Chrome)
//
// Ref = { blob: Blob(audio/wav, 24 kHz mono 16-bit), durationMs, sampleRate: 24000,
//         warnings: string[] (Korean, ready to show), warningCodes: string[], pcm: Float32Array (24 kHz),
//         stats: { originalDurationMs, peakDb, rmsDb, clippedRatio, gainDb, trimmedMs } }
//
// Named exports (helpers others may reuse): processAudioBuffer, decodeToAudioBuffer, encodeWav, resampleMono,
//   recorderSupport, MAX_SECONDS, MIN_RECOMMENDED_SECONDS, TARGET_RATE.
// Persists nothing.

export const TARGET_RATE = 24000;          // Chatterbox (S3Gen) native rate; ElevenLabs accepts it as WAV
export const MAX_SECONDS = 60;
export const MIN_RECOMMENDED_SECONDS = 8;
const TARGET_RMS_DB = -20;                 // loudness target on voiced frames (≈ -20 LUFS for speech)
const PEAK_CEILING_DB = -1;
const TOO_QUIET_DB = -42;                  // voiced RMS below this before normalisation → warn

const W = {
  short: (s) => `녹음이 ${s.toFixed(1)}초로 짧아요. 8초 이상(10~30초 권장) 녹음하면 더 닮은 목소리가 나와요.`,
  long: () => `${MAX_SECONDS}초를 넘는 부분은 잘라서 앞의 ${MAX_SECONDS}초만 사용해요.`,
  clipping: () => '소리가 너무 커서 찢어진 부분이 있어요. 마이크에서 조금 떨어져 다시 녹음하면 좋아요.',
  quiet: () => '소리가 너무 작아요. 조용한 곳에서 마이크에 조금 더 가까이 대고 녹음해 주세요.',
  silent: () => '목소리가 거의 들리지 않아요. 마이크 권한과 입력 장치를 확인해 주세요.',
  noisy: () => '배경 소음이 커서 목소리를 구분하기 어려워요. 조용한 곳에서 다시 녹음하면 훨씬 좋아요.',
  speakers: () => '여러 사람의 목소리가 섞여 있는지는 자동으로 알 수 없어요. 한 사람만 말한 녹음을 써 주세요.',
};

export function recorderSupport() {
  const g = typeof globalThis !== 'undefined' ? globalThis : self;
  return {
    getUserMedia: !!(g.navigator?.mediaDevices?.getUserMedia),
    mediaRecorder: typeof g.MediaRecorder !== 'undefined',
    audioContext: !!(g.AudioContext || g.webkitAudioContext),
    mimeType: pickMimeType(),
  };
}

function pickMimeType() {
  if (typeof MediaRecorder === 'undefined' || !MediaRecorder.isTypeSupported) return '';
  const cands = ['audio/webm;codecs=opus', 'audio/mp4;codecs=mp4a.40.2', 'audio/mp4', 'audio/ogg;codecs=opus', 'audio/webm', 'audio/aac'];
  return cands.find((t) => { try { return MediaRecorder.isTypeSupported(t); } catch { return false; } }) || '';
}

function newAudioContext(opts) {
  const AC = globalThis.AudioContext || globalThis.webkitAudioContext;
  if (!AC) throw new Error('이 브라우저는 Web Audio를 지원하지 않아요.');
  try { return new AC(opts); } catch { return new AC(); }
}

// ---------------------------------------------------------------- decoding
export async function decodeToAudioBuffer(arrayBuffer) {
  const ctx = newAudioContext();
  try {
    const buf = arrayBuffer.slice(0); // decodeAudioData detaches its input
    return await new Promise((resolve, reject) => {
      let settled = false;
      const ok = (b) => { if (!settled) { settled = true; resolve(b); } };
      const ko = (e) => { if (!settled) { settled = true; reject(e || new Error('decode failed')); } };
      const p = ctx.decodeAudioData(buf, ok, ko); // callback form for old Safari, promise form elsewhere
      if (p && typeof p.then === 'function') p.then(ok, ko);
    });
  } catch (e) {
    const err = new Error('이 파일의 소리를 읽을 수 없어요. WAV, MP3, M4A, WEBM, OGG 파일을 사용해 주세요.');
    err.cause = e;
    err.code = 'decode-failed';
    throw err;
  } finally {
    try { await ctx.close?.(); } catch { /* ignore */ }
  }
}

function mixToMono(audioBuffer) {
  const n = audioBuffer.length;
  const ch = audioBuffer.numberOfChannels;
  if (ch === 1) return new Float32Array(audioBuffer.getChannelData(0));
  const out = new Float32Array(n);
  for (let c = 0; c < ch; c++) {
    const d = audioBuffer.getChannelData(c);
    for (let i = 0; i < n; i++) out[i] += d[i];
  }
  const k = 1 / ch;
  for (let i = 0; i < n; i++) out[i] *= k;
  return out;
}

/** Band-limited resample (windowed sinc, Hann, 16 zero crossings each side). Pure JS, works in workers. */
export function resampleMono(input, fromRate, toRate) {
  if (fromRate === toRate) return new Float32Array(input);
  const ratio = toRate / fromRate;
  const outLen = Math.max(1, Math.round(input.length * ratio));
  const out = new Float32Array(outLen);
  const cutoff = Math.min(1, ratio) * 0.95;          // low-pass when downsampling
  const half = 16;
  const support = Math.ceil(half / cutoff);
  for (let i = 0; i < outLen; i++) {
    const center = i / ratio;
    const left = Math.floor(center) - support + 1;
    let acc = 0, wsum = 0;
    for (let j = left; j < left + 2 * support; j++) {
      if (j < 0 || j >= input.length) continue;
      const x = (center - j) * cutoff;
      const sinc = x === 0 ? 1 : Math.sin(Math.PI * x) / (Math.PI * x);
      const t = (center - j) / support;
      if (t <= -1 || t >= 1) continue;
      const win = 0.5 + 0.5 * Math.cos(Math.PI * t);
      const w = sinc * win;
      acc += input[j] * w;
      wsum += w;
    }
    out[i] = wsum ? acc / wsum : 0;
  }
  return out;
}

// ---------------------------------------------------------------- analysis helpers
const db = (x) => (x > 0 ? 20 * Math.log10(x) : -120);

function frameRms(pcm, rate, frameMs = 20) {
  const size = Math.max(1, Math.round((rate * frameMs) / 1000));
  const n = Math.ceil(pcm.length / size);
  const out = new Float32Array(n);
  for (let f = 0; f < n; f++) {
    let s = 0;
    const a = f * size, b = Math.min(pcm.length, a + size);
    for (let i = a; i < b; i++) s += pcm[i] * pcm[i];
    out[f] = Math.sqrt(s / Math.max(1, b - a));
  }
  return { rms: out, size };
}

function percentile(arr, p) {
  if (!arr.length) return 0;
  const s = Array.from(arr).sort((a, b) => a - b);
  return s[Math.min(s.length - 1, Math.max(0, Math.floor(p * (s.length - 1))))];
}

/** Voice-activity threshold: between noise floor (10th pct) and speech level (95th pct). */
function vadThreshold(rms) {
  const floor = Math.max(percentile(rms, 0.1), 1e-5);
  const loud = Math.max(percentile(rms, 0.95), floor);
  const thrDb = Math.max(db(floor) + 8, db(loud) - 30, -60);
  return Math.pow(10, thrDb / 20);
}

function trimSilence(pcm, rate) {
  const { rms, size } = frameRms(pcm, rate);
  const thr = vadThreshold(rms);
  let first = -1, last = -1;
  for (let i = 0; i < rms.length; i++) if (rms[i] >= thr) { if (first < 0) first = i; last = i; }
  if (first < 0) return { pcm, trimmed: 0, voiced: false };
  const pad = Math.round(0.15 * rate);
  const a = Math.max(0, first * size - pad);
  const b = Math.min(pcm.length, (last + 1) * size + pad);
  return { pcm: pcm.slice(a, b), trimmed: pcm.length - (b - a), voiced: true };
}

/** Shrink pauses longer than 0.7 s to 0.35 s (keeps the reference dense in speech). */
function shortenLongPauses(pcm, rate) {
  const { rms, size } = frameRms(pcm, rate);
  const thr = vadThreshold(rms);
  const maxGap = Math.round(0.7 * rate / size), keep = Math.round(0.35 * rate / size);
  const parts = [];
  let i = 0, start = 0;
  while (i < rms.length) {
    if (rms[i] < thr) {
      let j = i;
      while (j < rms.length && rms[j] < thr) j++;
      if (j - i > maxGap && i > 0 && j < rms.length) {
        const cutA = (i + Math.floor(keep / 2)) * size, cutB = (j - Math.ceil(keep / 2)) * size;
        parts.push(pcm.subarray(start, cutA));
        start = cutB;
      }
      i = j;
    } else i++;
  }
  if (!parts.length) return pcm;
  parts.push(pcm.subarray(start));
  const total = parts.reduce((s, p) => s + p.length, 0);
  const out = new Float32Array(total);
  let o = 0;
  for (const p of parts) { out.set(p, o); o += p.length; }
  return out;
}

// ---------------------------------------------------------------- WAV
export function encodeWav(pcm, sampleRate) {
  const n = pcm.length;
  const buf = new ArrayBuffer(44 + n * 2);
  const v = new DataView(buf);
  const str = (o, s) => { for (let i = 0; i < s.length; i++) v.setUint8(o + i, s.charCodeAt(i)); };
  str(0, 'RIFF'); v.setUint32(4, 36 + n * 2, true); str(8, 'WAVE');
  str(12, 'fmt '); v.setUint32(16, 16, true); v.setUint16(20, 1, true); v.setUint16(22, 1, true);
  v.setUint32(24, sampleRate, true); v.setUint32(28, sampleRate * 2, true); v.setUint16(32, 2, true); v.setUint16(34, 16, true);
  str(36, 'data'); v.setUint32(40, n * 2, true);
  let o = 44;
  for (let i = 0; i < n; i++, o += 2) {
    const s = Math.max(-1, Math.min(1, pcm[i]));
    v.setInt16(o, s < 0 ? s * 0x8000 : s * 0x7fff, true);
  }
  return new Blob([buf], { type: 'audio/wav' });
}

// ---------------------------------------------------------------- main pipeline
/**
 * mono → 24 kHz → (crop 60 s) → analyse → trim silence → shorten long pauses → loudness normalise → WAV.
 * @param {{ sampleRate:number, numberOfChannels:number, length:number, getChannelData(c:number):Float32Array }} audioBuffer
 */
export function processAudioBuffer(audioBuffer, { targetRate = TARGET_RATE, maxSeconds = MAX_SECONDS } = {}) {
  const warnings = [], codes = [];
  const warn = (code, msg) => { codes.push(code); warnings.push(msg); };
  const originalDurationMs = Math.round((audioBuffer.length / audioBuffer.sampleRate) * 1000);

  let pcm = resampleMono(mixToMono(audioBuffer), audioBuffer.sampleRate, targetRate);

  // clipping is judged on the original-rate mono signal's resampled copy (close enough) before any gain
  let clipped = 0, peak = 0;
  for (let i = 0; i < pcm.length; i++) {
    const a = Math.abs(pcm[i]);
    if (a > peak) peak = a;
    if (a >= 0.985) clipped++;
  }
  const clippedRatio = pcm.length ? clipped / pcm.length : 0;

  const tr = trimSilence(pcm, targetRate);
  pcm = tr.pcm;
  if (tr.voiced) pcm = shortenLongPauses(pcm, targetRate);
  if (pcm.length > maxSeconds * targetRate) { pcm = pcm.slice(0, maxSeconds * targetRate); warn('too-long', W.long()); }

  // loudness on voiced frames only
  const { rms } = frameRms(pcm, targetRate);
  const thr = vadThreshold(rms);
  let e = 0, cnt = 0, eAll = 0;
  for (const r of rms) { eAll += r * r; if (r >= thr && tr.voiced) { e += r * r; cnt++; } }
  const overallRms = rms.length ? Math.sqrt(eAll / rms.length) : 0;
  // No speech/pause contrast but clearly audible signal → steady background noise drowns the voice.
  const noisy = cnt === 0 && overallRms > 0.003;
  const voicedRms = cnt ? Math.sqrt(e / cnt) : noisy ? overallRms : 0;
  const rmsDb = db(voicedRms);
  let curPeak = 0;
  for (let i = 0; i < pcm.length; i++) curPeak = Math.max(curPeak, Math.abs(pcm[i]));

  let gainDb = 0;
  if (voicedRms < 1e-4) {
    warn('silent', W.silent());
  } else {
    if (noisy) warn('noisy', W.noisy());
    gainDb = TARGET_RMS_DB - rmsDb;
    gainDb = Math.min(gainDb, PEAK_CEILING_DB - db(curPeak), 30);
    const g = Math.pow(10, gainDb / 20);
    for (let i = 0; i < pcm.length; i++) pcm[i] *= g;
    if (rmsDb < TOO_QUIET_DB) warn('too-quiet', W.quiet());
  }
  if (clippedRatio > 0.001) warn('clipping', W.clipping());

  const durationMs = Math.round((pcm.length / targetRate) * 1000);
  if (durationMs < MIN_RECOMMENDED_SECONDS * 1000) warn('too-short', W.short(durationMs / 1000));
  if (originalDurationMs > maxSeconds * 1000 && !codes.includes('too-long')) warn('too-long', W.long());
  warn('speakers-unknown', W.speakers());

  return {
    blob: encodeWav(pcm, targetRate),
    durationMs,
    sampleRate: targetRate,
    warnings,
    warningCodes: codes,
    pcm,
    stats: {
      originalDurationMs,
      peakDb: Math.round(db(peak) * 10) / 10,
      rmsDb: Math.round(rmsDb * 10) / 10,
      clippedRatio: Math.round(clippedRatio * 1e5) / 1e5,
      gainDb: Math.round(gainDb * 10) / 10,
      trimmedMs: Math.round((tr.trimmed / targetRate) * 1000),
    },
  };
}

const ACCEPT = /\.(wav|wave|mp3|m4a|mp4|aac|webm|weba|ogg|oga|opus|flac|caf|aiff?)$/i;

async function fromFile(file, opts = {}) {
  if (!file || typeof file.arrayBuffer !== 'function') throw new Error('음성 파일을 선택해 주세요.');
  if (file.size > 60 * 1024 * 1024) throw new Error('파일이 너무 커요(60MB 이하). 1분 이내의 음성 파일을 사용해 주세요.');
  const name = file.name || '';
  const type = file.type || '';
  if (type && !type.startsWith('audio/') && !type.startsWith('video/') && !ACCEPT.test(name)) {
    throw new Error('음성 파일이 아니에요. WAV, MP3, M4A, WEBM, OGG 파일을 사용해 주세요.');
  }
  const audioBuffer = await decodeToAudioBuffer(await file.arrayBuffer());
  if (!audioBuffer.length) throw new Error('파일에 소리가 없어요.');
  return processAudioBuffer(audioBuffer, opts);
}

// ---------------------------------------------------------------- microphone
function start(opts = {}) {
  const maxSeconds = opts.maxSeconds || MAX_SECONDS;
  const listeners = new Set();
  // Create (and resume) the AudioContext synchronously inside the tap handler — required on iOS.
  let ctx = null;
  try { ctx = newAudioContext(); ctx.resume?.(); } catch { ctx = null; }

  let stream = null, mediaRecorder = null, analyser = null, source = null, proc = null;
  const chunks = [];          // MediaRecorder blobs
  const pcmChunks = [];       // fallback ScriptProcessor capture
  let startedAt = 0, timer = null, autoTimer = null, finished = false, cancelled = false;
  let resolveDone, rejectDone;
  const done = new Promise((res, rej) => { resolveDone = res; rejectDone = rej; });
  done.catch(() => {}); // avoid unhandled rejection when nobody awaits

  const rec = {
    mimeType: '',
    ready: null,
    done,
    level(cb) { listeners.add(cb); return () => listeners.delete(cb); },
    elapsedMs() { return startedAt ? Math.min(maxSeconds * 1000, Math.round(performance.now() - startedAt)) : 0; },
    stop() { finish(); return done; },
    cancel() { cancelled = true; finish(); },
  };

  const cleanup = () => {
    clearInterval(timer); clearTimeout(autoTimer);
    try { proc?.disconnect(); source?.disconnect(); } catch { /* ignore */ }
    stream?.getTracks().forEach((t) => t.stop());
    try { ctx?.close?.(); } catch { /* ignore */ }
    listeners.clear();
  };

  const finalize = async () => {
    try {
      if (cancelled) { cleanup(); rejectDone(Object.assign(new Error('녹음을 취소했어요.'), { code: 'cancelled' })); return; }
      let ref;
      if (pcmChunks.length) {
        const total = pcmChunks.reduce((s, c) => s + c.length, 0);
        const all = new Float32Array(total);
        let o = 0; for (const c of pcmChunks) { all.set(c, o); o += c.length; }
        const sr = ctx.sampleRate;
        ref = processAudioBuffer({ sampleRate: sr, numberOfChannels: 1, length: all.length, getChannelData: () => all }, opts);
      } else {
        const blob = new Blob(chunks, { type: rec.mimeType || chunks[0]?.type || 'audio/webm' });
        if (!blob.size) throw new Error('녹음된 소리가 없어요. 마이크를 확인해 주세요.');
        const ab = await decodeToAudioBuffer(await blob.arrayBuffer());
        ref = processAudioBuffer(ab, opts);
        ref.recordedBlob = blob;
      }
      cleanup();
      resolveDone(ref);
    } catch (e) {
      cleanup();
      rejectDone(e);
    }
  };

  function finish() {
    if (finished) return;
    finished = true;
    if (mediaRecorder && mediaRecorder.state !== 'inactive') {
      mediaRecorder.addEventListener('stop', finalize, { once: true });
      try { mediaRecorder.requestData?.(); } catch { /* ignore */ }
      mediaRecorder.stop();
    } else {
      finalize();
    }
  }

  rec.ready = (async () => {
    if (!navigator.mediaDevices?.getUserMedia) {
      throw Object.assign(new Error('이 브라우저에서는 마이크 녹음을 할 수 없어요. 파일 업로드를 이용해 주세요.'), { code: 'unsupported' });
    }
    try {
      stream = await navigator.mediaDevices.getUserMedia({
        audio: { channelCount: 1, echoCancellation: false, noiseSuppression: true, autoGainControl: false },
      });
    } catch (e) {
      const denied = e && (e.name === 'NotAllowedError' || e.name === 'SecurityError');
      const nodev = e && (e.name === 'NotFoundError' || e.name === 'OverconstrainedError');
      throw Object.assign(new Error(denied ? '마이크 사용이 허용되지 않았어요. 브라우저 설정에서 마이크 권한을 켜 주세요.'
        : nodev ? '마이크를 찾을 수 없어요.' : '마이크를 시작할 수 없어요: ' + (e?.message || e)), { code: denied ? 'denied' : 'mic-error', cause: e });
    }
    if (finished) { cleanup(); return; }
    if (!ctx) ctx = newAudioContext();
    if (ctx.state === 'suspended') { try { await ctx.resume(); } catch { /* ignore */ } }
    source = ctx.createMediaStreamSource(stream);
    analyser = ctx.createAnalyser();
    analyser.fftSize = 2048;
    source.connect(analyser);

    const mime = pickMimeType();
    if (typeof MediaRecorder !== 'undefined') {
      try {
        mediaRecorder = mime ? new MediaRecorder(stream, { mimeType: mime, audioBitsPerSecond: 128000 }) : new MediaRecorder(stream);
      } catch { mediaRecorder = new MediaRecorder(stream); }
      rec.mimeType = mediaRecorder.mimeType || mime;
      mediaRecorder.addEventListener('dataavailable', (ev) => { if (ev.data && ev.data.size) chunks.push(ev.data); });
      mediaRecorder.start(1000);
    } else {
      // Fallback (very old Safari): raw PCM via ScriptProcessor
      rec.mimeType = 'audio/pcm';
      proc = ctx.createScriptProcessor(4096, 1, 1);
      proc.onaudioprocess = (ev) => { if (!finished) pcmChunks.push(new Float32Array(ev.inputBuffer.getChannelData(0))); };
      source.connect(proc);
      proc.connect(ctx.destination);
    }
    startedAt = performance.now();

    const buf = new Float32Array(analyser.fftSize);
    timer = setInterval(() => {
      if (!listeners.size) return;
      if (analyser.getFloatTimeDomainData) analyser.getFloatTimeDomainData(buf);
      else { const b8 = new Uint8Array(analyser.fftSize); analyser.getByteTimeDomainData(b8); for (let i = 0; i < b8.length; i++) buf[i] = (b8[i] - 128) / 128; }
      let s = 0, pk = 0;
      for (let i = 0; i < buf.length; i++) { s += buf[i] * buf[i]; pk = Math.max(pk, Math.abs(buf[i])); }
      const d = db(Math.sqrt(s / buf.length));
      const info = { level: Math.max(0, Math.min(1, (d + 60) / 60)), db: Math.round(d), peak: pk, clipping: pk >= 0.985, elapsedMs: rec.elapsedMs() };
      for (const cb of listeners) { try { cb(info); } catch { /* ignore */ } }
    }, 50);
    autoTimer = setTimeout(() => finish(), maxSeconds * 1000);
  })();
  rec.ready.catch((e) => { finished = true; cleanup(); rejectDone(e); });
  return rec;
}

export default { fromFile, start };
