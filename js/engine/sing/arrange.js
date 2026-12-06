// sing/arrange.js — original accompaniment per genre, rendered with OfflineAudioContext (stereo, 44.1 kHz).
//   renderAccompaniment(song, { sr, seed, signal }) → AudioBuffer
// Instruments are synthesised (no samples): piano-ish, electric piano (FM), pad, plucked guitar (Karplus-Strong),
// synth pluck, glockenspiel, bass, kick/snare/hat/clap/shaker. Chords come from song.chords (diatonic, per genre).

import { rng, midiToHz } from './dsp.js';

const ACtx = () => globalThis.OfflineAudioContext || globalThis.webkitOfflineAudioContext;

export async function renderAccompaniment(song, { sr = 44100, seed = 1, tailSec = 2.5 } = {}) {
  const OAC = ACtx();
  if (!OAC) throw Object.assign(new Error('이 브라우저는 반주 만들기(Web Audio)를 지원하지 않아요.'), { code: 'no-webaudio' });
  const spb = 60 / song.bpm;
  const total = song.totalBeats * spb + tailSec;
  const ctx = new OAC(2, Math.ceil(total * sr), sr);
  const rand = rng(seed * 31 + 7);
  const master = ctx.createGain(); master.gain.value = 0.8;
  // gentle glue on the bus
  const comp = ctx.createDynamicsCompressor();
  comp.threshold.value = -16; comp.ratio.value = 2.5; comp.attack.value = 0.01; comp.release.value = 0.2; comp.knee.value = 8;
  master.connect(comp).connect(ctx.destination);
  const verb = makeReverb(ctx, 1.6, 0.18);
  verb.output.connect(comp);

  const noise = noiseBuffer(ctx, 1.0, rand);
  const ksCache = new Map();
  const bus = (pan = 0, gain = 1, send = 0.1) => {
    const g = ctx.createGain(); g.gain.value = gain;
    const p = ctx.createStereoPanner(); p.pan.value = pan;
    g.connect(p).connect(master);
    if (send > 0) { const s = ctx.createGain(); s.gain.value = send; g.connect(s).connect(verb.input); }
    return g;
  };
  const B = {
    keys: bus(-0.12, 0.55, 0.22), pad: bus(0.1, 0.22, 0.35), bass: bus(0, 0.75, 0),
    gtr: bus(0.25, 0.6, 0.15), pluck: bus(-0.25, 0.4, 0.2), bell: bus(0.3, 0.32, 0.3),
    kick: bus(0, 0.9, 0), snare: bus(0.04, 0.45, 0.12), hat: bus(0.28, 0.16, 0.02), shaker: bus(-0.3, 0.12, 0.05), clap: bus(-0.05, 0.4, 0.15),
  };
  const T = (beat) => beat * spb;
  const swingT = (beat) => {
    const frac = beat % 1;
    return T(beat + (song.swing && Math.abs(frac - 0.5) < 1e-6 ? song.swing * 0.5 : 0));
  };

  // ── instruments ──
  const piano = (t, midi, dur, vel = 0.5, out = B.keys) => {
    const f = midiToHz(midi);
    const g = ctx.createGain(); g.gain.value = 0;
    const lp = ctx.createBiquadFilter(); lp.type = 'lowpass'; lp.frequency.setValueAtTime(Math.min(9000, f * 9), t); lp.frequency.exponentialRampToValueAtTime(Math.max(400, f * 2.5), t + 1.2);
    const o1 = ctx.createOscillator(); o1.type = 'triangle'; o1.frequency.value = f;
    const o2 = ctx.createOscillator(); o2.type = 'sine'; o2.frequency.value = f * 2.001;
    const g2 = ctx.createGain(); g2.gain.value = 0.35;
    o1.connect(lp); o2.connect(g2).connect(lp); lp.connect(g).connect(out);
    const end = t + dur + 0.35;
    g.gain.setValueAtTime(0, t); g.gain.linearRampToValueAtTime(vel, t + 0.006);
    g.gain.exponentialRampToValueAtTime(vel * 0.35, t + 0.5); g.gain.exponentialRampToValueAtTime(vel * 0.15, t + Math.max(0.6, dur));
    g.gain.exponentialRampToValueAtTime(0.0001, end);
    o1.start(t); o2.start(t); o1.stop(end + 0.05); o2.stop(end + 0.05);
  };
  const epiano = (t, midi, dur, vel = 0.4) => {
    const f = midiToHz(midi);
    const car = ctx.createOscillator(); car.frequency.value = f;
    const mod = ctx.createOscillator(); mod.frequency.value = f;
    const mg = ctx.createGain(); mg.gain.setValueAtTime(f * 1.4, t); mg.gain.exponentialRampToValueAtTime(f * 0.15, t + 0.6);
    mod.connect(mg).connect(car.frequency);
    const g = ctx.createGain(); g.gain.value = 0;
    car.connect(g).connect(B.keys);
    const end = t + dur + 0.3;
    g.gain.setValueAtTime(0, t); g.gain.linearRampToValueAtTime(vel, t + 0.004);
    g.gain.exponentialRampToValueAtTime(vel * 0.4, t + 0.8); g.gain.exponentialRampToValueAtTime(0.0001, end);
    car.start(t); mod.start(t); car.stop(end + 0.05); mod.stop(end + 0.05);
  };
  const pad = (t, midis, dur, vel = 0.25) => {
    const g = ctx.createGain(); g.gain.value = 0;
    const lp = ctx.createBiquadFilter(); lp.type = 'lowpass'; lp.frequency.value = 1100; lp.Q.value = 0.5;
    lp.connect(g).connect(B.pad);
    const oscs = [];
    for (const m of midis) for (const det of [-7, 7]) {
      const o = ctx.createOscillator(); o.type = 'sawtooth'; o.frequency.value = midiToHz(m); o.detune.value = det;
      o.connect(lp); oscs.push(o);
    }
    const end = t + dur + 0.5;
    g.gain.setValueAtTime(0, t); g.gain.linearRampToValueAtTime(vel / midis.length, t + Math.min(0.5, dur * 0.4));
    g.gain.setValueAtTime(vel / midis.length, t + dur); g.gain.linearRampToValueAtTime(0, end);
    for (const o of oscs) { o.start(t); o.stop(end + 0.05); }
  };
  const synthPluck = (t, midi, dur, vel = 0.35) => {
    const o = ctx.createOscillator(); o.type = 'sawtooth'; o.frequency.value = midiToHz(midi);
    const lp = ctx.createBiquadFilter(); lp.type = 'lowpass'; lp.Q.value = 3;
    lp.frequency.setValueAtTime(4200, t); lp.frequency.exponentialRampToValueAtTime(500, t + 0.22);
    const g = ctx.createGain(); g.gain.setValueAtTime(0, t); g.gain.linearRampToValueAtTime(vel, t + 0.004);
    const end = t + Math.min(dur, 0.45);
    g.gain.exponentialRampToValueAtTime(0.0001, end);
    o.connect(lp).connect(g).connect(B.pluck); o.start(t); o.stop(end + 0.05);
  };
  const bell = (t, midi, vel = 0.3) => {
    const f = midiToHz(midi);
    for (const [mul, a, d] of [[1, 1, 1.2], [3.01, 0.35, 0.4], [5.4, 0.12, 0.2]]) {
      const o = ctx.createOscillator(); o.frequency.value = f * mul;
      const g = ctx.createGain(); g.gain.setValueAtTime(0, t); g.gain.linearRampToValueAtTime(vel * a, t + 0.003); g.gain.exponentialRampToValueAtTime(0.0001, t + d);
      o.connect(g).connect(B.bell); o.start(t); o.stop(t + d + 0.05);
    }
  };
  const ks = (midi) => { // Karplus-Strong pluck buffer
    if (ksCache.has(midi)) return ksCache.get(midi);
    const f = midiToHz(midi), n = Math.round(sr * 1.6), P = Math.max(2, Math.round(sr / f));
    const buf = ctx.createBuffer(1, n, sr); const d = buf.getChannelData(0);
    const line = new Float32Array(P); for (let i = 0; i < P; i++) line[i] = rand() * 2 - 1;
    let prev = 0;
    for (let i = 0; i < n; i++) { const j = i % P; const v = line[j]; const nv = 0.5 * (v + prev) * 0.996; prev = v; line[j] = nv; d[i] = v * 0.5; }
    ksCache.set(midi, buf); return buf;
  };
  const guitar = (t, midi, dur, vel = 0.5) => {
    const s = ctx.createBufferSource(); s.buffer = ks(midi);
    const g = ctx.createGain(); g.gain.setValueAtTime(vel, t); g.gain.setTargetAtTime(0, t + Math.max(0.1, dur), 0.08);
    const lp = ctx.createBiquadFilter(); lp.type = 'lowpass'; lp.frequency.value = 3500;
    s.connect(lp).connect(g).connect(B.gtr); s.start(t); s.stop(t + Math.min(1.6, dur + 0.5));
  };
  const strum = (t, midis, dur, down = true, vel = 0.45) => {
    const seq = down ? midis : [...midis].reverse();
    seq.forEach((m, i) => guitar(t + i * 0.012, m, dur, vel * (down ? 1 : 0.7)));
  };
  const bass = (t, midi, dur, vel = 0.6) => {
    const f = midiToHz(midi);
    const o = ctx.createOscillator(); o.type = 'triangle'; o.frequency.value = f;
    const o2 = ctx.createOscillator(); o2.type = 'sine'; o2.frequency.value = f;
    const lp = ctx.createBiquadFilter(); lp.type = 'lowpass'; lp.frequency.value = 700;
    const g = ctx.createGain(); g.gain.setValueAtTime(0, t); g.gain.linearRampToValueAtTime(vel, t + 0.008);
    g.gain.setTargetAtTime(vel * 0.6, t + 0.05, 0.2);
    const end = t + dur;
    g.gain.setValueAtTime(vel * 0.5, Math.max(t + 0.01, end - 0.04)); g.gain.linearRampToValueAtTime(0, end);
    o.connect(lp); o2.connect(lp); lp.connect(g).connect(B.bass);
    o.start(t); o2.start(t); o.stop(end + 0.05); o2.stop(end + 0.05);
  };
  const kick = (t, vel = 0.9) => {
    const o = ctx.createOscillator(); o.frequency.setValueAtTime(130, t); o.frequency.exponentialRampToValueAtTime(42, t + 0.13);
    const g = ctx.createGain(); g.gain.setValueAtTime(vel, t); g.gain.exponentialRampToValueAtTime(0.0001, t + 0.32);
    o.connect(g).connect(B.kick); o.start(t); o.stop(t + 0.35);
  };
  const noiseHit = (t, out, { type = 'highpass', freq = 7000, q = 0.7, dur = 0.05, vel = 0.5 } = {}) => {
    const s = ctx.createBufferSource(); s.buffer = noise;
    const f = ctx.createBiquadFilter(); f.type = type; f.frequency.value = freq; f.Q.value = q;
    const g = ctx.createGain(); g.gain.setValueAtTime(vel, t); g.gain.exponentialRampToValueAtTime(0.0001, t + dur);
    s.connect(f).connect(g).connect(out); s.start(t, rand() * 0.5); s.stop(t + dur + 0.02);
  };
  const snare = (t, vel = 0.6) => {
    noiseHit(t, B.snare, { type: 'bandpass', freq: 1900, q: 0.6, dur: 0.18, vel });
    const o = ctx.createOscillator(); o.frequency.setValueAtTime(210, t); o.frequency.exponentialRampToValueAtTime(160, t + 0.08);
    const g = ctx.createGain(); g.gain.setValueAtTime(vel * 0.5, t); g.gain.exponentialRampToValueAtTime(0.0001, t + 0.1);
    o.connect(g).connect(B.snare); o.start(t); o.stop(t + 0.12);
  };
  const hat = (t, vel = 0.5, open = false) => noiseHit(t, B.hat, { freq: 7500, dur: open ? 0.22 : 0.045, vel });
  const shaker = (t, vel = 0.4) => noiseHit(t, B.shaker, { freq: 5200, dur: 0.07, vel });
  const clap = (t, vel = 0.6) => { for (const d of [0, 0.011, 0.023]) noiseHit(t + d, B.clap, { type: 'bandpass', freq: 1300, q: 0.9, dur: d === 0.023 ? 0.16 : 0.02, vel }); };

  // ── voicing helpers ──
  const voiceChord = (c, low = 55, n = 3) => { // close voicing above `low`
    const pcs = c.midis.map((m) => ((m % 12) + 12) % 12);
    const out = [];
    let base = low;
    for (const pc of pcs.slice(0, n + 1)) { let m = base - ((base - pc) % 12 + 12) % 12; if (m < low) m += 12; out.push(m); }
    return out.sort((a, b) => a - b).slice(0, Math.max(n, c.midis.length));
  };
  const rootBass = (c) => { const pc = ((c.midis[0] % 12) + 12) % 12; let m = 36 + pc; if (m > 47) m -= 12; return m; };

  const intro = song.introBeats, outroStart = song.totalBeats - song.outroBeats;
  const sectionAt = (beat) => song.phrases.find((p) => beat >= p.startBeat && beat < p.endBeat);
  const isChorusAt = (beat) => /chorus/.test(sectionAt(beat)?.sectionType || '');
  const style = song.style;

  for (const c of song.chords) {
    const t = T(c.startBeat), dur = T(c.beats);
    const inIntro = c.startBeat < intro, inOutro = c.startBeat >= outroStart, chorus = isChorusAt(c.startBeat);
    const last = c === song.chords[song.chords.length - 1];
    const vc = voiceChord(c, style === 'kids' ? 60 : 55);
    const r = rootBass(c);
    const bars = c.beats / 4;
    for (let bb = 0; bb < bars; bb++) {
      const b0 = c.startBeat + bb * 4;
      const at = (x) => T(b0 + x);
      if (last) {
        // final chord: one sustained hit
        if (style === 'folk') strum(at(0), [r + 12, ...vc], 3.5, true, 0.5);
        else if (style === 'rnb') vc.forEach((m) => epiano(at(0), m, 3, 0.3));
        else vc.forEach((m) => piano(at(0), m, 3.2, 0.32));
        bass(at(0), r, T(3.5), 0.6);
        if (style !== 'ballad') { kick(at(0)); noiseHit(at(0), B.hat, { freq: 6000, dur: 1.2, vel: 0.35 }); }
        pad(at(0), vc, T(3.5), 0.18);
        continue;
      }
      switch (style) {
        case 'ballad': {
          // piano arpeggio in 8ths; pad; bass + soft drums in choruses (and after the intro on long songs)
          const arp = [r + 12, vc[0], vc[1], vc[2], vc[1] + 12, vc[2], vc[1], vc[0]];
          arp.forEach((m, i) => piano(at(i * 0.5), m, T(1.2), i === 0 ? 0.42 : 0.26));
          pad(at(0), vc, T(4), chorus ? 0.22 : 0.14);
          if (!inIntro) bass(at(0), r, T(chorus ? 2 : 4) - 0.02, 0.5);
          if (chorus && !inIntro) {
            bass(at(2), r, T(2) - 0.02, 0.45);
            kick(at(0), 0.6); snare(at(2), 0.35); kick(at(2.5), 0.4);
            for (let i = 0; i < 8; i++) hat(at(i * 0.5), i % 2 ? 0.18 : 0.28);
          }
          break;
        }
        case 'pop': {
          if (!inIntro || bb > 0) { for (let i = 0; i < 4; i++) kick(at(i), 0.85); }
          if (!inIntro) { clap(at(1), 0.5); clap(at(3), 0.5); }
          for (let i = 0; i < 8; i++) hat(at(i * 0.5 + 0.5), i % 2 ? 0.35 : 0.22, i % 2 === 1 && chorus);
          [0, 0.75, 1.5, 2.5, 3.25].forEach((x) => vc.forEach((m) => synthPluck(at(x), m + 12, T(0.5), 0.12)));
          for (let i = 0; i < 8; i++) bass(at(i * 0.5), i % 4 === 3 ? r + 12 : r, T(0.45), 0.5);
          pad(at(0), vc, T(4), chorus ? 0.24 : 0.16);
          break;
        }
        case 'trot': {
          // 쿵짝: bass root/fifth on 1 & 3, chord stabs on 2 & 4, hats in 8ths
          bass(at(0), r, T(0.9), 0.6); bass(at(2), r + 7 > 52 ? r - 5 : r + 7, T(0.9), 0.55);
          bass(at(1.5), r, T(0.4), 0.3);
          kick(at(0), 0.75); kick(at(2), 0.7);
          if (!inIntro || bb > 0) { snare(at(1), 0.45); snare(at(3), 0.5); }
          for (let i = 0; i < 8; i++) hat(at(i * 0.5), i % 2 ? 0.3 : 0.18);
          [1, 3].forEach((x) => vc.forEach((m) => piano(at(x), m + 12, T(0.4), 0.2)));
          pad(at(0), vc.map((m) => m + 12), T(4), chorus ? 0.16 : 0.1);
          if (inIntro) [0, 0.5, 1, 1.5, 2, 3].forEach((x, i) => piano(at(x), vc[(i + 2) % vc.length] + 24, T(0.45), 0.22));
          break;
        }
        case 'folk': {
          // D . D U . U D U
          [[0, 1], [1, 1], [1.5, 0], [2.5, 0], [3, 1], [3.5, 0]].forEach(([x, d]) => strum(at(x), [r + 12, ...vc], T(0.6), !!d, 0.42));
          bass(at(0), r, T(1.8), 0.45); bass(at(2), r + 7 > 52 ? r - 5 : r + 7, T(1.8), 0.4);
          if (!inIntro) { for (let i = 0; i < 8; i++) shaker(at(i * 0.5), i % 2 ? 0.45 : 0.3); }
          if (chorus) { kick(at(0), 0.5); kick(at(2), 0.45); snare(at(1), 0.25); snare(at(3), 0.3); }
          break;
        }
        case 'rnb': {
          vc.forEach((m) => epiano(swingT(b0) , m, T(1.4), 0.2));
          vc.forEach((m) => epiano(swingT(b0 + 2.5), m, T(1.2), 0.16));
          pad(at(0), vc, T(4), 0.16);
          bass(at(0), r, T(1.4), 0.6); bass(swingT(b0 + 1.5), r, T(0.4), 0.4); bass(at(2.5), r + 7 > 52 ? r - 5 : r + 7, T(1), 0.45);
          if (!inIntro || bb > 0) { kick(at(0), 0.75); kick(swingT(b0 + 2.5), 0.55); snare(at(1), 0.45); snare(at(3), 0.5); }
          for (let i = 0; i < 8; i++) hat(swingT(b0 + i * 0.5), i % 2 ? 0.16 : 0.26);
          break;
        }
        case 'kids': default: {
          [0, 1, 2, 3].forEach((x) => vc.forEach((m) => piano(at(x), m, T(0.8), x % 2 ? 0.16 : 0.22)));
          bell(at(0), vc[2] + 12, 0.25); bell(at(2), vc[1] + 12, 0.2);
          bass(at(0), r, T(0.9), 0.5); bass(at(2), r + 7 > 52 ? r - 5 : r + 7, T(0.9), 0.45);
          if (!inIntro) { kick(at(0), 0.55); kick(at(2), 0.5); clap(at(1), 0.35); clap(at(3), 0.35); for (let i = 0; i < 8; i++) shaker(at(i * 0.5), 0.3); }
          break;
        }
      }
      if (inOutro && !last && style !== 'ballad') { /* outro keeps the groove */ }
    }
  }
  return ctx.startRendering();
}

function noiseBuffer(ctx, sec, rand) {
  const b = ctx.createBuffer(1, Math.round(ctx.sampleRate * sec), ctx.sampleRate);
  const d = b.getChannelData(0); for (let i = 0; i < d.length; i++) d[i] = rand() * 2 - 1;
  return b;
}

/** Simple stereo reverb: exponentially decaying filtered noise IR with pre-delay. */
export function makeReverb(ctx, seconds = 1.8, wet = 0.2, seed = 5) {
  const rand = rng(seed);
  const sr = ctx.sampleRate, n = Math.round(sr * seconds);
  const ir = ctx.createBuffer(2, n, sr);
  for (let ch = 0; ch < 2; ch++) {
    const d = ir.getChannelData(ch);
    let lp = 0;
    for (let i = 0; i < n; i++) {
      const t = i / sr;
      const damp = 0.25 + 0.6 * (t / seconds); // darker tail
      lp = lp + (1 - damp) * ((rand() * 2 - 1) - lp);
      d[i] = lp * Math.exp((-6.9 * t) / seconds);
    }
  }
  const input = ctx.createGain();
  const pre = ctx.createDelay(0.1); pre.delayTime.value = 0.02;
  const conv = ctx.createConvolver(); conv.buffer = ir; conv.normalize = true;
  const output = ctx.createGain(); output.gain.value = wet;
  input.connect(pre).connect(conv).connect(output);
  return { input, output };
}
