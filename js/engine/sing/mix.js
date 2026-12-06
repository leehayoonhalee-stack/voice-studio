// sing/mix.js — vocal chain + mix + master for the in-app singing engine.
//   mixSong(vocal: Float32Array, acc: AudioBuffer, song, { sr, duckDb, slap, accBelowDb }) → { L, R, lufs }
//   (cover mode passes a pseudo song with bpm 60 = beats are seconds, slap:false, and the instrumental level)
// Vocal: de-ess (JS split-band) → HPF → mud cut → presence → air → compressor → reverb send.
// Accompaniment: mid scoop where the voice lives + ducking while the vocal sings.
// Master: bus compressor → loudness to -14 LUFS → linked stereo limiter (≈ -1 dBFS).

import { biquad, filter } from './dsp.js';
import { loudness } from '../audio-utils.js';
import { makeReverb } from './arrange.js';

/** Split-band de-esser: attenuate 5.5 kHz+ when its envelope exceeds the threshold. In place. */
export function deEss(x, sr, { freq = 5500, thresholdDb = -30, maxCutDb = 8 } = {}) {
  const hp = filter(filter(x, biquad('highpass', freq, sr, 0.7071)), biquad('highpass', freq, sr, 0.7071));
  const thr = 10 ** (thresholdDb / 20);
  const atk = Math.exp(-1 / (sr * 0.002)), rel = Math.exp(-1 / (sr * 0.06));
  let env = 0;
  const minG = 10 ** (-maxCutDb / 20);
  for (let i = 0; i < x.length; i++) {
    const a = Math.abs(hp[i]);
    env = a > env ? atk * env + (1 - atk) * a : rel * env + (1 - rel) * a;
    if (env > thr) {
      const g = Math.max(minG, (thr / env) ** 0.6);
      x[i] -= hp[i] * (1 - g);
    }
  }
  return x;
}

/** Linked stereo look-ahead limiter (in place). */
export function limitStereo(L, R, sr, ceiling = 0.89) {
  const n = L.length;
  const La = Math.max(1, Math.round(sr * 0.005));
  const req = new Float32Array(n);
  let any = false;
  for (let i = 0; i < n; i++) { const a = Math.max(Math.abs(L[i]), Math.abs(R[i])); req[i] = a > ceiling ? ceiling / a : 1; if (a > ceiling) any = true; }
  if (!any) return;
  const m = new Float32Array(n);
  const dq = new Int32Array(n); let h = 0, t = 0;
  for (let i = 0, j = 0; i < n; i++) {
    const hi = Math.min(n - 1, i + La);
    for (; j <= hi; j++) { while (t > h && req[dq[t - 1]] >= req[j]) t--; dq[t++] = j; }
    while (dq[h] < i - La) h++;
    m[i] = req[dq[h]];
  }
  const W = 2 * La + 1; let acc = 0;
  const get = (k) => (k < 0 || k >= n ? 1 : m[k]);
  for (let k = -La; k <= La; k++) acc += get(k);
  const rc = 1 - Math.exp(-1 / (sr * 0.08));
  let g = 1;
  for (let i = 0; i < n; i++) {
    const s = Math.min(acc / W, m[i]);
    acc += get(i + La + 1) - get(i - La);
    g = s < g ? s : g + (s - g) * rc;
    L[i] *= g; R[i] *= g;
  }
}

const ACC_BELOW = { ballad: 5, pop: 3.5, trot: 4, folk: 4.5, rnb: 4.5, kids: 4 };
const REVERB = { ballad: 0.3, pop: 0.18, trot: 0.2, folk: 0.2, rnb: 0.24, kids: 0.16 };

export async function mixSong(vocal, acc, song, { sr = 44100, targetLufs = -14, duckDb = 3.5, slap = true, accBelowDb = null } = {}) {
  const OAC = globalThis.OfflineAudioContext || globalThis.webkitOfflineAudioContext;
  const n = Math.max(vocal.length, acc.length);
  deEss(vocal, sr);
  // pre-level: vocal at -18 LUFS, accompaniment `accBelow` dB under it (genre balance)
  const vl = loudness(vocal, sr);
  if (isFinite(vl)) { const g = 10 ** ((-18 - vl) / 20); for (let i = 0; i < vocal.length; i++) vocal[i] *= g; }
  {
    const a0 = acc.getChannelData(0), a1 = acc.numberOfChannels > 1 ? acc.getChannelData(1) : a0;
    const m = new Float32Array(a0.length); for (let i = 0; i < m.length; i++) m[i] = 0.5 * (a0[i] + a1[i]);
    const al = loudness(m, sr);
    const target = -18 - (accBelowDb ?? ACC_BELOW[song.style] ?? 4.5);
    if (isFinite(al)) { const g = 10 ** ((target - al) / 20); for (let c = 0; c < acc.numberOfChannels; c++) { const d = acc.getChannelData(c); for (let i = 0; i < d.length; i++) d[i] *= g; } }
  }
  const ctx = new OAC(2, n, sr);
  // vocal
  const vb = ctx.createBuffer(1, vocal.length, sr); vb.getChannelData(0).set(vocal);
  const vs = ctx.createBufferSource(); vs.buffer = vb;
  const hpf = ctx.createBiquadFilter(); hpf.type = 'highpass'; hpf.frequency.value = 95; hpf.Q.value = 0.7;
  const mud = ctx.createBiquadFilter(); mud.type = 'peaking'; mud.frequency.value = 300; mud.Q.value = 1.0; mud.gain.value = -2.5;
  const pres = ctx.createBiquadFilter(); pres.type = 'peaking'; pres.frequency.value = 3200; pres.Q.value = 0.9; pres.gain.value = 2;
  const air = ctx.createBiquadFilter(); air.type = 'highshelf'; air.frequency.value = 10000; air.gain.value = 1.5;
  const comp = ctx.createDynamicsCompressor(); comp.threshold.value = -22; comp.ratio.value = 3; comp.attack.value = 0.005; comp.release.value = 0.12; comp.knee.value = 6;
  const vGain = ctx.createGain(); vGain.gain.value = 1;
  vs.connect(hpf).connect(mud).connect(pres).connect(air).connect(comp).connect(vGain);
  const bus = ctx.createGain();
  vGain.connect(bus);
  const verb = makeReverb(ctx, song.style === 'ballad' ? 2.4 : 1.8, REVERB[song.style] ?? 0.2, 11);
  // slap delay for a sense of space (quiet)
  const dl = ctx.createDelay(1); dl.delayTime.value = Math.min(0.9, (60 / song.bpm) * 0.75);
  const dlg = ctx.createGain(); dlg.gain.value = song.style === 'ballad' || song.style === 'rnb' ? 0.08 : 0.05;
  const dlf = ctx.createBiquadFilter(); dlf.type = 'lowpass'; dlf.frequency.value = 3500;
  vGain.connect(verb.input); if (slap) vGain.connect(dl).connect(dlf).connect(dlg).connect(bus); verb.output.connect(bus);
  // accompaniment
  const as = ctx.createBufferSource(); as.buffer = acc;
  const scoop = ctx.createBiquadFilter(); scoop.type = 'peaking'; scoop.frequency.value = 2200; scoop.Q.value = 0.8; scoop.gain.value = -2.5;
  const duck = ctx.createGain(); duck.gain.value = 1;
  const accLevel = ctx.createGain(); accLevel.gain.value = 1;
  as.connect(scoop).connect(duck).connect(accLevel).connect(bus);
  // ducking from the sung notes (phrase spans)
  const spb = 60 / song.bpm;
  const dg = 10 ** (-duckDb / 20);
  duck.gain.setValueAtTime(1, 0);
  for (const p of song.phrases) {
    const [a, b] = p.notes;
    if (b <= a) continue;
    const s = song.notes[a].startBeat * spb, e = (song.notes[b - 1].startBeat + song.notes[b - 1].beats) * spb;
    duck.gain.setTargetAtTime(dg, Math.max(0, s - 0.12), 0.04);
    duck.gain.setTargetAtTime(1, e + 0.05, 0.15);
  }
  // master bus
  const mcomp = ctx.createDynamicsCompressor(); mcomp.threshold.value = -12; mcomp.ratio.value = 2; mcomp.attack.value = 0.02; mcomp.release.value = 0.25; mcomp.knee.value = 6;
  bus.connect(mcomp).connect(ctx.destination);
  vs.start(0); as.start(0);
  const out = await ctx.startRendering();
  const L = out.getChannelData(0), R = out.getChannelData(1);
  // loudness → target (measured on the mid signal), then limiter
  const mid = new Float32Array(L.length);
  for (let i = 0; i < L.length; i++) mid[i] = 0.5 * (L[i] + R[i]);
  const lufs = loudness(mid, sr);
  const g = isFinite(lufs) ? 10 ** (Math.max(-20, Math.min(24, targetLufs - lufs)) / 20) : 1;
  for (let i = 0; i < L.length; i++) { L[i] *= g; R[i] *= g; }
  limitStereo(L, R, sr, 0.89);
  for (let i = 0; i < L.length; i++) mid[i] = 0.5 * (L[i] + R[i]);
  // trim trailing silence (keep 0.4 s)
  let end = L.length;
  while (end > sr && Math.abs(L[end - 1]) < 1e-4 && Math.abs(R[end - 1]) < 1e-4) end--;
  end = Math.min(L.length, end + Math.round(sr * 0.4));
  const fade = Math.round(sr * 0.3);
  const Lo = L.subarray(0, end), Ro = R.subarray(0, end); // views, no copy (L/R are not used afterwards)
  for (let i = 0; i < fade && i < end; i++) { const k = end - 1 - i; const f = i / fade; Lo[k] *= f; Ro[k] *= f; }
  return { L: Lo, R: Ro, lufs: loudness(mid.subarray(0, end), sr) };
}
