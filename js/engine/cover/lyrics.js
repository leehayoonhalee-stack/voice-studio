// cover/lyrics.js — put the user's own lyrics on the extracted melody (one Hangul syllable per note).
//
//   lyricLines(text) → [line]                         (section tags like [후렴] and empty lines removed, Hangul only)
//   distributeLyrics(phrases, notes, text) → [{ text, startSec, endSec, noteCount, from, to }]
//       lines ↔ phrases by a monotone DP (a line may span 1–3 phrases, 2–3 lines may share one, a misfit phrase
//       may stay silent); very different counts fall back to a proportional spread snapped to word ends.
//   fitPhrase(text, notes) → { text, syllables, notes:[{ midi, startSec, durSec, sub:[{midi,startSec,durSec}] }], fit }
//       syllables < notes → neighbouring notes are merged into one syllable (melisma: the pitch still follows every
//       original note via `sub`); merges prefer short notes that touch the previous note.
//       syllables > notes → the longest notes are split in two (same pitch) until every syllable has a note.
//       fit: 'exact' | 'merged' | 'split' | 'empty'

import { syllabify, cleanLyricLine } from '../sing/compose.js';

export function lyricLines(text) {
  return String(text || '').split(/\r?\n/)
    .filter((l) => !/^\s*\[[^\]]*\]\s*$/.test(l))
    .map((l) => cleanLyricLine(l).text)
    .filter(Boolean);
}

const sylCount = (t) => syllabify(t).length;

/** Words of a line → [{ text, n }] */
const wordsOf = (line) => line.split(' ').filter(Boolean).map((w) => ({ text: w, n: sylCount(w) })).filter((w) => w.n);

/** Spread words over phrases in proportion to their note counts (cuts snap to word ends). → [text] */
function spread(words, counts) {
  const P = counts.length;
  const out = new Array(P).fill('');
  const totalSyl = words.reduce((a, w) => a + w.n, 0);
  const totalNotes = counts.reduce((a, b) => a + b, 0) || 1;
  let wi = 0, usedSyl = 0, cumNotes = 0;
  for (let p = 0; p < P; p++) {
    cumNotes += counts[p];
    const last = p === P - 1;
    const target = last ? totalSyl : Math.round((cumNotes / totalNotes) * totalSyl);
    const parts = [];
    while (wi < words.length) {
      const w = words[wi];
      if (!last) {
        // keep at least one word for every later phrase; otherwise take the word only if it gets us closer
        if (words.length - wi <= P - 1 - p && parts.length) break;
        if (parts.length && Math.abs(target - usedSyl - w.n) >= Math.abs(target - usedSyl)) break;
      }
      parts.push(w.text); usedSyl += w.n; wi++;
    }
    out[p] = parts.join(' ');
  }
  return out;
}

/**
 * Lines ↔ phrases by a monotone alignment (DP): one line may span 1–3 consecutive phrases (a line sung with a short
 * rest inside) or 2–3 lines may share one phrase; cost = relative syllable/note mismatch + a small penalty per merge.
 * Falls back to a proportional spread when the counts are too different.
 */
export function distributeLyrics(phrases, notes, text) {
  const lines = lyricLines(text);
  const P = phrases.length, M = lines.length;
  const base = phrases.map((p) => ({ startSec: p.startSec, endSec: p.endSec, noteCount: p.to - p.from, from: p.from, to: p.to, text: '' }));
  if (!P || !M) return base;
  const counts = base.map((b) => b.noteCount);
  const syl = lines.map(sylCount);
  if (M > 3 * P || P > 3 * M) {
    const t = spread(lines.flatMap(wordsOf), counts);
    return base.map((b, i) => ({ ...b, text: t[i] }));
  }
  const mis = (s, c) => (2 * Math.abs(s - c)) / Math.max(1, s, c);
  const INF = 1e9;
  const D = Array.from({ length: M + 1 }, () => new Float64Array(P + 1).fill(INF));
  const B = Array.from({ length: M + 1 }, () => new Array(P + 1).fill(null));
  D[0][0] = 0;
  for (let i = 0; i <= M; i++) for (let j = 0; j <= P; j++) {
    if (D[i][j] >= INF) continue;
    // leave a phrase silent (leakage / an instrument line read as melody); costly, so only for clear misfits
    if (j + 1 <= P) { const v = D[i][j] + 1.2; if (v < D[i][j + 1]) { D[i][j + 1] = v; B[i][j + 1] = [i, j]; } }
    // one line over k phrases
    for (let k = 1; k <= 3 && i + 1 <= M && j + k <= P; k++) {
      let c = 0; for (let q = j; q < j + k; q++) c += counts[q];
      // a line can only be split across phrases at word ends: need ≥ k words
      if (k > 1 && wordsOf(lines[i]).length < k) continue;
      const v = D[i][j] + mis(syl[i], c) + 0.3 * (k - 1);
      if (v < D[i + 1][j + k]) { D[i + 1][j + k] = v; B[i + 1][j + k] = [i, j]; }
    }
    // k lines in one phrase
    for (let k = 2; k <= 3 && i + k <= M && j + 1 <= P; k++) {
      let s2 = 0; for (let q = i; q < i + k; q++) s2 += syl[q];
      const v = D[i][j] + mis(s2, counts[j]) + 0.3 * (k - 1);
      if (v < D[i + k][j + 1]) { D[i + k][j + 1] = v; B[i + k][j + 1] = [i, j]; }
    }
  }
  if (D[M][P] >= INF) {
    const t = spread(lines.flatMap(wordsOf), counts);
    return base.map((b, i) => ({ ...b, text: t[i] }));
  }
  const steps = [];
  for (let i = M, j = P; i > 0 || j > 0;) { const [pi, pj] = B[i][j]; steps.push([pi, i, pj, j]); i = pi; j = pj; }
  steps.reverse();
  for (const [i0, i1, j0, j1] of steps) {
    if (i1 === i0) continue; // silent phrase
    if (j1 - j0 === 1) base[j0].text = lines.slice(i0, i1).join(' ');
    else { const t = spread(wordsOf(lines[i0]), counts.slice(j0, j1)); for (let q = j0; q < j1; q++) base[q].text = t[q - j0]; }
  }
  return base;
}

/**
 * notes: [{ midi, startSec, durSec }] of one phrase. Returns the notes to sing (one per syllable).
 */
export function fitPhrase(text, notes) {
  const clean = cleanLyricLine(text).text;
  const syl = syllabify(clean);
  const S = syl.length;
  const groups = notes.map((n) => ({ midi: n.midi, startSec: n.startSec, durSec: n.durSec, sub: [{ midi: n.midi, startSec: n.startSec, durSec: n.durSec }] }));
  if (!S || !groups.length) return { text: clean, syllables: syl, notes: [], fit: 'empty' };
  let fit = 'exact';
  // too many notes → merge
  while (groups.length > S) {
    fit = 'merged';
    let best = 1, bc = Infinity;
    for (let i = 1; i < groups.length; i++) {
      const a = groups[i - 1], b = groups[i];
      const gap = b.startSec - (a.startSec + a.durSec);
      const c = b.durSec + 0.6 * Math.min(a.durSec, b.durSec) + 0.015 * Math.abs(b.midi - a.midi) + (gap > 0.06 ? 0.5 + gap : 0);
      if (c < bc) { bc = c; best = i; }
    }
    const a = groups[best - 1], b = groups[best];
    a.durSec = b.startSec + b.durSec - a.startSec;
    a.sub.push(...b.sub);
    groups.splice(best, 1);
  }
  // too few notes → split the longest
  while (groups.length < S) {
    fit = 'split';
    let li = 0;
    for (let i = 1; i < groups.length; i++) if (groups[i].durSec > groups[li].durSec) li = i;
    const g = groups[li];
    const half = g.durSec / 2;
    // split the pitch path too: sub-notes before / after the cut
    const cut = g.startSec + half;
    const subA = [], subB = [];
    for (const s of g.sub) {
      if (s.startSec + s.durSec <= cut) subA.push(s);
      else if (s.startSec >= cut) subB.push(s);
      else { subA.push({ ...s, durSec: cut - s.startSec }); subB.push({ ...s, startSec: cut, durSec: s.startSec + s.durSec - cut }); }
    }
    const A = { midi: subA[0].midi, startSec: g.startSec, durSec: half, sub: subA };
    const B = { midi: subB[0].midi, startSec: cut, durSec: half, sub: subB };
    groups.splice(li, 1, A, B);
  }
  for (const g of groups) g.midi = g.sub[0].midi;
  return { text: clean, syllables: syl, notes: groups, fit };
}
