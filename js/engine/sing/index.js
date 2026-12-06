// sing/index.js — in-app (offline) song renderer: 멜로디 → 목소리 → 반주 → 믹스.
//
//   renderSong({ sections, genre, mood, tempoScale, keyShift, seed, voice, spec, gender, f0Hz, voiceLabel },
//              { synth, onProgress, signal, debug }) → result
//   synth(text, voiceRef, spec, { signal }) → { pcm, sampleRate }   (the engine's synthPcm: same voice/mix/spec path)
//   result = { blob (audio/wav stereo), url, mimeType, durationMs, lyricsTimings, song, stats, stems? }
//
// Everything runs in the browser; after the base voice model is downloaded no network is needed.

import { composeSong, fitKey, beatsToSec, songDurationSec } from './compose.js';
import { analyzeLine, planPhrase, renderPhrase, addBreath } from './vocal.js';
import { renderAccompaniment } from './arrange.js';
import { mixSong } from './mix.js';
import { median } from './dsp.js';

export { composeSong, fitKey, estimateSongSec, STYLES, styleOf, syllabify, cleanLyricLine } from './compose.js';

const SR = 44100;
const abortErr = () => Object.assign(new Error('취소했어요.'), { name: 'AbortError', code: 'aborted' });

export const STAGES = [
  { id: 'melody', label: '멜로디를 만드는 중…', range: [0, 0.05] },
  { id: 'voice', label: '목소리로 노래하는 중…', range: [0.05, 0.72] },
  { id: 'accomp', label: '반주를 만드는 중…', range: [0.72, 0.88] },
  { id: 'mix', label: '믹스하는 중…', range: [0.88, 1] },
];

/** Voice spec for singing: same voice/mix/pitch/formant/colour, slower speech, no time-based or special effects. */
export function singingSpec(spec = {}) {
  const e = spec.effects || {};
  return {
    ...spec,
    speed: 0.9,
    quality: spec.quality === 'fast' ? 'normal' : (spec.quality || 'normal'),
    effects: { warmth: e.warmth || 0, brightness: e.brightness || 0, vibrato: 0, tremolo: 0, reverb: 0, echo: 0, chorus: 0,
      telephone: false, radio: false, robot: false, whisper: false, polish: e.polish !== false, roomTone: false },
  };
}

export function encodeWavStereo(L, R, sr) {
  const n = L.length, buf = new ArrayBuffer(44 + n * 4), v = new DataView(buf);
  const w = (o, s) => { for (let i = 0; i < s.length; i++) v.setUint8(o + i, s.charCodeAt(i)); };
  w(0, 'RIFF'); v.setUint32(4, 36 + n * 4, true); w(8, 'WAVE'); w(12, 'fmt '); v.setUint32(16, 16, true); v.setUint16(20, 1, true);
  v.setUint16(22, 2, true); v.setUint32(24, sr, true); v.setUint32(28, sr * 4, true); v.setUint16(32, 4, true); v.setUint16(34, 16, true);
  w(36, 'data'); v.setUint32(40, n * 4, true);
  const o = new Int16Array(buf, 44, n * 2);
  for (let i = 0; i < n; i++) {
    const a = Math.max(-1, Math.min(1, L[i])), b = Math.max(-1, Math.min(1, R[i]));
    o[2 * i] = a < 0 ? a * 32768 : a * 32767; o[2 * i + 1] = b < 0 ? b * 32768 : b * 32767;
  }
  return new Blob([buf], { type: 'audio/wav' });
}

/** Karaoke timings from the composed song (per syllable, grouped into lines). */
export function songTimings(song) {
  const lines = song.phrases.map((p) => {
    const ns = song.notes.slice(p.notes[0], p.notes[1]);
    const syll = ns.map((n) => ({ text: n.syllable, startMs: Math.round(beatsToSec(song, n.startBeat) * 1000), endMs: Math.round(beatsToSec(song, n.startBeat + n.beats) * 1000), space: n.spaceAfter }));
    // words = syllables joined at spaces
    const words = [];
    let cur = null;
    for (const s of syll) {
      if (!cur) cur = { text: '', startMs: s.startMs, endMs: s.endMs };
      cur.text += s.text; cur.endMs = s.endMs;
      if (s.space) { words.push(cur); cur = null; }
    }
    if (cur) words.push(cur);
    return { text: p.text, section: p.sectionLabel || '', sectionType: p.sectionType, startMs: syll[0]?.startMs ?? 0, endMs: syll[syll.length - 1]?.endMs ?? 0, words, syllables: syll };
  });
  return { lines, approximate: false, perSyllable: true };
}

export async function renderSong(params, { synth, onProgress, signal, debug = false } = {}) {
  if (typeof synth !== 'function') throw Object.assign(new Error('목소리 엔진을 찾을 수 없어요.'), { code: 'no-synth' });
  const t0 = performance.now();
  const stats = {};
  let stage = STAGES[0];
  const prog = (id, frac = 0, extra = '') => {
    stage = STAGES.find((s) => s.id === id) || stage;
    const [a, b] = stage.range;
    onProgress?.({ stage: id, ratio: a + (b - a) * Math.min(1, frac), label: stage.label + (extra ? ` ${extra}` : '') });
  };
  const check = () => { if (signal?.aborted) throw abortErr(); };

  // 1) 멜로디
  prog('melody', 0);
  const song = composeSong(params.sections, { genre: params.genre, mood: params.mood, tempoScale: params.tempoScale || 1, seed: params.seed || 1 });
  if (!song.notes.length) throw Object.assign(new Error('노래로 부를 한글 가사가 없어요.'), { code: 'empty-lyrics' });
  fitKey(song, { f0Hz: params.f0Hz, gender: params.gender, keyShift: params.keyShift || 0 });
  stats.melodyMs = Math.round(performance.now() - t0);
  prog('melody', 1);
  check();

  // 2) 목소리: speak each line, analyse
  const spec = singingSpec(params.spec);
  const analyses = [];
  const tv = performance.now();
  for (let i = 0; i < song.phrases.length; i++) {
    check();
    const p = song.phrases[i];
    prog('voice', (i / song.phrases.length) * 0.75, `(${i + 1}/${song.phrases.length}줄)`);
    const r = await synth(p.text, params.voice, spec, { signal });
    let pcm = r.pcm;
    if (r.sampleRate !== SR) throw Object.assign(new Error('목소리 샘플레이트가 맞지 않아요.'), { code: 'bad-rate' });
    analyses.push(analyzeLine(pcm, SR, p.syllables));
  }
  stats.ttsMs = Math.round(performance.now() - tv);
  // re-fit the key to the measured speaking pitch of this voice (custom/clone voices have no catalogue F0)
  const measured = median(analyses.map((a) => a.speakF0).filter((v) => v > 0));
  if (measured > 0) fitKey(song, { f0Hz: measured, gender: params.gender, keyShift: params.keyShift || 0 });
  stats.speakF0 = Math.round(measured || 0);
  check();
  const tp = performance.now();
  const totalSec = songDurationSec(song) + 3;
  const vocal = new Float32Array(Math.ceil(totalSec * SR));
  const plans = [];
  for (let i = 0; i < song.phrases.length; i++) {
    check();
    const p = song.phrases[i];
    const notes = song.notes.slice(p.notes[0], p.notes[1]).map((n) => ({ midi: n.midi, startSec: beatsToSec(song, n.startBeat), durSec: beatsToSec(song, n.beats) }));
    const plan = planPhrase(analyses[i], notes, { seed: (params.seed || 1) * 97 + i });
    plans.push(plan);
    // breath before the phrase if there is room
    const prevEnd = i > 0 ? plans[i - 1].end : 0;
    if (plan.start - prevEnd > 0.45 && i > 0) addBreath(vocal, SR, plan.start - 0.33, { seed: i + 3, level: 0.012 });
    renderPhrase(analyses[i], plan, vocal, SR, { seed: i + 1 });
    prog('voice', 0.75 + 0.25 * ((i + 1) / song.phrases.length));
    await new Promise((r) => setTimeout(r, 0));
  }
  stats.psolaMs = Math.round(performance.now() - tp);
  check();

  // 3) 반주
  prog('accomp', 0);
  const ta = performance.now();
  const acc = await renderAccompaniment(song, { sr: SR, seed: params.seed || 1 });
  stats.accompMs = Math.round(performance.now() - ta);
  prog('accomp', 1);
  check();

  // 4) 믹스
  prog('mix', 0);
  const tm = performance.now();
  const vocalCopy = debug ? Float32Array.from(vocal) : null;
  const { L, R, lufs } = await mixSong(vocal, acc, song, { sr: SR });
  const blob = encodeWavStereo(L, R, SR);
  stats.mixMs = Math.round(performance.now() - tm);
  stats.totalMs = Math.round(performance.now() - t0);
  stats.lufs = Math.round(lufs * 10) / 10;
  prog('mix', 1);
  onProgress?.({ stage: 'done', ratio: 1, label: '완성!' });

  const res = {
    blob, url: URL.createObjectURL(blob), mimeType: 'audio/wav', durationMs: Math.round((L.length / SR) * 1000),
    lyricsTimings: songTimings(song), song, stats,
  };
  if (debug) {
    res.stems = { vocal: vocalCopy, accomp: acc, sr: SR };
    res.analyses = analyses.map((a) => ({ segs: a.segs, speakF0: a.speakF0, nF: a.nF }));
    res.plans = plans.map((p) => ({ start: p.start, end: p.end, stretch: p.segs.filter((g) => g.stretch).map((g) => Math.round(g.stretch * 10) / 10) }));
  }
  return res;
}
