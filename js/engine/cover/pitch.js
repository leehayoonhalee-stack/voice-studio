// cover/pitch.js — melody (notes) from a sung / hummed / separated vocal track. Pure JS, no model.
//
//   trackPitch(pcm, sr) → { hop, f0 (Hz, 0 = unvoiced), midi (float, 0 = unvoiced), db, conf }
//   extractNotes(track, opts) → { notes:[{ midi, startSec, durSec, conf }], tuning (semitones), phrases:[{ from, to, startSec, endSec }] }
//   analyzeMelody(pcm, sr, opts) = both + stats
//
// F0: YIN (dsp.yin) on an ~11 kHz copy, 10 ms hop, with a loudness gate relative to the track's loud frames and a
// median / octave clean-up. Notes: within each voiced run, a new note starts when the smoothed pitch leaves the
// current note by > 0.7 semitone for ≥ 50 ms (vibrato-proof), or at a clear loudness dip (repeated syllables on
// the same pitch). Glides shorter than 70 ms are merged into the closest neighbour. Each note's pitch is the median
// of its central frames, rounded to the semitone grid after estimating the global tuning offset (so the new vocal
// stays in tune with the original instrumental). Phrases = runs of notes separated by rests ≥ 0.32 s.

import { decimate, frameDb, yin, cleanF0, median, hzToMidi } from '../sing/dsp.js';

const HOP = 0.01;

export function trackPitch(pcm, sr, { fmin = 65, fmax = 1050, gateDb = 34 } = {}) {
  const dec = Math.max(1, Math.round(sr / 11025));
  const x = dec > 1 ? decimate(pcm, sr, dec) : pcm;
  const srd = sr / dec;
  const db = frameDb(x, srd, HOP, 0.03);
  const { f0, ap } = yin(x, srd, { hop: HOP, fmin, fmax, win: 0.036, thresh: 0.15, voicedAp: 0.3 });
  const n = Math.min(db.length, f0.length);
  // loudness gate relative to the loud part of the track (95th percentile)
  const sorted = Float32Array.from(db.subarray(0, n)).sort();
  const ref = sorted[Math.floor(n * 0.95)] ?? -60;
  for (let i = 0; i < n; i++) if (db[i] < ref - gateDb) f0[i] = 0;
  cleanF0(f0, { median: 5, minRun: 4 });
  const midi = new Float32Array(n), conf = new Float32Array(n);
  for (let i = 0; i < n; i++) {
    if (f0[i] > 0) { midi[i] = hzToMidi(f0[i]); conf[i] = Math.max(0, 1 - ap[i] / 0.3); }
  }
  return { hop: HOP, f0: f0.subarray(0, n), midi, db: db.subarray(0, n), conf, refDb: ref, n };
}

/** Global tuning offset (−0.5..0.5 semitone) from the circular mean of the pitch fractions. */
function tuningOffset(midi) {
  let s = 0, c = 0, w = 0;
  for (const m of midi) if (m > 0) { const a = 2 * Math.PI * (m - Math.round(m)); s += Math.sin(a); c += Math.cos(a); w++; }
  if (!w) return 0;
  return Math.atan2(s / w, c / w) / (2 * Math.PI);
}

function medianFilter(a, from, to, half) {
  const out = new Float32Array(to - from);
  for (let i = from; i < to; i++) {
    const win = [];
    for (let k = Math.max(from, i - half); k <= Math.min(to - 1, i + half); k++) win.push(a[k]);
    win.sort((x, y) => x - y);
    out[i - from] = win[win.length >> 1];
  }
  return out;
}

export function extractNotes(tr, { minNoteSec = 0.07, restSec = 0.32, bridgeSec = 0.04, maxPhraseSec = 9, dipDb = 7 } = {}) {
  const { midi, db, hop, n } = tr;
  const tuning = tuningOffset(midi);
  const bridge = Math.round(bridgeSec / hop);
  // voiced runs (bridging gaps ≤ 40 ms)
  const runs = [];
  for (let i = 0; i < n;) {
    if (!(midi[i] > 0)) { i++; continue; }
    let j = i + 1, lastV = i;
    while (j < n && (midi[j] > 0 || j - lastV <= bridge)) { if (midi[j] > 0) lastV = j; j++; }
    runs.push([i, lastV + 1]);
    i = lastV + 1;
  }
  const raw = [];
  for (const [a, b] of runs) {
    // fill bridged gaps by interpolation so the smoother does not see zeros
    const m = Float32Array.from(midi.subarray(a, b));
    for (let i = 0; i < m.length; i++) if (!(m[i] > 0)) { let k = i; while (k < m.length && !(m[k] > 0)) k++; const v = m[k] || m[i - 1]; for (; i < k; i++) m[i] = v; }
    const sm = medianFilter(m, 0, m.length, 3);
    // pitch-change segmentation with hysteresis
    let start = 0, cur = Math.round(sm[0] - tuning), dev = 0;
    const cuts = [];
    for (let i = 1; i < sm.length; i++) {
      if (Math.abs(sm[i] - tuning - cur) > 0.7) { dev++; if (dev >= 5) { const s = i - dev + 1; cuts.push(s); cur = Math.round(sm[i] - tuning); dev = 0; start = s; } } else dev = 0;
    }
    // loudness-dip cuts (same-pitch repeated syllables)
    const d = db.subarray(a, b);
    for (let i = 4; i < d.length - 4; i++) {
      let lmax = -200, rmax = -200;
      for (let k = Math.max(0, i - 10); k < i; k++) lmax = Math.max(lmax, d[k]);
      for (let k = i + 1; k <= Math.min(d.length - 1, i + 10); k++) rmax = Math.max(rmax, d[k]);
      const isMin = d[i] <= d[i - 1] && d[i] <= d[i + 1];
      if (isMin && Math.min(lmax, rmax) - d[i] >= dipDb) { if (!cuts.some((c) => Math.abs(c - i) < 7)) cuts.push(i); }
    }
    cuts.sort((x, y) => x - y);
    const bounds = [0, ...cuts.filter((c) => c > 0 && c < sm.length), sm.length];
    for (let k = 0; k < bounds.length - 1; k++) {
      const s = bounds[k], e = bounds[k + 1];
      if (e <= s) continue;
      const inner = [];
      const lo = s + Math.floor((e - s) * 0.2), hi = Math.max(lo + 1, e - Math.floor((e - s) * 0.2));
      for (let i = lo; i < hi; i++) inner.push(sm[i]);
      raw.push({ s: a + s, e: a + e, pitch: median(inner) });
    }
  }
  // merge too-short notes into the closest-pitched adjacent note (touching only), drop isolated blips
  const minF = Math.round(minNoteSec / hop);
  let changed = true;
  while (changed) {
    changed = false;
    for (let i = 0; i < raw.length; i++) {
      const nt = raw[i];
      if (nt.e - nt.s >= minF) continue;
      const prev = raw[i - 1] && raw[i - 1].e >= nt.s - 1 ? raw[i - 1] : null;
      const next = raw[i + 1] && raw[i + 1].s <= nt.e + 1 ? raw[i + 1] : null;
      if (!prev && !next) { raw.splice(i, 1); changed = true; break; }
      const tgt = !next || (prev && Math.abs(prev.pitch - nt.pitch) <= Math.abs(next.pitch - nt.pitch)) ? prev : next;
      tgt.s = Math.min(tgt.s, nt.s); tgt.e = Math.max(tgt.e, nt.e);
      raw.splice(i, 1); changed = true; break;
    }
  }
  // same semitone + touching + no loudness dip → already handled; quantise
  const notes = raw.map((r) => {
    const q = Math.round(r.pitch - tuning);
    return { midi: q + tuning, semitone: q, startSec: r.s * hop, durSec: (r.e - r.s) * hop, cents: Math.round((r.pitch - tuning - q) * 100) };
  }).filter((x) => Number.isFinite(x.midi));
  // octave-error repair: a note > 9 semitones away from both neighbours that is ~12 off → fold
  for (let i = 1; i < notes.length - 1; i++) {
    const a = notes[i - 1].semitone, b = notes[i + 1].semitone, c = notes[i].semitone;
    for (const o of [-12, 12]) if (Math.abs(c + o - a) <= 4 && Math.abs(c + o - b) <= 4 && Math.abs(c - a) > 9) { notes[i].semitone += o; notes[i].midi += o; }
  }
  return { notes, tuning, phrases: groupPhrases(notes, { restSec, maxPhraseSec }) };
}

/** Group notes into phrases (rests ≥ restSec; long phrases split at their largest gap). */
export function groupPhrases(notes, { restSec = 0.32, maxPhraseSec = 9, maxNotes = 26 } = {}) {
  const out = [];
  let from = 0;
  for (let i = 1; i <= notes.length; i++) {
    const gap = i < notes.length ? notes[i].startSec - (notes[i - 1].startSec + notes[i - 1].durSec) : Infinity;
    if (gap >= restSec) { out.push([from, i]); from = i; }
  }
  const split = (a, b) => {
    const dur = notes[b - 1].startSec + notes[b - 1].durSec - notes[a].startSec;
    if ((dur <= maxPhraseSec && b - a <= maxNotes) || b - a < 4) return [[a, b]];
    let best = -1, bg = -1;
    for (let i = a + 2; i <= b - 2; i++) { const g = notes[i].startSec - (notes[i - 1].startSec + notes[i - 1].durSec); if (g > bg) { bg = g; best = i; } }
    return [...split(a, best), ...split(best, b)];
  };
  // fold 1–2-note fragments (a breath inside a line, or leakage blips) into the neighbour across the smaller gap
  const gapAt = (i) => notes[i].startSec - (notes[i - 1].startSec + notes[i - 1].durSec);
  const merged = [];
  for (const p of out) merged.push([...p]);
  for (let k = 0; k < merged.length && merged.length > 1;) {
    const [a, b] = merged[k];
    if (b - a >= 3) { k++; continue; }
    const gl = k > 0 ? gapAt(a) : Infinity, gr = k < merged.length - 1 ? gapAt(b) : Infinity;
    if (Math.min(gl, gr) > 1.2) { k++; continue; }
    if (gl <= gr) { merged[k - 1][1] = b; merged.splice(k, 1); } else { merged[k + 1][0] = a; merged.splice(k, 1); }
  }
  return merged.flatMap(([a, b]) => split(a, b)).map(([a, b]) => ({ from: a, to: b, startSec: notes[a].startSec, endSec: notes[b - 1].startSec + notes[b - 1].durSec }));
}

export function analyzeMelody(pcm, sr, opts = {}) {
  const t0 = performance.now();
  const tr = trackPitch(pcm, sr, opts);
  const res = extractNotes(tr, opts);
  const voiced = tr.midi.reduce((a, m) => a + (m > 0 ? 1 : 0), 0);
  return { ...res, track: tr, stats: { ms: Math.round(performance.now() - t0), voicedSec: voiced * tr.hop, notes: res.notes.length, phrases: res.phrases.length } };
}
