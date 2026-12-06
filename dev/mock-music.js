// 개발용 가짜 노래 만들기 — engine.music 과 engine.ai.writeLyrics 를 흉내 낸다. 제품 코드에서는 불러오지 않는다.
// js/ui/music.js 가 ?mock=1 일 때만 import 한다 (dev/mock-engine.js 는 건드리지 않음).
// 옵션: &keys=1 키 연결됨(mock-engine), &fast=1 빠르게, &mockvoice=1 가짜 '내 목소리' 2개(가능/불가) 추가,
//       &musicfail=bad_prompt|bad_plan|401|402|429|network|voice  (voice = 내 목소리 단계만 실패 → 기본 보컬로 대체)
// 계획·가사 정렬은 실제 js/engine/music.js 의 함수를 그대로 써서 검증한다.
import realMusic, {
  ARCHETYPES, GENRES, MOODS, TEMPOS, MIN_SEC, MAX_SEC, parseLyrics, estimateFit, checkStyleText, voiceEligibility, lyricsToText,
  buildCompositionPlan, approximateTimings, alignTimings, MusicError, mapMusicError, encodeWavStereo, MUSIC_MODEL,
  LOCAL_GENRES, ARCHETYPE_LOCAL, localVoiceEligibility,
} from '../js/engine/music.js';
import { composeSong, fitKey, styleOf, cleanLyricLine, songTimings } from '../js/engine/sing/index.js';

const params = new URLSearchParams(location.search);
const FAST = params.get('fast') === '1';
const FAIL = params.get('musicfail') || '';
const delay = (ms, signal) => new Promise((resolve, reject) => {
  const t = setTimeout(resolve, FAST ? Math.min(ms, 120) : ms);
  signal?.addEventListener('abort', () => { clearTimeout(t); reject(Object.assign(new Error('취소했어요.'), { name: 'AbortError' })); }, { once: true });
});

const MOCK_VOICES = [
  { id: 'v_mock_me', name: '내 목소리(가짜)', engine: 'eleven', gender: 'female', emoji: '🙋', color: '#D0EBFF', data: { voiceId: 'mock_eleven_voice', source: 'ivc' }, consent: { given: true, at: Date.now() }, createdAt: Date.now() },
  { id: 'v_mock_local', name: '오프라인 복제(가짜)', engine: 'clone-local', gender: 'male', emoji: '🧬', color: '#D3F9D8', data: {}, consent: { given: true }, createdAt: Date.now() - 1000 },
];

/** 간단한 가짜 노래: 코드 반주 + 가사 줄마다 '보컬' 사인파 + 박자. 22.05 kHz 스테레오 WAV. */
function fakeSong(plan, lines, bpm) {
  const sr = 22050;
  const total = plan.chunks.reduce((a, c) => a + c.duration_ms, 0) / 1000;
  const n = Math.round(total * sr);
  const L = new Float32Array(n), R = new Float32Array(n);
  const chords = [[261.6, 329.6, 392.0], [220.0, 261.6, 329.6], [174.6, 220.0, 261.6], [196.0, 246.9, 293.7]];
  const beat = 60 / bpm;
  const melody = [392, 440, 494, 523, 494, 440, 392, 349];
  for (let i = 0; i < n; i++) {
    const t = i / sr;
    const bar = Math.floor(t / (beat * 4)) % chords.length;
    let s = 0;
    for (const f of chords[bar]) s += Math.sin(2 * Math.PI * f * t) * 0.05;
    const bt = t % beat;
    s += Math.sin(2 * Math.PI * 60 * bt) * Math.exp(-bt * 30) * 0.35; // kick
    L[i] = s; R[i] = s;
  }
  for (const ln of lines) {
    const a = Math.round((ln.startMs / 1000) * sr), b = Math.min(n, Math.round((ln.endMs / 1000) * sr));
    const notes = Math.max(1, (ln.words?.length || 4));
    for (let i = a; i < b; i++) {
      const t = i / sr;
      const k = Math.floor(((i - a) / Math.max(1, b - a)) * notes);
      const f = melody[k % melody.length] * (1 + 0.006 * Math.sin(2 * Math.PI * 5.5 * t));
      const env = Math.min(1, (i - a) / (sr * 0.03), (b - i) / (sr * 0.05));
      const v = Math.sin(2 * Math.PI * f * t) * 0.16 * env;
      L[i] += v; R[i] += v;
    }
  }
  return encodeWavStereo(L, R, sr);
}

function fakeWordTimestamps(plan) {
  const approx = approximateTimings(plan);
  const ts = [];
  for (const ln of approx?.lines || []) {
    const toks = ln.text.split(/\s+/).filter(Boolean);
    const step = (ln.endMs - ln.startMs) / toks.length;
    toks.forEach((tk, i) => ts.push({ word: tk, start_ms: Math.round(ln.startMs + i * step), end_ms: Math.round(ln.startMs + (i + 0.85) * step) }));
  }
  return ts;
}

function failFor(stage) {
  const map = {
    bad_prompt: () => mapMusicError(422, { detail: { status: 'bad_prompt', message: 'Prompt references an artist.', data: { prompt_suggestion: 'A heartfelt Korean ballad with delicate female vocals, soft piano and warm strings' } } }),
    bad_plan: () => mapMusicError(400, { detail: { status: 'bad_composition_plan', message: 'Copyrighted lyrics detected.', data: { composition_plan_suggestion: { chunks: [{ positive_styles: ['warm acoustic ballad', 'gentle male vocal'] }] } } } }),
    401: () => mapMusicError(401, { detail: { type: 'authentication_error', status: 'invalid_api_key', message: 'Invalid API key' } }),
    402: () => mapMusicError(402, { detail: { status: 'payment_required', message: 'Music requires a paid plan' } }),
    429: () => mapMusicError(429, { detail: { status: 'too_many_concurrent_requests', message: 'Too many concurrent requests' } }),
    network: () => new MusicError('ElevenLabs에 연결하지 못했어요. 인터넷 연결을 확인해 주세요. (브라우저가 요청을 막았을 수도 있어요)', { code: 'network' }),
  };
  if (stage === 'compose' && map[FAIL]) throw map[FAIL]();
}

export function installMockMusic(engine) {
  if (!engine || engine.music?.mock) return;
  const settings = async () => (await engine.settings?.get?.()) || {};
  if (params.get('mockvoice') === '1' && engine.voices?.list) {
    const orig = engine.voices.list.bind(engine.voices);
    engine.voices.list = async () => [...MOCK_VOICES, ...((await orig()) || [])];
  }
  const getVoice = async (id) => MOCK_VOICES.find((v) => v.id === id) || (await engine.voices?.get?.(id)) || null;

  engine.music = {
    mock: true,
    archetypes: ARCHETYPES, genres: GENRES, moods: MOODS, tempos: TEMPOS, limits: { minSec: MIN_SEC, maxSec: MAX_SEC }, model: MUSIC_MODEL,
    parseLyrics, estimateFit, checkStyleText, voiceEligibility, lyricsToText, localGenres: LOCAL_GENRES, archetypeLocal: ARCHETYPE_LOCAL, localVoiceEligibility,
    toWav: (b) => realMusic.toWav(b),
    async status() {
      const s = await settings();
      const online = navigator.onLine;
      const hasKey = Boolean(s.elevenApiKey);
      return { engine: 'local', needsInternet: false, state: 'ready', online, hasKey, local: { state: 'ready' },
        onlineEngine: { enabled: !!s.musicOnlineEngine, state: !online ? 'offline' : !hasKey ? 'no-key' : 'ready', model: MUSIC_MODEL }, mock: true };
    },
    async compose(p = {}, opts = {}) {
      if (p.engine === 'eleven') return this.composeEleven(p, opts);
      return this.composeLocal(p, opts);
    },
    /** in-app engine stand-in: the real composer + a synthetic sine "singer" (no voice model in mock mode) */
    async composeLocal(p = {}, { onProgress, signal } = {}) {
      const sections = parseLyrics(p.lyrics).map((s) => ({ ...s, lines: s.lines.map((l) => cleanLyricLine(l).text).filter(Boolean) })).filter((s) => s.lines.length);
      if (!sections.length) throw new MusicError('노래로 부를 한글 가사를 써 주세요. (영어·기호는 부르지 않아요)', { code: 'empty-lyrics' });
      const stages = [['melody', '멜로디를 만드는 중…', 0.05], ['voice', '목소리로 노래하는 중…', 0.72], ['accomp', '반주를 만드는 중…', 0.88], ['mix', '믹스하는 중…', 1]];
      const genre = styleOf(p.genre || ARCHETYPE_LOCAL[p.vocal?.archetype]?.genre || 'ballad');
      const song = fitKey(composeSong(sections, { genre, mood: p.mood, seed: p.seed || 1, tempoScale: { slow: 0.88, mid: 1, fast: 1.12 }[p.tempo] || 1 }), { f0Hz: 200, gender: 'female', keyShift: p.keyShift || 0 });
      for (const [stage, label, ratio] of stages) { onProgress?.({ stage, ratio: ratio - 0.04, label }); await delay(500, signal); }
      if (FAIL === 'local') throw new MusicError('노래를 만들지 못했어요: 가짜 실패', { code: 'local-failed' });
      const sr = 22050, spb = 60 / song.bpm, total = song.totalBeats * spb + 1;
      const L = new Float32Array(Math.ceil(total * sr)), R = new Float32Array(L.length);
      for (const c of song.chords) for (const m of c.midis) { const f = 440 * 2 ** ((m - 69) / 12); const a = Math.round(c.startBeat * spb * sr), b = Math.min(L.length, Math.round((c.startBeat + c.beats) * spb * sr)); for (let i = a; i < b; i++) { const v = Math.sin(2 * Math.PI * f * i / sr) * 0.03; L[i] += v; R[i] += v; } }
      for (const n of song.notes) { const f = 440 * 2 ** ((n.midi - 69) / 12); const a = Math.round(n.startBeat * spb * sr), b = Math.min(L.length, Math.round((n.startBeat + n.beats) * spb * sr)); for (let i = a; i < b; i++) { const env = Math.min(1, (i - a) / 300, (b - i) / 600); const v = Math.sin(2 * Math.PI * f * i / sr) * 0.15 * env; L[i] += v; R[i] += v; } }
      const blob = encodeWavStereo(L, R, sr);
      onProgress?.({ stage: 'done', ratio: 1, label: '완성!' });
      return { blob, url: URL.createObjectURL(blob), mimeType: 'audio/wav', durationMs: Math.round(total * 1000), lyricsTimings: songTimings(song), song, sections,
        key: song.key, bpm: song.bpm, engine: 'local', vocalMode: p.vocal?.voiceId ? 'my-voice' : 'preset', aiLabel: 'AI 생성 음성·음악', stats: { totalMs: 2000 }, mock: true };
    },
    async composeEleven(p = {}, { onProgress, signal } = {}) {
      const s = await settings();
      if (!navigator.onLine) throw new MusicError('인터넷에 연결되어 있지 않아요. 노래 만들기는 인터넷이 꼭 필요해요.', { code: 'offline' });
      if (!s.elevenApiKey) throw new MusicError('ElevenLabs API 키가 없어요. 설정 → AI 연결에서 키를 넣어 주세요.', { code: 'no-key' });
      const sections = parseLyrics(p.lyrics);
      if (!sections.length) throw new MusicError('가사를 먼저 써 주세요.', { code: 'empty-lyrics' });
      const cs = checkStyleText(p.style);
      if (!cs.ok) throw new MusicError(cs.message, { code: 'artist-name' });
      let voice = null;
      if (p.vocal?.voiceId) {
        voice = await getVoice(p.vocal.voiceId);
        const el = voiceEligibility(voice);
        if (!el.ok) throw new MusicError(el.reason, { code: 'voice-not-eligible' });
      }
      const prog = (stage, ratio, label) => onProgress?.({ stage, ratio, label });
      prog('plan', 0.04, '곡 구성을 짜는 중…');
      await delay(700, signal);
      const plan = buildCompositionPlan({ ...p, sections }, { voice });
      const steps = 12;
      for (let i = 1; i <= steps; i++) {
        prog('compose', 0.08 + (voice ? 0.47 : 0.82) * (i / steps), '노래를 만드는 중… (1~3분 걸릴 수 있어요)');
        await delay(250, signal);
      }
      failFor('compose');
      let notice = null, vocalMode = voice ? 'my-voice' : 'archetype';
      if (voice) {
        prog('separate', 0.62, '보컬과 반주를 나누는 중…'); await delay(700, signal);
        if (FAIL === 'voice') {
          vocalMode = 'archetype-fallback';
          notice = '현재 계정(또는 이 브라우저)에서는 ‘내 목소리로 부르기’가 지원되지 않아요. 기본 보컬로 부른 노래를 드려요. (이 ElevenLabs 키에 Voice Changer(음성 변환) 권한이 없어요.)';
        } else {
          prog('convert', 0.78, '내 목소리로 바꾸는 중…'); await delay(700, signal);
          prog('mix', 0.92, '반주와 합치는 중…'); await delay(400, signal);
        }
      }
      prog('decode', 0.97, '마무리하는 중…');
      const lyricsTimings = alignTimings(plan, fakeWordTimestamps(plan));
      const bpm = { slow: 72, mid: 100, fast: 128 }[p.tempo] || 100;
      const blob = fakeSong(plan, lyricsTimings?.lines || [], bpm);
      onProgress?.({ stage: 'done', ratio: 1, label: '완성!' });
      return {
        blob, url: URL.createObjectURL(blob), mimeType: 'audio/wav',
        durationMs: plan.chunks.reduce((a, c) => a + c.duration_ms, 0), lyricsTimings, sections, plan,
        metadata: { title: p.title || '', languages: ['ko'] }, vocalMode, notice, model: MUSIC_MODEL, aiLabel: 'AI 생성 음성·음악', mock: true,
      };
    },
  };

  if (!engine.ai) engine.ai = {};
  if (typeof engine.ai.writeLyrics !== 'function') {
    engine.ai.writeLyrics = async ({ topic, mood, lengthSec } = {}, { signal } = {}) => {
      const s = await settings();
      if (!s.anthropicApiKey) throw Object.assign(new Error('Claude(Anthropic) API 키가 없어요. 설정 → AI 연결에서 키를 입력해 주세요.'), { code: 'no-key' });
      await delay(900, signal);
      const t = String(topic || '오늘').slice(0, 20);
      const sections = [
        { type: 'verse', label: '1절', lines: [`${t} 생각에 눈을 떠`, '창밖엔 햇살이 반짝여', '어제보다 조금 더', '가벼운 발걸음으로'] },
        { type: 'chorus', label: '후렴', lines: ['노래해 우리 함께', `${mood || '따뜻한'} 마음 담아`, '하늘 높이 날아올라', '이 순간을 기억해'] },
      ];
      if ((Number(lengthSec) || 60) > 60) {
        sections.push({ type: 'verse', label: '2절', lines: ['바람이 불어오면', '너의 이름 불러 볼게', '멀리 있어도 괜찮아', '같은 하늘 아래니까'] });
        sections.push({ type: 'chorus', label: '후렴', lines: ['노래해 우리 함께', `${mood || '따뜻한'} 마음 담아`, '하늘 높이 날아올라', '이 순간을 기억해'] });
      }
      return { title: `${t}의 노래`, sections, text: lyricsToText(sections), mock: true };
    };
  }
  console.info('[mock-music] installed', { fail: FAIL || null, fast: FAST });
}

export default installMockMusic;
