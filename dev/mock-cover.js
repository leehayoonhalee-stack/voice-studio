// 개발용 ‘내 노래로 부르기’ — ?mock=1 에서 js/ui/music.js 가 불러온다(제품 코드에서는 쓰지 않음).
// 목소리 모델 없이 확인하려고, 실제 engine/cover 파이프라인(나누기·멜로디·가사 맞추기·PSOLA·믹스)에
// 가짜 ‘말소리’(성문 펄스 + 모음 공명) 합성기만 끼운다. 나누기 모델은 진짜로 받는다(같은 서버의 models/).
import { createCover } from '../js/engine/cover/index.js';
import { syllabify } from '../js/engine/sing/compose.js';

const SR = 44100;
const VOWELS = [[730, 1090, 2440], [530, 1840, 2480], [270, 2290, 3010], [570, 840, 2410], [300, 870, 2240], [440, 1020, 2240]];

function resonate(x, f, bw) {
  const r = Math.exp((-Math.PI * bw) / SR), c = 2 * r * Math.cos((2 * Math.PI * f) / SR), d = -r * r;
  const y = new Float32Array(x.length); let y1 = 0, y2 = 0;
  for (let i = 0; i < x.length; i++) { const v = (1 - r) * x[i] + c * y1 + d * y2; y2 = y1; y1 = v; y[i] = v; }
  return y;
}

/** fake speech: one ~0.2 s syllable per Hangul char, falling intonation */
async function fakeSynth(text, voice) {
  const syl = syllabify(text);
  const male = /^M/.test(voice?.style || '') || /male|^m-/.test(voice?.id || '');
  const base = male ? 118 : 205;
  const per = Math.round(SR * 0.2), gap = Math.round(SR * 0.03);
  const n = syl.length * (per + gap) + SR * 0.1;
  const out = new Float32Array(n);
  let seed = 7; const rnd = () => ((seed = (seed * 1103515245 + 12345) >>> 0) / 4294967296) * 2 - 1;
  syl.forEach((s, k) => {
    const o = k * (per + gap);
    const f0 = base * (1.08 - 0.16 * (k / Math.max(1, syl.length - 1)));
    const cons = s.onset === 'none' ? 0 : Math.round(SR * 0.035);
    const src = new Float32Array(per);
    let ph = 0;
    for (let i = 0; i < per; i++) {
      if (i < cons) { src[i] = rnd() * 0.3; continue; }
      ph += f0 / SR; if (ph >= 1) { ph -= 1; src[i] = 1; }
    }
    const [f1, f2, f3] = VOWELS[(s.ch.codePointAt(0) + k) % VOWELS.length];
    const y1 = resonate(src, f1, 90), y2 = resonate(src, f2, 110), y3 = resonate(src, f3, 160);
    for (let i = 0; i < per; i++) {
      const env = Math.min(1, i / (SR * 0.015), (per - i) / (SR * 0.03));
      out[o + i] += (y1[i] + 0.6 * y2[i] + 0.3 * y3[i]) * 0.9 * env;
    }
  });
  let pk = 0; for (const v of out) pk = Math.max(pk, Math.abs(v));
  if (pk > 0) for (let i = 0; i < n; i++) out[i] *= 0.5 / pk;
  return { pcm: out, sampleRate: SR };
}

export function installMockCover(engine) {
  if (!engine || typeof engine.cover?.render === 'function') return;
  engine.cover = createCover({ synth: fakeSynth, getVoice: (id) => engine.voices?.get?.(id), engineStatus: () => ({ supertonic: { state: 'ready' } }) });
}
