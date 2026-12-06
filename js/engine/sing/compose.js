// sing/compose.js — rule-based melody composer for the in-app singing engine (original melodies only).
//
//   composeSong({ sections, genre, mood, tempo, bpm, seed }) → song
//   song = { genre, style, bpm, beatsPerBar, scale, scaleName, introBeats, outroBeats, totalBeats,
//            notes:  [{ syllable, rel, startBeat, beats, line, phraseIdx, sylIdx, spaceAfter }],
//            chords: [{ startBeat, beats, degree, tones:[rel…], name }],
//            phrases:[{ text, syllables:[…], section, sectionType, startBeat, endBeat, notes:[from,to) }],
//            relRange:[lo,hi], relMedian }
//   `rel` = semitones above the tonic. fitKey(song, voiceF0Hz, gender, keyShift) picks the tonic (MIDI) so the melody
//   sits comfortably above the voice's speaking pitch; then notes get `midi`.
//   One note per Hangul syllable (no melisma). Lyrics should be Hangul (numbers are normalised upstream).

import { rng, hzToMidi, clamp } from './dsp.js';

// ───────────────────────── Hangul ─────────────────────────
const SBASE = 0xac00;
const INITIALS = 'ㄱㄲㄴㄷㄸㄹㅁㅂㅃㅅㅆㅇㅈㅉㅊㅋㅌㅍㅎ';
const FINALS = ['', 'ㄱ', 'ㄲ', 'ㄳ', 'ㄴ', 'ㄵ', 'ㄶ', 'ㄷ', 'ㄹ', 'ㄺ', 'ㄻ', 'ㄼ', 'ㄽ', 'ㄾ', 'ㄿ', 'ㅀ', 'ㅁ', 'ㅂ', 'ㅄ', 'ㅅ', 'ㅆ', 'ㅇ', 'ㅈ', 'ㅊ', 'ㅋ', 'ㅌ', 'ㅍ', 'ㅎ'];
const isHangul = (ch) => { const c = ch.codePointAt(0); return c >= SBASE && c <= 0xd7a3; };

export function decompose(ch) {
  const c = ch.codePointAt(0) - SBASE;
  if (c < 0 || c > 11171) return null;
  return { initial: INITIALS[Math.floor(c / 588)], medial: Math.floor((c % 588) / 28), final: FINALS[c % 28] };
}

/** onset class of an initial consonant: none | stop | fric | sonorant */
export function onsetClass(initial) {
  if (!initial || initial === 'ㅇ') return 'none';
  if ('ㄴㅁㄹ'.includes(initial)) return 'sonorant';
  if ('ㅅㅆㅎㅈㅉㅊ'.includes(initial)) return 'fric';
  return 'stop';
}
const DIPHTHONG = new Set([2, 3, 6, 7, 9, 10, 11, 12, 14, 15, 16, 17, 19]);

/**
 * Line text → syllables: [{ ch, onset, coda, liaison, diph, wordEnd }].
 * Liaison: a final consonant followed by a ㅇ-initial syllable moves to the next syllable (연음).
 */
export function syllabify(text) {
  const out = [];
  const chars = [...String(text || '')];
  for (let i = 0; i < chars.length; i++) {
    const ch = chars[i];
    if (!isHangul(ch)) { if (/\s/.test(ch) && out.length) out[out.length - 1].wordEnd = true; continue; }
    const d = decompose(ch);
    out.push({ ch, initial: d.initial, onset: onsetClass(d.initial), coda: d.final, diph: DIPHTHONG.has(d.medial), wordEnd: false, liaison: false });
  }
  for (let i = 0; i < out.length - 1; i++) {
    if (out[i].coda && out[i + 1].initial === 'ㅇ' && !out[i].wordEnd && out[i].coda !== 'ㅇ' && out[i].coda !== 'ㅎ') {
      out[i].liaison = true;
      out[i + 1].onset = 'ㄴㅁㄹ'.includes(out[i].coda[0]) ? 'sonorant' : 'stop';
    }
  }
  if (out.length) out[out.length - 1].wordEnd = true;
  return out;
}

/** Strip everything that is not Hangul or a space (lyrics for the local engine). Returns { text, dropped }. */
export function cleanLyricLine(line) {
  const s = String(line || '').normalize('NFC');
  let dropped = '';
  const text = [...s].map((ch) => {
    if (isHangul(ch) || ch === ' ') return ch;
    if (/[\s,.!?~…·'"“”‘’()\-–—:;]/.test(ch)) return ' ';
    dropped += ch; return ' ';
  }).join('').replace(/\s+/g, ' ').trim();
  return { text, dropped };
}

// ───────────────────────── music theory ─────────────────────────
const SCALES = { major: [0, 2, 4, 5, 7, 9, 11], minor: [0, 2, 3, 5, 7, 8, 10] };
const NOTE_NAMES = ['C', 'C#', 'D', 'Eb', 'E', 'F', 'F#', 'G', 'Ab', 'A', 'Bb', 'B'];
export const keyName = (tonicMidi, scale) => `${NOTE_NAMES[((tonicMidi % 12) + 12) % 12]} ${scale === 'minor' ? 'minor' : 'major'}`;
const ROMAN = ['I', 'ii', 'iii', 'IV', 'V', 'vi', 'vii°'];
const ROMAN_MIN = ['i', 'ii°', 'III', 'iv', 'v', 'VI', 'VII'];

/**
 * Local styles. melody = allowed scale-degree indices (pentatonic subsets), unit = default syllable length in beats,
 * prog = 4-bar chord loops (scale-degree roots), contour = phrase shape.
 */
export const STYLES = {
  ballad: { label: '발라드', bpm: 72, scale: 'major', melody: [0, 1, 2, 3, 4, 5, 6], unit: 0.5, longEnd: 3, swing: 0, range: 12,
    prog: [[0, 4, 5, 3], [0, 2, 3, 4], [5, 3, 0, 4], [0, 5, 3, 4]], contour: 'arch', intro: 4, outro: 2, sadScale: 'minor', sadProg: [[0, 5, 2, 6], [0, 3, 6, 2]] },
  pop: { label: '아이돌·팝', bpm: 114, scale: 'major', melody: [0, 1, 2, 3, 4, 5], unit: 0.5, longEnd: 2, swing: 0, range: 11,
    prog: [[5, 3, 0, 4], [0, 4, 5, 3], [3, 4, 2, 5], [5, 4, 3, 4]], contour: 'wave', intro: 2, outro: 2, sync: 0.35 },
  trot: { label: '트로트', bpm: 124, scale: 'minor', melody: [0, 1, 2, 4, 5], unit: 0.5, longEnd: 2, swing: 0, range: 12,
    prog: [[0, 0, 3, 4], [0, 3, 4, 0], [5, 3, 4, 0]], contour: 'fall', intro: 2, outro: 2, dotted: 0.45, harmonicV: true },
  folk: { label: '포크·어쿠스틱', bpm: 96, scale: 'major', melody: [0, 1, 2, 4, 5], unit: 0.5, longEnd: 2, swing: 0, range: 10,
    prog: [[0, 3, 4, 0], [0, 5, 3, 4], [3, 0, 4, 0]], contour: 'arch', intro: 2, outro: 2 },
  rnb: { label: 'R&B', bpm: 84, scale: 'minor', melody: [0, 2, 3, 4, 6], unit: 0.5, longEnd: 2, swing: 0.18, range: 12,
    prog: [[0, 3, 6, 5], [3, 4, 0, 0], [5, 6, 0, 3]], contour: 'wave', intro: 2, outro: 2, sync: 0.4, sevenths: true },
  kids: { label: '동요', bpm: 108, scale: 'major', melody: [0, 1, 2, 4, 5], unit: 0.5, longEnd: 2, swing: 0, range: 8,
    prog: [[0, 3, 4, 0], [0, 0, 3, 4], [0, 4, 0, 4]], contour: 'step', intro: 2, outro: 2, quarters: 0.35 },
};

/** UI/ElevenLabs genre ids → local style */
export const GENRE_TO_STYLE = { ballad: 'ballad', dance: 'pop', idol: 'pop', pop: 'pop', edm: 'pop', citypop: 'pop', rock: 'pop', trot: 'trot',
  acoustic: 'folk', folk: 'folk', rnb: 'rnb', hiphop: 'rnb', jazz: 'rnb', kids: 'kids' };
export const styleOf = (genre) => STYLES[genre] ? genre : (GENRE_TO_STYLE[genre] || 'ballad');

function chordTones(scale, degree, { harmonicV = false, seventh = false } = {}) {
  const sc = SCALES[scale];
  const at = (k) => sc[((k % 7) + 7) % 7] + 12 * Math.floor(k / 7);
  const tones = [at(degree), at(degree + 2), at(degree + 4)];
  if (harmonicV && scale === 'minor' && degree === 4) tones[1] += 1; // V major in minor (trot)
  if (seventh) tones.push(at(degree + 6));
  return tones;
}

// ───────────────────────── rhythm ─────────────────────────

/** Durations (beats) for n syllables in a phrase of P beats. Returns { start, durs, end }. */
function phraseRhythm(syl, P, st, rand, isLast) {
  const n = syl.length;
  const u = st.unit;
  const endLen = n === 1 ? Math.min(P - 1, 3) : Math.min(st.longEnd + (isLast ? 1 : 0), P / 2);
  const durs = new Array(n).fill(u);
  durs[n - 1] = endLen;
  let used = durs.reduce((a, b) => a + b, 0);
  const rest = P >= 16 ? 2 : 1;
  let slack = P - rest - used;
  // lengthen word ends / kids quarter notes until the slack is used (in u steps)
  const order = [];
  for (let i = 0; i < n - 1; i++) order.push({ i, w: (syl[i].wordEnd ? 2 : 0) + (st.quarters && rand() < st.quarters ? 1.5 : 0) + rand() });
  order.sort((a, b) => b.w - a.w);
  let guard = 0;
  while (slack >= u && guard++ < 200) {
    let grew = false;
    for (const o of order) {
      if (slack < u) break;
      if (durs[o.i] >= 1.5) continue;
      durs[o.i] += u; slack -= u; grew = true;
      if (rand() < 0.5) break;
    }
    if (!grew) break;
  }
  // dotted pairs (trot), syncopation (pop/rnb): rebalance neighbouring pairs without changing the sum
  for (let i = 0; i + 1 < n - 1; i += 2) {
    if (st.dotted && durs[i] === 0.5 && durs[i + 1] === 0.5 && rand() < st.dotted) { durs[i] = 0.75; durs[i + 1] = 0.25; }
    else if (st.sync && durs[i] === 1 && durs[i + 1] === 0.5 && rand() < st.sync) { durs[i] = 0.5; durs[i + 1] = 1; }
  }
  used = durs.reduce((a, b) => a + b, 0);
  // pickup: start a little late if there is still room (never past half a bar)
  let start = 0;
  const room = P - rest - used;
  if (room > 0) start = Math.min(room, Math.floor(rand() * 3) * 0.5, 2);
  return { start, durs };
}

function phraseBeats(n, st) {
  const need = (n - 1) * st.unit + st.longEnd + 1;
  for (const P of [8, 16, 24, 32, 40, 48]) if (need <= P) return P;
  return Math.ceil(need / 8) * 8;
}

// ───────────────────────── melody ─────────────────────────

function contourAt(kind, x, rand, phraseNo) {
  switch (kind) {
    case 'arch': return Math.sin(Math.PI * Math.min(1, x * 1.15)) * 3;
    case 'fall': return 3.2 - x * 4 + Math.sin(x * Math.PI * 2) * 0.6;
    case 'wave': return Math.sin(x * Math.PI * 2 + (phraseNo % 2) * 1.2) * 2 + 1;
    case 'step': return (x < 0.5 ? x * 4 : 2 - (x - 0.5) * 3);
    default: return 0;
  }
}

/** pick the allowed scale-degree index (can be <0 or >6 for other octaves) nearest to target, optionally only chord tones */
function nearestDegree(target, allowed, chordDeg = null, prev = null, maxLeap = 4) {
  let best = null, bestCost = Infinity;
  for (let oct = -2; oct <= 2; oct++) {
    for (const a of allowed) {
      const d = a + oct * 7;
      if (chordDeg && !chordDeg.has(((d % 7) + 7) % 7)) continue;
      let cost = Math.abs(d - target);
      if (prev !== null) { const leap = Math.abs(d - prev); if (leap > maxLeap) cost += (leap - maxLeap) * 2; if (leap === 0) cost += 0.35; }
      if (cost < bestCost) { bestCost = cost; best = d; }
    }
  }
  return best;
}

const degToRel = (scale, d) => { const sc = SCALES[scale]; return sc[((d % 7) + 7) % 7] + 12 * Math.floor(d / 7); };

/**
 * Compose a song from parsed lyric sections ([{ type, label, lines:[…] }]).
 * opts: { genre, mood, bpm, tempoScale, seed }
 */
export function composeSong(sections, { genre = 'ballad', mood = '', bpm, tempoScale = 1, seed = 1 } = {}) {
  const styleId = styleOf(genre);
  const st0 = STYLES[styleId];
  const sad = /sad|calm|dreamy/.test(mood || '') && st0.sadScale;
  const st = { ...st0, scale: sad ? st0.sadScale : st0.scale, prog: sad ? st0.sadProg : st0.prog };
  const rand = rng(seed * 7919 + 13);
  const tempo = clamp(Math.round((bpm || st.bpm) * tempoScale), 56, 160);
  const prog = st.prog[Math.floor(rand() * st.prog.length)];
  const chorusProg = st.prog[(st.prog.indexOf(prog) + 1) % st.prog.length];

  const phrases = [];
  const notes = [];
  const chords = [];
  const memo = new Map(); // same line text in a same-type section → same melody (repeated choruses)
  const nLines = sections.reduce((a, sec) => a + (sec.lines || []).length, 0);
  const introBars = nLines >= 6 ? st.intro : Math.min(st.intro, 2); // short songs get a short intro
  let beat = introBars * 4;
  let phraseNo = 0;
  const allLines = [];
  sections.forEach((sec, si) => (sec.lines || []).forEach((ln, li) => allLines.push({ sec, si, li, ln })));
  const lastLineIdx = allLines.length - 1;
  let prevDeg = null;

  // intro chords
  for (let b = 0; b < introBars; b++) chords.push(makeChord(prog[b % 4], b * 4, 4));

  allLines.forEach(({ sec, si, ln }, idx) => {
    const { text } = cleanLyricLine(ln);
    const syl = syllabify(text);
    if (!syl.length) return;
    const isChorus = /chorus/.test(sec.type || '');
    const isLast = idx === lastLineIdx;
    const P = phraseBeats(syl.length, st);
    const lineNo = (sec.lines || []).indexOf(ln);
    const progOffset = P % 16 === 8 && lineNo % 2 === 1 ? 2 : 0; // 2-bar phrases alternate halves of the 4-bar loop
    const key = `${sec.type}|${text}|${progOffset}`;
    let rel, durs, start;
    if (memo.has(key) && !isLast) ({ rel, durs, start } = memo.get(key));
    else {
      ({ start, durs } = phraseRhythm(syl, P, st, rand, isLast));
      // melody
      const lineInSec = lineNo;
      const base = (isChorus ? 3 : 0) + (st.contour === 'fall' ? 1 : 0);
      const endTarget = isLast ? 0 : (lineInSec % 2 === 0 ? (rand() < 0.5 ? 1 : 4) : (rand() < 0.6 ? 0 : 2)) + (isChorus ? 0 : 0);
      rel = [];
      let t = start;
      let pd = prevDeg;
      const loopProg = isChorus ? chorusProg : prog;
      syl.forEach((s, i) => {
        const chordDeg = loopProg[(Math.floor(t / 4) + progOffset) % 4];
        const ct = new Set([chordDeg % 7, (chordDeg + 2) % 7, (chordDeg + 4) % 7]);
        const onStrong = Math.abs(t % 2) < 1e-6 || durs[i] >= 1;
        const x = syl.length === 1 ? 1 : i / (syl.length - 1);
        let target = base + contourAt(st.contour, x, rand, phraseNo) + (rand() - 0.5) * 1.6;
        if (i === syl.length - 1) target = endTarget + (isChorus && !isLast ? 2 : 0);
        let d;
        if (i === syl.length - 1) d = nearestDegree(target, st.melody.concat(endTarget % 7), ct.has(((endTarget % 7) + 7) % 7) ? ct : null, pd, 5);
        else d = nearestDegree(target, st.melody, onStrong ? ct : null, pd, onStrong ? 4 : 2);
        if (d === null) d = nearestDegree(target, st.melody, null, pd);
        rel.push(degToRel(st.scale, d));
        pd = d;
        t += durs[i];
      });
      prevDeg = pd;
      memo.set(key, { rel, durs, start });
    }
    const from = notes.length;
    let t = beat + start;
    syl.forEach((s, i) => {
      notes.push({ syllable: s.ch, rel: rel[i], startBeat: t, beats: durs[i], line: idx, phraseIdx: phrases.length, sylIdx: i, spaceAfter: s.wordEnd && i < syl.length - 1, onset: s.onset, coda: s.liaison ? '' : s.coda, liaison: s.liaison });
      t += durs[i];
    });
    phrases.push({ text, syllables: syl, section: si, sectionType: sec.type, sectionLabel: sec.label, startBeat: beat, endBeat: beat + P, notes: [from, notes.length] });
    const loopProg = isChorus ? chorusProg : prog;
    for (let b = 0; b < P / 4; b++) chords.push(makeChord(loopProg[(b + progOffset) % 4], beat + b * 4, 4, isChorus));
    beat += P;
    phraseNo++;
  });
  // outro: IV/V then I (or the progression's last two), ending on the tonic
  const outroDegs = st.outro >= 2 ? [st.scale === 'minor' ? 4 : 3, 0] : [0];
  outroDegs.forEach((d, i) => chords.push(makeChord(d, beat + i * 4, 4)));
  const outroBeats = outroDegs.length * 4;
  const totalBeats = beat + outroBeats;

  function makeChord(degree, startBeat, beats, chorus = false) {
    const tones = chordTones(st.scale, degree, { harmonicV: st.harmonicV, seventh: st.sevenths });
    const roman = (st.scale === 'minor' ? ROMAN_MIN : ROMAN)[degree % 7] + (st.sevenths ? '7' : '');
    return { startBeat, beats, degree, tones, name: st.harmonicV && st.scale === 'minor' && degree === 4 ? 'V' : roman, chorus };
  }

  const rels = notes.map((n) => n.rel);
  const sorted = [...rels].sort((a, b) => a - b);
  return {
    genre, style: styleId, styleLabel: st.label, bpm: tempo, beatsPerBar: 4, scale: st.scale, swing: st.swing || 0,
    introBeats: introBars * 4, outroBeats, totalBeats, notes, chords, phrases, seed,
    relRange: [sorted[0] ?? 0, sorted[sorted.length - 1] ?? 0], relMedian: sorted[sorted.length >> 1] ?? 0,
  };
}

/**
 * Choose the tonic so the melody fits the voice: median sung note ≈ speaking median + lift; the top note is capped.
 * Sets song.tonic, song.key, notes[].midi, chords[].midis. Returns song.
 */
export function fitKey(song, { f0Hz = 200, gender = 'female', keyShift = 0 } = {}) {
  const speak = hzToMidi(clamp(f0Hz || (gender === 'male' ? 115 : 205), 70, 420));
  const lift = gender === 'male' ? 4 : gender === 'child' ? 2 : 3;
  let tonic = Math.round(speak + lift - song.relMedian + keyShift);
  // cap: top note ≤ speaking + 11 st (≤ +9 for children), bottom ≥ speaking − 7 st
  const topCap = speak + (gender === 'child' ? 9 : 11) + Math.max(0, keyShift);
  const botCap = speak - 7 + Math.min(0, keyShift);
  if (tonic + song.relRange[1] > topCap) tonic = Math.floor(topCap - song.relRange[1]);
  if (tonic + song.relRange[0] < botCap) tonic = Math.ceil(botCap - song.relRange[0]);
  song.tonic = tonic;
  song.key = keyName(tonic, song.scale);
  song.keyShift = keyShift;
  song.speakMidi = speak;
  for (const n of song.notes) n.midi = tonic + n.rel;
  for (const c of song.chords) c.midis = c.tones.map((t) => tonic + t);
  return song;
}

export const beatsToSec = (song, beats) => (beats * 60) / song.bpm;
export function songDurationSec(song) { return beatsToSec(song, song.totalBeats); }

/** Estimate seconds for lyrics without composing (UI). */
export function estimateSongSec(sections, genre = 'ballad', tempoScale = 1) {
  const st = STYLES[styleOf(genre)];
  const nLines = (sections || []).reduce((a, sec) => a + (sec.lines || []).length, 0);
  let beats = ((nLines >= 6 ? st.intro : Math.min(st.intro, 2)) + 2) * 4;
  for (const s of sections || []) for (const l of s.lines || []) {
    const n = syllabify(cleanLyricLine(l).text).length;
    if (n) beats += phraseBeats(n, st);
  }
  return (beats * 60) / (st.bpm * tempoScale);
}
