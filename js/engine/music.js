// music.js — "노래 만들기" (make a song).
//
// DEFAULT = in-app engine (engine:'local', ./sing/*): works offline once the base voice model is downloaded and
// sings with any preset voice (and the user's own clone voices): rule-based melody → each lyric line spoken by the
// engine's own voice path (synthPcm: same voice/mix/spec) → syllable segmentation → TD-PSOLA pitch/time remap to
// the melody (formants kept) → Web Audio accompaniment → mix/master (-14 LUFS). Stages 멜로디 → 목소리 → 반주 → 믹스.
//
// OPTIONAL = ElevenLabs Music (engine:'eleven'), only when the setting `musicOnlineEngine` ("온라인 엔진 추가 사용")
// is on (off by default). Everything below about ElevenLabs applies to that optional path only.
//
// Follows the official elevenlabs/skills `music` skill: model music_v2_5, POST /v1/music/plan
// (composition_plan.create) for section styles, then a hand-built composition plan whose chunks carry the
// user's exact Korean lyrics, composed with POST /v1/music/detailed (compose_detailed, with_timestamps → word
// timestamps for the karaoke highlight). Falls back to POST /v1/music (plain audio) if the detailed
// endpoint is unavailable.
//
// CORS (checked from a browser page on http://localhost:8830 with a fake key): every endpoint used here answers
// the preflight with `access-control-allow-origin: *`, `access-control-allow-headers: *`, and error bodies are
// readable (401 invalid_api_key) — so direct browser calls work, like eleven.js. The `song-id` response header is
// not needed (not exposed via Access-Control-Expose-Headers).
//
// We never imitate real, identifiable people: there are no presets named after singers, prompts never name
// artists, and style text that contains a known artist name is refused locally (code 'artist-name') before any
// request. ElevenLabs refuses artist names / copyrighted lyrics too (bad_prompt / bad_composition_plan) — those
// are mapped to Korean messages and their `prompt_suggestion` / `composition_plan_suggestion` is surfaced.
//
// "내 목소리로 부르기" (experimental): public-API pipeline for a voice the user registered on ElevenLabs with
// consent: compose (clean solo lead vocal) → POST /v1/music/stem-separation (two_stems_v1 → ZIP) → unzip →
// POST /v1/voice-changer/{voice_id} (eleven_multilingual_sts_v2) on the vocal stem → mix with the accompaniment
// in the browser → stereo WAV. Music finetunes (POST /v1/music/finetunes) are not used: per ElevenLabs docs they
// are trained on whole original tracks (style, not a speaking voice), API access is enterprise-on-request, and
// failed copyright screening is not refunded. If a pipeline step is refused for the account, the song made with a
// stock vocal is returned with a Korean `notice` explaining that the voice step is not supported.
//
// default export (engine.music; index.js binds functions and copies data fields):
//   init({ getSettings, getVoice, synth, engineStatus })   synth = engine synthPcm(text, voice, spec, {signal})
//   compose(params, opts) with params.engine 'local' (default) | 'eleven'; local params add
//        vocal:{ preset: templateId } | { voiceId } | { archetype }, keyShift (±semitones), tempoScale, seed (다른 멜로디로)
//        → { blob (stereo WAV), url, durationMs, lyricsTimings (per syllable), song (notes/chords/key/bpm), stats, engine:'local' }
//        onProgress stages: 'melody' → 'voice' → 'accomp' → 'mix' → 'done'
//   localStatus() → { state:'ready'|'no-model'|'downloading', offline:true }  ·  vocalPresets / localGenres (UI data)
//   status()                             → { needsInternet:true, label:'인터넷 필요', online, hasKey, state:'offline'|'no-key'|'ready', model }
//   compose({ title, lyrics, style, genre, mood, tempo, vocal:{archetype}|{voiceId}, lengthSec, seed? }, { onProgress, signal })
//        → { blob, url, mimeType, durationMs, lyricsTimings?, sections, plan, metadata?, vocalMode, voiceStep?, notice? }
//        onProgress({ stage:'plan'|'compose'|'decode'|'separate'|'convert'|'mix'|'done', ratio:0..1, label })
//   archetypes / genres / moods / tempos   (UI data, Korean labels; English style tags stay internal)
//   voiceEligibility(voice)              → { ok, reason }   ("내 목소리" candidates)
//   checkStyleText(text)                 → { ok, kind:null|'artist'|'maybe-artist', name?, message? }
//   toWav(blob) → stereo WAV Blob
//   parseLyrics(text) / estimateFit(lyrics, lengthSec, tempo) / lyricsToText(sections)
// named exports for the mock/tests: buildPlanPrompt, buildCompositionPlan, alignTimings, approximateTimings,
//   parseMultipart, unzip, mapMusicError, MusicError, MUSIC_MODEL, STS_MODEL

export const MUSIC_MODEL = 'music_v2_5';
export const STS_MODEL = 'eleven_multilingual_sts_v2';
const API = 'https://api.elevenlabs.io';
const OUTPUT_FORMAT = 'mp3_44100_128'; // available on every paid tier (192 kbps needs Creator+)
export const MIN_SEC = 30;
export const MAX_SEC = 180;

// ───────────────────────── UI data ─────────────────────────
/** Singer-style archetypes. Generic descriptions only — never a real person. */
export const ARCHETYPES = [
  { id: 'ballad-female', label: '감성 발라드 여성 보컬', emoji: '🌙', color: '#E5DBFF', gender: 'female', desc: '맑고 섬세한 고음, 애절한 감성',
    styles: ['emotional Korean ballad', 'female lead vocal', 'clear delicate tone with breathy verses', 'soaring belted high notes in the chorus', 'piano and strings', 'heartfelt', 'polished production'],
    negative: ['rap', 'screaming'] },
  { id: 'rock-male', label: '허스키 록 남성 보컬', emoji: '🎸', color: '#FFE0E9', gender: 'male', desc: '거칠고 힘 있는 허스키 톤',
    styles: ['rock', 'raspy husky male lead vocal', 'powerful belting', 'distorted electric guitars', 'driving live drums', 'big band energy', 'great production quality'],
    negative: ['autotune', 'whispered vocals'] },
  { id: 'idol-bright', label: '청량한 아이돌 보컬', emoji: '✨', color: '#C5F6FA', gender: 'female', desc: '밝고 시원한 K-팝 음색',
    styles: ['K-pop', 'bright clear youthful lead vocal', 'catchy hook', 'synth pop', 'punchy dance beat', 'layered vocal harmonies in the chorus', 'polished modern production'],
    negative: ['dark', 'lo-fi'] },
  { id: 'trot', label: '구수한 트로트 보컬', emoji: '🎺', color: '#FFE8CC', gender: 'male', desc: '꺾기와 바이브레이션이 맛깔난',
    styles: ['Korean trot', 'retro Korean pop', 'expressive lead vocal with strong vibrato', 'ornamented melismatic vocal turns', 'brass and accordion', 'two-step rhythm', 'festive and warm'],
    negative: ['rap', 'heavy distortion'] },
  { id: 'rnb-soul', label: '소울풀 R&B', emoji: '🎷', color: '#F3D9FA', gender: 'female', desc: '부드럽고 그루비한 소울 감성',
    styles: ['contemporary R&B', 'soulful smooth lead vocal', 'tasteful vocal runs', 'warm electric piano', 'groovy bass', 'laid-back drums', 'silky production'],
    negative: ['screaming', 'country'] },
  { id: 'acoustic-folk', label: '어쿠스틱 포크', emoji: '🪕', color: '#D3F9D8', gender: 'male', desc: '따뜻하고 담백한 기타 한 대',
    styles: ['acoustic folk', 'warm natural lead vocal', 'fingerpicked acoustic guitar', 'soft harmonica', 'storytelling', 'intimate organic recording', 'light percussion'],
    negative: ['electronic', 'autotune'] },
  { id: 'kids-choir', label: '동요 합창', emoji: '🎈', color: '#FFF3BF', gender: 'child', desc: '맑은 어린이 합창, 따라 부르기 쉬운',
    styles: ["children's song", "children's choir singing in unison", 'simple cheerful melody', 'bright piano', 'glockenspiel', 'clap-along rhythm', 'wholesome'],
    negative: ['adult solo vocal', 'dark', 'rap'] },
];

export const GENRES = [
  { id: 'ballad', label: '발라드', styles: ['ballad'] },
  { id: 'dance', label: '댄스 팝', styles: ['dance pop'] },
  { id: 'rock', label: '록', styles: ['rock'] },
  { id: 'trot', label: '트로트', styles: ['Korean trot'] },
  { id: 'rnb', label: 'R&B', styles: ['R&B'] },
  { id: 'hiphop', label: '힙합', styles: ['hip hop', 'melodic rap'] },
  { id: 'acoustic', label: '어쿠스틱', styles: ['acoustic'] },
  { id: 'citypop', label: '시티팝', styles: ['city pop', 'retro 80s'] },
  { id: 'jazz', label: '재즈', styles: ['jazz'] },
  { id: 'edm', label: 'EDM', styles: ['EDM', 'electronic dance'] },
  { id: 'kids', label: '동요', styles: ["children's song"] },
];

export const MOODS = [
  { id: 'upbeat', label: '신나는', styles: ['upbeat', 'energetic'] },
  { id: 'flutter', label: '설레는', styles: ['romantic', 'sweet and fluttering'] },
  { id: 'calm', label: '잔잔한', styles: ['calm', 'gentle'] },
  { id: 'sad', label: '슬픈', styles: ['sad', 'melancholic'] },
  { id: 'warm', label: '따뜻한', styles: ['warm', 'heartfelt'] },
  { id: 'epic', label: '웅장한', styles: ['epic', 'grand and cinematic'] },
  { id: 'dreamy', label: '몽환적인', styles: ['dreamy', 'atmospheric'] },
];

export const TEMPOS = [
  { id: 'slow', label: '느리게', styles: ['slow tempo', 'around 72 BPM'], sylPerSec: 2.3 },
  { id: 'mid', label: '보통', styles: ['mid tempo', 'around 100 BPM'], sylPerSec: 3.0 },
  { id: 'fast', label: '빠르게', styles: ['fast tempo', 'around 128 BPM'], sylPerSec: 3.8 },
];

/** In-app engine: each singer-style archetype = a local style + a suitable preset voice (template id). */
export const ARCHETYPE_LOCAL = {
  'ballad-female': { genre: 'ballad', preset: 'f-20s-jia' },
  'rock-male': { genre: 'pop', preset: 'm-30s-gangho' },
  'idol-bright': { genre: 'pop', preset: 'f-teen-chaewon' },
  trot: { genre: 'trot', preset: 'm-50s-jongtae' },
  'rnb-soul': { genre: 'rnb', preset: 'f-30s-eunji' },
  'acoustic-folk': { genre: 'folk', preset: 'm-20s-minho' },
  'kids-choir': { genre: 'kids', preset: 'f-child-sol' },
};
/** Genres of the in-app engine (UI chips). */
export const LOCAL_GENRES = [
  { id: 'ballad', label: '발라드', emoji: '🌙' },
  { id: 'pop', label: '아이돌·팝', emoji: '✨' },
  { id: 'trot', label: '트로트', emoji: '🎺' },
  { id: 'folk', label: '포크·어쿠스틱', emoji: '🪕' },
  { id: 'rnb', label: 'R&B', emoji: '🎷' },
  { id: 'kids', label: '동요', emoji: '🎈' },
];

const byId = (list, id, fallbackIdx = 0) => list.find((x) => x.id === id) || list[fallbackIdx];
const uniq = (arr) => { const s = new Set(); return arr.filter((x) => { const k = String(x || '').trim().toLowerCase(); if (!k || s.has(k)) return false; s.add(k); return true; }); };
const clamp = (n, lo, hi) => Math.min(hi, Math.max(lo, n));

// ───────────────────────── artist-name guard ─────────────────────────
// Used ONLY to refuse imitation (never to build prompts). Lower-cased, matched as whole tokens / substrings.
const ARTISTS_KO = ['아이유', '방탄소년단', '블랙핑크', '뉴진스', '임영웅', '싸이', '빅뱅', '지드래곤', '태연', '이선희', '조용필', '나훈아', '송가인',
  '장윤정', '에스파', '아이브', '세븐틴', '트와이스', '성시경', '박효신', '김범수', '폴킴', '백예린', '악뮤', '악동뮤지션', '르세라핌', '스트레이키즈',
  '엑소', '소녀시대', '레드벨벳', '마마무', '볼빨간사춘기', '잔나비', '데이식스', '김건모', '신승훈', '이문세', '서태지', '윤종신', '김광석',
  '여자아이들', '엔시티', '샤이니', '동방신기', '슈퍼주니어', '비투비', '케이윌', '나얼', '브라운아이즈', '휘성', '박진영',
  '이효리', '헤이즈', '로제', '제니', '제이홉', 
  '영탁', '이찬원', '김호중', '장민호', '정동원', '홍진영', '주현미', '태진아', '설운도', '현철', '송대관', '김연자', '이미자', '패티김', '조수미',
  '테일러 스위프트', '테일러스위프트', '아델', '비틀즈', '비틀스', '마이클 잭슨', '마이클잭슨', '에드 시런', '에드시런', '브루노 마스', '브루노마스',
  '아리아나 그란데', '빌리 아일리시', '비욘세', '저스틴 비버', '콜드플레이', '에미넴', '드레이크', '위켄드', '레이디 가가', '리한나', '엘비스',
  '프랭크 시나트라', '휘트니 휴스턴', '머라이어 캐리', '셀린 디온', '샘 스미스', '올리비아 로드리고', '두아 리파', '포스트 말론', '해리 스타일스',
  '퀸 프레디', '프레디 머큐리', '마돈나', '오아시스', '너바나', '린킨파크', '메탈리카', '엑스재팬', '요네즈 켄시', ];
const ARTISTS_EN = ['iu', 'bts', 'blackpink', 'newjeans', 'bigbang', 'g-dragon', 'gdragon', 'taeyeon', 'aespa', 'seventeen', 'twice',
  'le sserafim', 'stray kids', 'exo', "girls' generation", 'red velvet', 'mamamoo', 'day6', 'shinee', 'tvxq', 'super junior', 'nct', 'itzy', '(g)i-dle',
  'jennie', 'jungkook', 'jimin', 'taylor swift', 'adele', 'beatles', 'michael jackson', 'ed sheeran', 'bruno mars', 'ariana grande',
  'billie eilish', 'beyonce', 'beyoncé', 'justin bieber', 'coldplay', 'eminem', 'drake', 'the weeknd', 'lady gaga', 'rihanna', 'elvis', 'sinatra',
  'whitney houston', 'mariah carey', 'celine dion', 'sam smith', 'olivia rodrigo', 'dua lipa', 'post malone', 'harry styles', 'freddie mercury',
  'madonna', 'linkin park', 'metallica', 'kendrick lamar', 'kanye', 'travis scott', 'sza', 'frank ocean', 'bob dylan',
  'queen band', 'abba', 'imagine dragons', 'maroon 5', 'one direction', 'shakira', 'bad bunny', 'yoasobi', 'kenshi yonezu'];
// "<word> 처럼/스타일/목소리/창법/풍" — flags an unknown word that may be a person's name (soft notice).
const STYLE_SUFFIX_RE = /([가-힣A-Za-z0-9.&'\-]{2,16})\s*(?:의\s*)?(?:목소리|창법|보컬|음색|스타일|버전|(?:처럼|같이)\s*불러|(?:처럼|같이)\s*부르)/g;
const GENERIC_WORDS = new Set(['발라드', '아이돌', '록', '락', '트로트', '재즈', '힙합', '랩', '알앤비', '소울', '포크', '어쿠스틱', '동요', '합창', '오페라',
  '성악', '뮤지컬', '디즈니', '애니', '애니메이션', '영화', '드라마', '광고', '시티팝', '레트로', '옛날', '요즘', '여자', '남자', '아이', '어린이', '할머니',
  '할아버지', '천사', '로봇', '가수', '보컬', '밴드', '오케스트라', '피아노', '기타', '노래방', '자장가', '캐럴', '크리스마스', '여름', '겨울', '봄', '가을',
  '바다', '비오는날', '카페', '라디오', '클래식', '국악', '판소리', '민요', '댄스', '케이팝', '팝', '펑크', '메탈', '블루스', '컨트리', '레게', '라틴',
  '보사노바', '탱고', '왈츠', '행진곡', '응원가', '교가', '찬송가', '복음성가', '캠프파이어', '이차선', '그런', '이런', '저런', '그', '이', '저']);

export function checkStyleText(text) {
  const raw = String(text || '');
  const lower = raw.toLowerCase();
  if (!lower.trim()) return { ok: true, kind: null };
  const compact = lower.replace(/\s+/g, '');
  for (const name of ARTISTS_KO) {
    const n = name.toLowerCase();
    if (n.length <= 1) continue;
    if (lower.includes(n) || (n.includes(' ') && compact.includes(n.replace(/\s+/g, '')))) {
      // short names like '린','진','뷔' are skipped above/below to avoid false positives inside words
      if (n.length === 2 && !new RegExp(`(^|[^가-힣])${n}($|[^가-힣]|처럼|같이|같은|스타일|목소리|창법|풍|느낌)`).test(lower)) continue;
      return artistHit(name);
    }
  }
  for (const name of ARTISTS_EN) {
    const re = new RegExp(`(^|[^a-z0-9])${name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}($|[^a-z0-9])`, 'i');
    if (re.test(lower)) return artistHit(name);
  }
  STYLE_SUFFIX_RE.lastIndex = 0;
  let m;
  while ((m = STYLE_SUFFIX_RE.exec(raw))) {
    const word = m[1];
    if (GENERIC_WORDS.has(word) || /^\d+(년대|대)$/.test(word) || /(적인|스러운|한|운|은|던|는)$/.test(word)) continue;
    return { ok: true, kind: 'maybe-artist', name: word,
      message: `혹시 ‘${word}’이(가) 실제 가수 이름이라면, 실제 가수의 목소리나 창법은 따라 할 수 없어요. ‘허스키한 남성 록 보컬’처럼 느낌을 말로 설명해 주세요.` };
  }
  return { ok: true, kind: null };
}
function artistHit(name) {
  return { ok: false, kind: 'artist', name,
    message: `실제 가수(‘${name}’)의 목소리나 창법은 따라 할 수 없어요. 대신 ‘맑고 섬세한 여성 발라드 보컬’, ‘허스키한 록 보컬’처럼 원하는 느낌을 말로 설명해 주세요.` };
}

// ───────────────────────── lyrics ─────────────────────────
const SECTION_ALIASES = [
  [/^(?:verse|벌스|절|\d+\s*절|[일이삼사]\s*절|first verse|second verse)/i, 'verse'],
  [/^(?:pre[\s-]?chorus|프리\s*코러스|프리\s*후렴|빌드업)/i, 'pre-chorus'],
  [/^(?:chorus|hook|refrain|후렴|코러스|훅|사비)/i, 'chorus'],
  [/^(?:bridge|브릿지|브리지|간주\s*후)/i, 'bridge'],
  [/^(?:intro|인트로|도입)/i, 'intro'],
  [/^(?:outro|아웃트로|마무리|엔딩)/i, 'outro'],
];
const PLAN_LABEL = { verse: 'Verse', 'pre-chorus': 'Pre-Chorus', chorus: 'Chorus', bridge: 'Bridge', intro: 'Intro', outro: 'Outro' };
const KO_LABEL = { verse: '절', 'pre-chorus': '프리코러스', chorus: '후렴', bridge: '브릿지', intro: '인트로', outro: '아웃트로' };

function sectionTypeOf(label) {
  const s = String(label || '').trim();
  for (const [re, t] of SECTION_ALIASES) if (re.test(s)) return t;
  return null;
}

/** Split a long line at spaces so each is ≤ 200 chars (API limit). */
function splitLong(line, max = 200) {
  const out = [];
  let rest = line;
  while (rest.length > max) {
    let cut = rest.lastIndexOf(' ', max);
    if (cut < max * 0.5) cut = max;
    out.push(rest.slice(0, cut).trim());
    rest = rest.slice(cut).trim();
  }
  if (rest) out.push(rest);
  return out;
}

/**
 * Lyrics text → [{ type, label, lines }]. Accepts "[1절]", "[Verse 1]", "[후렴]", "후렴:" headers; without headers,
 * blank-line stanzas alternate verse / chorus. Sections are capped at 30 lines (split), lines at 200 chars.
 */
export function parseLyrics(text) {
  const rows = String(text || '').normalize('NFC').replace(/\r\n?/g, '\n').split('\n');
  const sections = [];
  let cur = null;
  let sawHeader = false;
  const push = () => { if (cur && cur.lines.length) sections.push(cur); cur = null; };
  for (const row of rows) {
    const line = row.trim();
    const hm = /^[[(（【]\s*([^\])）】]{1,30})\s*[\])）】]\s*:?\s*(.*)$/.exec(line) || /^([^\s:：]{1,12})\s*[:：]\s*(.*)$/.exec(line);
    const htype = hm ? sectionTypeOf(hm[1]) : null;
    if (hm && (htype || /^[[【]/.test(line))) {
      push();
      sawHeader = true;
      cur = { type: htype || 'verse', label: hm[1].trim(), lines: [] };
      if (hm[2]) cur.lines.push(...splitLong(hm[2].trim()));
      continue;
    }
    if (!line) { if (!sawHeader) push(); continue; }
    if (/^[{].*[}]$/.test(line)) continue; // inline directions are ours to add
    if (!cur) cur = { type: null, label: '', lines: [] };
    cur.lines.push(...splitLong(line));
  }
  push();
  // name unlabeled stanzas: verse, chorus, verse, chorus, bridge?, chorus
  let v = 0;
  sections.forEach((s, i) => {
    if (!s.type) s.type = sections.length === 1 ? 'verse' : (i % 2 === 0 ? 'verse' : 'chorus');
    if (s.type === 'verse') v += 1;
    if (!s.label) s.label = s.type === 'verse' ? `${v}${KO_LABEL.verse}` : KO_LABEL[s.type];
  });
  // ≤ 30 lines per chunk
  const out = [];
  for (const s of sections) {
    for (let i = 0; i < s.lines.length; i += 30) out.push({ ...s, lines: s.lines.slice(i, i + 30) });
  }
  return out.slice(0, 28); // leave room for intro/outro (≤ 30 chunks)
}

/** sections → editable text with Korean headers. */
export function lyricsToText(sections = []) {
  let v = 0;
  return sections.map((s) => {
    const t = s.type || 'verse';
    if (t === 'verse') v += 1;
    const label = t === 'verse' ? `${v}${KO_LABEL.verse}` : KO_LABEL[t] || s.label || '';
    return `[${label}]\n${(s.lines || []).join('\n')}`;
  }).join('\n\n');
}

export function countSyllables(text) {
  const s = String(text || '');
  const hangul = (s.match(/[가-힣]/g) || []).length;
  const latinWords = (s.match(/[A-Za-z]+/g) || []).reduce((n, w) => n + Math.max(1, Math.round(w.length / 3)), 0);
  const digits = (s.match(/\d/g) || []).length;
  return hangul + latinWords + digits;
}

/** How well the lyrics fit the chosen length. status: 'empty'|'short'|'ok'|'tight'|'over' */
export function estimateFit(lyrics, lengthSec, tempo = 'mid') {
  const sections = Array.isArray(lyrics) ? lyrics : parseLyrics(lyrics);
  const syl = sections.reduce((n, s) => n + s.lines.reduce((m, l) => m + countSyllables(l), 0), 0);
  const lines = sections.reduce((n, s) => n + s.lines.length, 0);
  const rate = byId(TEMPOS, tempo, 1).sylPerSec;
  const needSec = syl / rate + lines * 0.6 + sections.length * 1.5;
  const len = clamp(Number(lengthSec) || 60, MIN_SEC, MAX_SEC);
  const vocalSec = len - (len >= 45 ? Math.min(10, len * 0.08) : 0) - (len >= 60 ? Math.min(10, len * 0.07) : 0);
  const ratio = vocalSec ? needSec / vocalSec : 0;
  const status = !syl ? 'empty' : ratio > 1.3 ? 'over' : ratio > 1.0 ? 'tight' : ratio < 0.35 ? 'short' : 'ok';
  const suggestSec = clamp(Math.ceil((needSec * 1.15 + (len >= 45 ? 14 : 0)) / 15) * 15, MIN_SEC, MAX_SEC);
  return { syllables: syl, lines, sections: sections.length, needSec: Math.round(needSec), vocalSec: Math.round(vocalSec), ratio, status, suggestSec };
}

// ───────────────────────── plan ─────────────────────────
function vocalStylesFor(vocal, voice) {
  if (vocal?.voiceId) {
    const g = voice?.gender === 'male' ? 'male' : voice?.gender === 'female' ? 'female' : null;
    return {
      styles: [g ? `${g} solo lead vocal` : 'solo lead vocal', 'clear dry upfront vocal', 'minimal backing vocals', 'simple singable melody'],
      negative: ['choir', 'vocal harmonies', 'heavy vocal effects', 'autotune', 'rap'],
    };
  }
  const a = byId(ARCHETYPES, vocal?.archetype);
  return { styles: a.styles, negative: a.negative };
}

/** English prompt for POST /v1/music/plan (no artist names ever; user's own style words appended as-is). */
export function buildPlanPrompt({ style, genre, mood, tempo, vocal } = {}, voice = null) {
  // title/topic are deliberately left out: the lyrics carry the content, and names in a topic would trip bad_prompt
  const g = byId(GENRES, genre);
  const m = byId(MOODS, mood);
  const t = byId(TEMPOS, tempo, 1);
  const v = vocalStylesFor(vocal, voice);
  const parts = [
    `A ${m.styles.join(', ')} ${g.styles.join(' / ')} song with lead vocals sung entirely in Korean.`,
    `Tempo: ${t.styles.join(', ')}.`,
    `Vocal style: ${v.styles.join(', ')}.`,
    'Song structure follows the provided sections: intro, verses, chorus, bridge, outro.',
  ];
  if (style) parts.push(`Extra style notes from the user (Korean): ${String(style).slice(0, 400)}.`);
  return parts.join(' ').slice(0, 4000);
}

function planStyles(plan) {
  const out = { global: [], negative: [], bySection: {} };
  const chunks = Array.isArray(plan?.chunks) ? plan.chunks : [];
  chunks.forEach((c, i) => {
    const pos = Array.isArray(c.positive_styles) ? c.positive_styles : [];
    const neg = Array.isArray(c.negative_styles) ? c.negative_styles : [];
    if (i === 0) { out.global = pos; out.negative = neg; }
    const lm = /^\s*\[([^\]]+)\]/.exec(String(c.text || ''));
    const type = lm ? sectionTypeOf(lm[1]) : null;
    if (type && !out.bySection[type]) out.bySection[type] = pos;
  });
  return out;
}

const DEFAULT_SECTION_STYLES = {
  intro: ['instrumental intro', 'sets the mood'],
  verse: ['storytelling verse', 'restrained arrangement'],
  'pre-chorus': ['building intensity', 'rising melody'],
  chorus: ['memorable chorus hook', 'full arrangement', 'emotional peak'],
  bridge: ['contrasting bridge', 'new chord colour'],
  outro: ['gentle ending', 'instrumental fade out'],
};

/**
 * Hand-build a music_v2_5 composition plan whose lines are exactly the user's lyrics.
 * Durations: optional intro/outro, vocal sections weighted by syllables; every chunk 3 000–120 000 ms; sum = lengthMs.
 */
export function buildCompositionPlan({ sections, lengthSec, genre, mood, tempo, vocal, style }, { planFromApi = null, voice = null } = {}) {
  const total = Math.round(clamp(Number(lengthSec) || 60, MIN_SEC, MAX_SEC) * 1000);
  let secs = (sections || []).filter((s) => s.lines?.length).map((s) => ({ ...s, lines: [...s.lines] }));
  if (!secs.length) throw new MusicError('가사를 먼저 써 주세요.', { code: 'empty-lyrics' });
  let intro = total >= 45000 ? Math.round(clamp(total * 0.08, 4000, 10000)) : 0;
  let outro = total >= 60000 ? Math.round(clamp(total * 0.07, 4000, 10000)) : 0;
  let avail = total - intro - outro;
  // merge neighbours while there isn't 3 s per section (or too many chunks)
  while (secs.length > 1 && (secs.length * 3000 > avail || secs.length + (intro ? 1 : 0) + (outro ? 1 : 0) > 30)) {
    let best = 0, bestLen = Infinity;
    for (let i = 0; i < secs.length - 1; i++) { const n = secs[i].lines.length + secs[i + 1].lines.length; if (n < bestLen) { bestLen = n; best = i; } }
    const a = secs[best], b = secs[best + 1];
    if (a.lines.length + b.lines.length > 30) break;
    secs.splice(best, 2, { type: a.type, label: a.label, lines: [...a.lines, ...b.lines] });
  }
  if (secs.length * 3000 > avail) { intro = 0; outro = 0; avail = total; }
  const weights = secs.map((s) => s.lines.reduce((n, l) => n + countSyllables(l), 0) + 6 * s.lines.length + 4);
  const W = weights.reduce((a, b) => a + b, 0) || 1;
  let dur = weights.map((w) => clamp(Math.round((avail * w) / W), 3000, 120000));
  // fix rounding/clamping so the vocal part sums to avail
  for (let pass = 0; pass < 4; pass++) {
    const diff = avail - dur.reduce((a, b) => a + b, 0);
    if (!diff) break;
    const room = dur.map((d) => (diff > 0 ? 120000 - d : d - 3000));
    const R = room.reduce((a, b) => a + b, 0);
    if (!R) break;
    dur = dur.map((d, i) => d + Math.round((diff * room[i]) / R));
  }
  let rest = avail - dur.reduce((a, b) => a + b, 0);
  if (rest) {
    const i = dur.findIndex((d) => d + rest >= 3000 && d + rest <= 120000);
    if (i >= 0) dur[i] += rest; else outro += rest;
    rest = 0;
  }
  if (outro && outro < 3000) { dur[dur.length - 1] += outro; outro = 0; }
  if (outro > 120000) { dur.push(outro - 120000); secs.push({ type: 'outro', label: '아웃트로', lines: [] }); outro = 120000; }

  const ps = planStyles(planFromApi);
  const v = vocalStylesFor(vocal, voice);
  const g = byId(GENRES, genre), m = byId(MOODS, mood), t = byId(TEMPOS, tempo, 1);
  const global = uniq([...v.styles, ...g.styles, ...m.styles, ...t.styles, 'lyrics sung in Korean', 'clear Korean pronunciation', ...ps.global, 'great production quality']).slice(0, 24);
  const negative = uniq([...v.negative, ...ps.negative, 'English lyrics']).slice(0, 20);
  const secStyles = (type) => uniq([...(ps.bySection[type] || []), ...(DEFAULT_SECTION_STYLES[type] || [])]).slice(0, 10);

  const chunks = [];
  const counters = {};
  const head = (type) => {
    counters[type] = (counters[type] || 0) + 1;
    const base = PLAN_LABEL[type] || 'Verse';
    return type === 'verse' ? `[${base} ${counters[type]}]` : `[${base}]`;
  };
  if (intro) chunks.push({ text: '[Intro]', duration_ms: intro, positive_styles: [...global, ...secStyles('intro')].slice(0, 30), negative_styles: negative, context_adherence: 'high' });
  secs.forEach((s, i) => {
    const first = chunks.length === 0;
    const text = s.lines.length ? `${head(s.type)}\n${s.lines.join('\n')}` : head(s.type);
    chunks.push({
      text: text.slice(0, 6132),
      duration_ms: dur[i],
      positive_styles: first ? [...global, ...secStyles(s.type)].slice(0, 30) : secStyles(s.type),
      negative_styles: first ? negative : (s.lines.length ? [] : ['vocals']),
      context_adherence: 'high',
    });
  });
  if (outro) chunks.push({ text: '[Outro]', duration_ms: outro, positive_styles: secStyles('outro'), negative_styles: ['abrupt ending'], context_adherence: 'high' });
  if (style && !chunks[0].positive_styles.some((x) => x === style)) {
    // user's own words (Korean is allowed; English is recommended) — only when not an artist reference
    const cs = checkStyleText(style);
    if (cs.ok && cs.kind !== 'maybe-artist') chunks[0].positive_styles = [...chunks[0].positive_styles, String(style).slice(0, 120)].slice(0, 30);
  }
  return { chunks };
}

// ───────────────────────── karaoke timings ─────────────────────────
const normTok = (s) => String(s || '').toLowerCase().replace(/[^\p{L}\p{N}]/gu, '');

function planLines(plan) {
  const out = [];
  let t = 0;
  for (const c of plan.chunks || []) {
    const rows = String(c.text || '').split('\n');
    const label = /^\s*\[/.test(rows[0] || '') ? rows.shift() : '';
    const lines = rows.map((r) => r.trim()).filter(Boolean);
    out.push({ startMs: t, endMs: t + (c.duration_ms || 0), label, lines });
    t += c.duration_ms || 0;
  }
  return out;
}

/** Section-accurate, line-approximate timings from the plan (v2.5 enforces chunk durations). */
export function approximateTimings(plan) {
  const lines = [];
  for (const ch of planLines(plan)) {
    if (!ch.lines.length) continue;
    const span = ch.endMs - ch.startMs;
    const lead = Math.min(1200, span * 0.08);
    const w = ch.lines.map((l) => countSyllables(l) + 2);
    const W = w.reduce((a, b) => a + b, 0) || 1;
    let t = ch.startMs + lead;
    ch.lines.forEach((text, i) => {
      const d = ((span - lead * 1.5) * w[i]) / W;
      lines.push({ text, section: ch.label, startMs: Math.round(t), endMs: Math.round(t + d), words: null });
      t += d;
    });
  }
  return lines.length ? { approximate: true, words: [], lines } : undefined;
}

/** Align ElevenLabs word timestamps (sung words) to the user's lyric lines. */
export function alignTimings(plan, wordsTs) {
  const words = (wordsTs || [])
    .filter((w) => w && !/^\s*[[{].*[\]}]\s*$/.test(w.word || ''))
    .map((w) => ({ text: String(w.word || ''), startMs: Number(w.start_ms) || 0, endMs: Number(w.end_ms) || 0, n: normTok(w.word) }))
    .filter((w) => w.n)
    .sort((x, y) => x.startMs - y.startMs);
  if (!words.length) return approximateTimings(plan);
  const lines = [];
  let p = 0;
  const chunks = planLines(plan);
  for (const ch of chunks) {
    for (const text of ch.lines) {
      const target = normTok(text);
      if (!target) continue;
      // skip stray sung words (ad-libs) that end well before this section — only while enough words remain
      while (p < words.length - 1 && words[p].endMs < ch.startMs - 4000 && words.length - p > target.length / 2) p++;
      const taken = [];
      let acc = '';
      // take sung words until their letters cover the line (slight overshoot allowed for sung variations)
      while (p < words.length) {
        const w = words[p];
        if (taken.length) {
          if (acc.length >= target.length) break;
          if (w.startMs > ch.endMs + 2500) break;
          if (acc.length >= target.length * 0.75 && acc.length + w.n.length > target.length * 1.25 + 1) break;
        }
        acc += w.n;
        taken.push(w);
        p++;
      }
      if (!taken.length) continue;
      const toks = text.split(/\s+/).filter((x) => normTok(x));
      const per = toks.length === taken.length
        ? toks.map((tk, i) => ({ text: tk, startMs: taken[i].startMs, endMs: taken[i].endMs }))
        : null;
      lines.push({ text, section: ch.label, startMs: taken[0].startMs, endMs: Math.max(...taken.map((w) => w.endMs)), words: per });
    }
  }
  if (!lines.length) return approximateTimings(plan);
  return { approximate: false, words: words.map(({ n, ...w }) => w), lines };
}

// ───────────────────────── errors ─────────────────────────
export class MusicError extends Error {
  constructor(message, { status = 0, code = 'music-error', detail, suggestion } = {}) {
    super(message);
    this.name = 'MusicError';
    this.status = status;
    this.code = code;
    if (detail) this.detail = detail;
    if (suggestion) this.suggestion = suggestion;
  }
}

/** ElevenLabs error → Korean MusicError (401/402/403/422/429/bad_prompt/bad_composition_plan …). */
export function mapMusicError(status, body, step = 'music') {
  const d = body && typeof body === 'object' ? body.detail : null;
  if (Array.isArray(d)) { // FastAPI validation (422)
    const first = d[0] || {};
    const where = Array.isArray(first.loc) ? first.loc.filter((x) => x !== 'body').join('.') : '';
    return new MusicError(`요청 값이 올바르지 않아요${where ? ` (${where})` : ''}: ${first.msg || ''}`.trim(), { status, code: 'invalid-params', detail: first.msg });
  }
  const S = String((d && typeof d === 'object' && (d.status || d.code || d.type)) || '').toLowerCase();
  const msg = (d && typeof d === 'object' && d.message) || (typeof d === 'string' ? d : '') || '';
  const M = msg.toLowerCase();
  const data = (d && typeof d === 'object' && d.data) || {};
  const E = (m, code, extra = {}) => new MusicError(m, { status, code, detail: msg || undefined, ...extra });
  if (S === 'bad_prompt' || S.includes('bad_prompt')) {
    return E('실제 가수·밴드 이름, 기존 노래 제목이나 가사가 들어 있으면 노래를 만들 수 없어요. 원하는 느낌을 말로 설명해 주세요.', 'bad-prompt',
      { suggestion: data.prompt_suggestion || null });
  }
  if (S === 'bad_composition_plan' || S.includes('composition_plan')) {
    return E('가사나 스타일에 저작권이 있는 내용(기존 노래 가사, 가수 이름 등)이 들어 있는 것 같아요. 직접 쓴 가사로 바꿔 주세요.', 'bad-plan',
      { suggestion: data.composition_plan_suggestion || null });
  }
  if (S === 'invalid_api_key' || status === 401) return E('ElevenLabs API 키가 올바르지 않아요. 설정 → AI 연결에서 키를 다시 확인해 주세요.', 'invalid-key');
  if (S === 'quota_exceeded' || M.includes('quota') || M.includes('credits')) return E('ElevenLabs 크레딧이 부족해요. 노래는 길이에 따라 크레딧이 많이 들어요. 요금제나 남은 크레딧을 확인해 주세요.', 'quota');
  if (S === 'missing_permissions' || M.includes('permission')) {
    const what = step === 'convert' ? 'Voice Changer(음성 변환)' : step === 'separate' ? 'Music(음원 분리)' : 'Music';
    return E(`이 ElevenLabs 키에 ${what} 권한이 없어요. ElevenLabs에서 키 권한을 켜 주세요.`, 'missing-permissions');
  }
  if (status === 402 || S.includes('payment') || S.includes('subscription') || S.includes('paid') || S.includes('free') || M.includes('paid plan') || M.includes('subscription')) {
    return E('노래 만들기(ElevenLabs Music)는 유료 요금제에서만 쓸 수 있어요. ElevenLabs 요금제를 확인해 주세요.', 'payment');
  }
  if (status === 429 || S.includes('concurrent') || S === 'system_busy' || S.includes('rate')) return E('ElevenLabs에 요청이 몰려 있어요(동시 요청 한도). 잠시 후 다시 시도해 주세요.', 'rate-limit');
  if (status === 403) return E('이 계정에서는 이 기능을 쓸 수 없어요(접근 권한 없음).', 'forbidden');
  if (status === 404 || S === 'voice_not_found') return step === 'convert'
    ? E('ElevenLabs에서 이 목소리를 찾을 수 없어요(삭제되었을 수 있어요).', 'voice-not-found')
    : E('ElevenLabs에서 이 기능을 찾을 수 없어요.', 'not-found');
  if (status === 400 || status === 422) return E('ElevenLabs가 요청을 거절했어요' + (msg ? `: ${msg}` : '. 가사 길이나 설정을 바꿔 다시 시도해 주세요.'), 'bad-request');
  if (status >= 500) return E('ElevenLabs 서버에 문제가 있어요. 잠시 후 다시 시도해 주세요.', 'server');
  return E(`ElevenLabs 오류(${status})` + (msg ? `: ${msg}` : ''), `http-${status}`);
}

// ───────────────────────── HTTP ─────────────────────────
let ctx = { getSettings: async () => ({}), getVoice: async () => null, synth: null, engineStatus: null };
async function settings() { return (await ctx.getSettings?.()) || {}; }
const isOnline = () => (typeof navigator === 'undefined' ? true : navigator.onLine !== false);
const abortErr = () => Object.assign(new Error('취소했어요.'), { name: 'AbortError', code: 'aborted' });

async function apiKey() {
  const k = String((await settings()).elevenApiKey || '').trim();
  if (!k) throw new MusicError('ElevenLabs API 키가 없어요. 설정 → AI 연결에서 키를 넣어 주세요.', { code: 'no-key' });
  return k;
}

async function request(path, { method = 'POST', key, json, form, query, signal, step } = {}) {
  if (!isOnline()) throw new MusicError('인터넷에 연결되어 있지 않아요. 노래 만들기는 인터넷이 꼭 필요해요.', { code: 'offline' });
  const url = new URL(API + path);
  if (query) for (const [k, v] of Object.entries(query)) if (v != null) url.searchParams.set(k, String(v));
  const headers = { 'xi-api-key': key };
  let body;
  if (json) { headers['content-type'] = 'application/json'; body = JSON.stringify(json); }
  else if (form) body = form;
  let res;
  try {
    res = await fetch(url, { method, headers, body, signal, credentials: 'omit', mode: 'cors' });
  } catch (e) {
    if (e?.name === 'AbortError') throw abortErr();
    throw new MusicError('ElevenLabs에 연결하지 못했어요. 인터넷 연결을 확인해 주세요. (브라우저가 요청을 막았을 수도 있어요)', { code: 'network' });
  }
  if (!res.ok) {
    let b = null;
    try { b = await res.json(); } catch { /* not json */ }
    throw mapMusicError(res.status, b, step);
  }
  return res;
}

// ───────────────────────── multipart / zip / audio ─────────────────────────
function indexOfBytes(hay, needle, from = 0) {
  outer: for (let i = from; i <= hay.length - needle.length; i++) {
    for (let j = 0; j < needle.length; j++) if (hay[i + j] !== needle[j]) continue outer;
    return i;
  }
  return -1;
}

/** multipart/mixed (compose_detailed) → { json, audio: Blob|null } */
export function parseMultipart(bytes, contentType) {
  const u8 = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
  const m = /boundary=(?:"([^"]+)"|([^;\s]+))/i.exec(contentType || '');
  if (!m) return null;
  const enc = new TextEncoder();
  const dec = new TextDecoder();
  const delim = enc.encode(`--${m[1] || m[2]}`);
  const parts = [];
  let pos = indexOfBytes(u8, delim, 0);
  while (pos >= 0) {
    let start = pos + delim.length;
    if (u8[start] === 45 && u8[start + 1] === 45) break; // closing "--"
    if (u8[start] === 13) start += 2; else if (u8[start] === 10) start += 1;
    const next = indexOfBytes(u8, delim, start);
    let end = next < 0 ? u8.length : next;
    if (u8[end - 1] === 10) end -= 1;
    if (u8[end - 1] === 13) end -= 1;
    const seg = u8.subarray(start, end);
    let hEnd = indexOfBytes(seg, enc.encode('\r\n\r\n'));
    let skip = 4;
    if (hEnd < 0) { hEnd = indexOfBytes(seg, enc.encode('\n\n')); skip = 2; }
    const headerText = hEnd >= 0 ? dec.decode(seg.subarray(0, hEnd)) : '';
    const body = hEnd >= 0 ? seg.subarray(hEnd + skip) : seg;
    const headers = {};
    for (const line of headerText.split(/\r?\n/)) { const i = line.indexOf(':'); if (i > 0) headers[line.slice(0, i).trim().toLowerCase()] = line.slice(i + 1).trim(); }
    parts.push({ headers, body });
    pos = next;
  }
  let json = null, audio = null;
  for (const p of parts) {
    const ct = p.headers['content-type'] || '';
    if (/json/i.test(ct) && !json) { try { json = JSON.parse(dec.decode(p.body)); } catch { /* ignore */ } }
    else if ((/audio|octet-stream/i.test(ct) || /filename=/i.test(p.headers['content-disposition'] || '')) && !audio) {
      audio = new Blob([p.body.slice()], { type: /audio/i.test(ct) ? ct.split(';')[0] : 'audio/mpeg' });
    }
  }
  return { json, audio };
}

/** Minimal ZIP reader (stored + deflate via DecompressionStream) → [{ name, blob }] */
export async function unzip(blob) {
  const u8 = new Uint8Array(await blob.arrayBuffer());
  const dv = new DataView(u8.buffer, u8.byteOffset, u8.byteLength);
  let eocd = -1;
  for (let i = u8.length - 22; i >= Math.max(0, u8.length - 65557); i--) if (dv.getUint32(i, true) === 0x06054b50) { eocd = i; break; }
  if (eocd < 0) throw new MusicError('분리된 음원 파일(ZIP)을 읽지 못했어요.', { code: 'bad-zip' });
  const count = dv.getUint16(eocd + 10, true);
  let off = dv.getUint32(eocd + 16, true);
  const dec = new TextDecoder();
  const out = [];
  for (let n = 0; n < count; n++) {
    if (dv.getUint32(off, true) !== 0x02014b50) break;
    const method = dv.getUint16(off + 10, true);
    const csize = dv.getUint32(off + 20, true);
    const nlen = dv.getUint16(off + 28, true), elen = dv.getUint16(off + 30, true), clen = dv.getUint16(off + 32, true);
    const lho = dv.getUint32(off + 42, true);
    const name = dec.decode(u8.subarray(off + 46, off + 46 + nlen));
    off += 46 + nlen + elen + clen;
    if (name.endsWith('/')) continue;
    const dataStart = lho + 30 + dv.getUint16(lho + 26, true) + dv.getUint16(lho + 28, true);
    const data = u8.slice(dataStart, dataStart + csize);
    let bytes;
    if (method === 0) bytes = data;
    else if (method === 8) {
      if (typeof DecompressionStream === 'undefined') throw new MusicError('이 브라우저는 압축 해제를 지원하지 않아요.', { code: 'no-inflate' });
      const stream = new Blob([data]).stream().pipeThrough(new DecompressionStream('deflate-raw'));
      bytes = new Uint8Array(await new Response(stream).arrayBuffer());
    } else continue;
    const type = /\.mp3$/i.test(name) ? 'audio/mpeg' : /\.wav$/i.test(name) ? 'audio/wav' : 'application/octet-stream';
    out.push({ name, blob: new Blob([bytes], { type }) });
  }
  return out;
}

async function decodeBuffer(blob) {
  const AC = globalThis.OfflineAudioContext || globalThis.webkitOfflineAudioContext;
  if (!AC) throw new MusicError('이 브라우저는 오디오 디코딩을 지원하지 않아요.', { code: 'no-decode' });
  const ab = await blob.arrayBuffer();
  const ac = new AC(2, 1, 44100);
  return new Promise((res, rej) => { const p = ac.decodeAudioData(ab, res, rej); if (p?.then) p.then(res, rej); });
}

function channels(buf) {
  const L = buf.getChannelData(0);
  const R = buf.numberOfChannels > 1 ? buf.getChannelData(1) : L;
  return [L, R];
}
function rms(arrs) {
  let s = 0, n = 0;
  for (const a of arrs) for (let i = 0; i < a.length; i += 4) { s += a[i] * a[i]; n++; }
  return n ? Math.sqrt(s / n) : 0;
}
function linResample(a, from, to) {
  if (from === to) return a;
  const n = Math.round((a.length * to) / from);
  const out = new Float32Array(n);
  const r = from / to;
  for (let i = 0; i < n; i++) { const x = i * r; const k = Math.floor(x); const f = x - k; out[i] = (a[k] || 0) * (1 - f) + (a[k + 1] || 0) * f; }
  return out;
}

/** Stereo 16-bit WAV. */
export function encodeWavStereo(L, R, sr) {
  const n = L.length;
  const buf = new ArrayBuffer(44 + n * 4);
  const v = new DataView(buf);
  const w = (o, s) => { for (let i = 0; i < s.length; i++) v.setUint8(o + i, s.charCodeAt(i)); };
  w(0, 'RIFF'); v.setUint32(4, 36 + n * 4, true); w(8, 'WAVE'); w(12, 'fmt ');
  v.setUint32(16, 16, true); v.setUint16(20, 1, true); v.setUint16(22, 2, true);
  v.setUint32(24, sr, true); v.setUint32(28, sr * 4, true); v.setUint16(32, 4, true); v.setUint16(34, 16, true);
  w(36, 'data'); v.setUint32(40, n * 4, true);
  let o = 44;
  for (let i = 0; i < n; i++) {
    for (const c of [L[i], R[i]]) { const s = c > 1 ? 1 : c < -1 ? -1 : c; v.setInt16(o, s < 0 ? s * 32768 : s * 32767, true); o += 2; }
  }
  return new Blob([buf], { type: 'audio/wav' });
}

/** accompaniment + original vocal stem (for loudness) + converted vocal → stereo WAV */
async function mixStems(accBlob, vocalOrigBlob, vocalNewBlob) {
  const [acc, vo, vn] = await Promise.all([decodeBuffer(accBlob), decodeBuffer(vocalOrigBlob), decodeBuffer(vocalNewBlob)]);
  const sr = acc.sampleRate;
  const [aL, aR] = channels(acc);
  const target = rms(channels(vo));
  let [nL, nR] = channels(vn).map((c) => linResample(c, vn.sampleRate, sr));
  const gain = clamp(target && rms([nL, nR]) ? target / rms([nL, nR]) : 1, 0.5, 2.5);
  const n = aL.length;
  const L = new Float32Array(n), R = new Float32Array(n);
  let peak = 0;
  for (let i = 0; i < n; i++) {
    L[i] = aL[i] + (nL[i] || 0) * gain;
    R[i] = aR[i] + (nR[i] || 0) * gain;
    const p = Math.max(Math.abs(L[i]), Math.abs(R[i]));
    if (p > peak) peak = p;
  }
  if (peak > 0.98) { const k = 0.98 / peak; for (let i = 0; i < n; i++) { L[i] *= k; R[i] *= k; } }
  return { blob: encodeWavStereo(L, R, sr), durationMs: (n / sr) * 1000 };
}

// ───────────────────────── voices ─────────────────────────
/** Can this registered voice sing (experimental voice-changer pipeline)? */
export function voiceEligibility(v) {
  if (!v) return { ok: false, reason: '목소리를 찾을 수 없어요.' };
  if (v.engine !== 'eleven' || !v.data?.voiceId) {
    return { ok: false, reason: '온라인(ElevenLabs)으로 등록한 목소리만 노래할 수 있어요. 이 목소리는 기기 안에서만 쓰는 목소리예요.' };
  }
  const consent = v.consent?.given === true || v.consent === true || v.meta?.consent === true;
  const designed = v.data?.source === 'design';
  if (!consent && !designed) return { ok: false, reason: '본인 목소리이거나 동의를 받았다는 확인이 없는 목소리는 쓸 수 없어요.' };
  return { ok: true, reason: designed ? 'AI로 만든 목소리' : '동의 확인된 내 목소리' };
}

// ───────────────────────── compose ─────────────────────────
const STAGE_LABEL = {
  plan: '곡 구성을 짜는 중…',
  compose: '노래를 만드는 중… (1~3분 걸릴 수 있어요)',
  decode: '마무리하는 중…',
  separate: '보컬과 반주를 나누는 중…',
  convert: '내 목소리로 바꾸는 중…',
  mix: '반주와 합치는 중…',
  done: '완성!',
};
const STAGE_RANGE = { plan: [0, 0.08], compose: [0.08, 0.9], decode: [0.9, 1], separate: [0.55, 0.7], convert: [0.7, 0.88], mix: [0.88, 1] };

function progressTicker(onProgress, voiceMode) {
  let timer = null;
  const range = (stage) => {
    const r = STAGE_RANGE[stage] || [0, 1];
    if (voiceMode && stage === 'compose') return [0.08, 0.55];
    if (voiceMode && stage === 'decode') return [0.98, 1];
    return r;
  };
  return {
    stage(stage, expectedMs = 0) {
      clearInterval(timer);
      const [a, b] = range(stage);
      const t0 = Date.now();
      const emit = () => {
        const f = expectedMs ? 1 - Math.exp(-(Date.now() - t0) / expectedMs) : 0;
        try { onProgress?.({ stage, ratio: a + (b - a) * Math.min(0.97, f), label: STAGE_LABEL[stage] || '' }); } catch { /* ignore */ }
      };
      emit();
      if (expectedMs) timer = setInterval(emit, 400);
    },
    done() { clearInterval(timer); try { onProgress?.({ stage: 'done', ratio: 1, label: STAGE_LABEL.done }); } catch { /* ignore */ } },
    stop() { clearInterval(timer); },
  };
}

async function getPlanFromApi(key, prompt, lengthMs, signal) {
  try {
    const res = await request('/v1/music/plan', { key, signal, json: { prompt, music_length_ms: lengthMs, model_id: MUSIC_MODEL } });
    return await res.json();
  } catch (e) {
    // bad prompt / auth / billing are real answers; anything else → build the plan from local styles
    if (['bad-prompt', 'bad-plan', 'invalid-key', 'quota', 'payment', 'missing-permissions', 'aborted', 'offline'].includes(e.code) || e.name === 'AbortError') throw e;
    console.warn('[music] plan endpoint failed, using local styles:', e.code || e.message);
    return null;
  }
}

async function composeAudio(key, plan, { seed, signal }) {
  const body = { composition_plan: plan, model_id: MUSIC_MODEL, with_timestamps: true };
  if (Number.isInteger(seed)) body.seed = seed;
  try {
    const res = await request('/v1/music/detailed', { key, signal, json: body, query: { output_format: OUTPUT_FORMAT } });
    const ct = res.headers.get('content-type') || '';
    const bytes = new Uint8Array(await res.arrayBuffer());
    if (/multipart/i.test(ct)) {
      const mp = parseMultipart(bytes, ct);
      if (mp?.audio) return { audio: mp.audio, json: mp.json };
    }
    if (/audio/i.test(ct)) return { audio: new Blob([bytes], { type: ct.split(';')[0] }), json: null };
    throw new MusicError('ElevenLabs 응답에서 노래 파일을 찾지 못했어요.', { code: 'bad-response' });
  } catch (e) {
    if (!['not-found', 'bad-response', 'http-405'].includes(e.code)) throw e;
    const { with_timestamps: _w, ...plain } = body;
    const res = await request('/v1/music', { key, signal, json: plain, query: { output_format: OUTPUT_FORMAT } });
    return { audio: new Blob([await res.arrayBuffer()], { type: 'audio/mpeg' }), json: null };
  }
}

async function voiceStep(key, songBlob, voice, ticker, signal) {
  ticker.stage('separate', 40000);
  const f1 = new FormData();
  f1.append('file', songBlob, 'song.mp3');
  f1.append('stem_variation_id', 'two_stems_v1');
  const sep = await request('/v1/music/stem-separation', { key, signal, form: f1, query: { output_format: OUTPUT_FORMAT }, step: 'separate' });
  const files = await unzip(await sep.blob());
  const audio = files.filter((f) => /\.(mp3|wav)$/i.test(f.name));
  const vocal = audio.find((f) => /vocal|voice|vox/i.test(f.name));
  const rest = audio.filter((f) => f !== vocal);
  if (!vocal || !rest.length) throw new MusicError('보컬과 반주를 나누지 못했어요.', { code: 'bad-stems' });
  if (signal?.aborted) throw abortErr();

  ticker.stage('convert', 35000);
  const f2 = new FormData();
  f2.append('audio', vocal.blob, 'vocals.mp3');
  f2.append('model_id', STS_MODEL);
  f2.append('remove_background_noise', 'false');
  f2.append('voice_settings', JSON.stringify({ stability: 0.5, similarity_boost: 0.85, style: 0, use_speaker_boost: true }));
  const conv = await request(`/v1/voice-changer/${encodeURIComponent(voice.data.voiceId)}`, { key, signal, form: f2, query: { output_format: OUTPUT_FORMAT }, step: 'convert' });
  const newVocal = await conv.blob();
  if (signal?.aborted) throw abortErr();

  ticker.stage('mix', 4000);
  let acc = rest[0].blob;
  if (rest.length > 1) {
    // more than one non-vocal stem → sum them first
    const bufs = await Promise.all(rest.map((r) => decodeBuffer(r.blob)));
    const n = Math.max(...bufs.map((b) => b.length));
    const L = new Float32Array(n), R = new Float32Array(n);
    for (const b of bufs) { const [l, r] = channels(b); for (let i = 0; i < l.length; i++) { L[i] += l[i]; R[i] += r[i]; } }
    acc = encodeWavStereo(L, R, bufs[0].sampleRate);
  }
  return mixStems(acc, vocal.blob, newVocal);
}

async function composeEleven(params = {}, { onProgress, signal } = {}) {
  const { title = '', lyrics = '', style = '', genre, mood, tempo, vocal = {}, lengthSec = 60, seed, topic = '' } = params;
  const sections = Array.isArray(lyrics) ? lyrics : parseLyrics(lyrics);
  if (!sections.length) throw new MusicError('가사를 먼저 써 주세요. 직접 쓰거나 ‘AI로 가사 쓰기’를 눌러 보세요.', { code: 'empty-lyrics' });
  const cs = checkStyleText(style);
  if (!cs.ok) throw new MusicError(cs.message, { code: 'artist-name' });
  const key = await apiKey();
  if (!isOnline()) throw new MusicError('인터넷에 연결되어 있지 않아요. 노래 만들기는 인터넷이 꼭 필요해요.', { code: 'offline' });

  let voice = null;
  if (vocal.voiceId) {
    voice = await ctx.getVoice?.(vocal.voiceId);
    const el = voiceEligibility(voice);
    if (!el.ok) throw new MusicError(el.reason, { code: 'voice-not-eligible' });
  }
  const len = clamp(Math.round(Number(lengthSec) || 60), MIN_SEC, MAX_SEC);
  const ticker = progressTicker(onProgress, Boolean(voice));
  try {
    ticker.stage('plan', 6000);
    const prompt = buildPlanPrompt({ style: cs.kind === 'maybe-artist' ? '' : style, genre, mood, tempo, vocal }, voice);
    const apiPlan = await getPlanFromApi(key, prompt, len * 1000, signal);
    const plan = buildCompositionPlan({ sections, lengthSec: len, genre, mood, tempo, vocal, style: cs.kind === 'maybe-artist' ? '' : style }, { planFromApi: apiPlan, voice });
    if (signal?.aborted) throw abortErr();

    ticker.stage('compose', 25000 + len * 450);
    const out = await composeAudio(key, plan, { seed, signal });
    if (signal?.aborted) throw abortErr();

    let blob = out.audio, mimeType = out.audio.type || 'audio/mpeg', durationMs = len * 1000;
    let vocalMode = voice ? 'my-voice' : 'archetype', notice = null, voiceStepInfo = null;
    if (voice) {
      try {
        const mixed = await voiceStep(key, out.audio, voice, ticker, signal);
        blob = mixed.blob; mimeType = 'audio/wav'; durationMs = mixed.durationMs;
        voiceStepInfo = { ok: true, voiceName: voice.name };
      } catch (e) {
        if (e?.name === 'AbortError' || e?.code === 'aborted') throw e;
        vocalMode = 'archetype-fallback';
        voiceStepInfo = { ok: false, code: e.code || 'error', message: e.message };
        notice = (['payment', 'forbidden', 'missing-permissions', 'not-found', 'no-inflate', 'bad-zip', 'bad-stems'].includes(e.code)
          ? '현재 계정(또는 이 브라우저)에서는 ‘내 목소리로 부르기’가 지원되지 않아요. 기본 보컬로 부른 노래를 드려요.'
          : '내 목소리로 바꾸는 단계에서 문제가 생겨 기본 보컬로 부른 노래를 드려요.') + (e.message ? ` (${e.message})` : '');
      }
    }
    ticker.stage('decode', 1500);
    try { const b = await decodeBuffer(blob); durationMs = Math.round(b.duration * 1000); } catch { /* keep estimate */ }
    if (signal?.aborted) throw abortErr();
    const ts = out.json?.words_timestamps || out.json?.json?.words_timestamps || null;
    // voice-changer keeps timing, so the sung-word timestamps stay valid in 'my-voice' mode too
    const lyricsTimings = ts ? alignTimings(plan, ts) : approximateTimings(plan);
    ticker.done();
    return {
      blob, url: URL.createObjectURL(blob), mimeType, durationMs,
      lyricsTimings, sections, plan,
      metadata: out.json?.song_metadata || out.json?.json?.song_metadata || null,
      vocalMode, voiceStep: voiceStepInfo, notice,
      model: MUSIC_MODEL, aiLabel: 'AI 생성 음성·음악', engine: 'eleven',
    };
  } finally { ticker.stop(); }
}

// ───────────────────────── in-app engine (default) ─────────────────────────
let templatesP = null;
async function templates() {
  if (!templatesP) {
    templatesP = fetch(new URL('../../data/templates.json', import.meta.url)).then((r) => (r.ok ? r.json() : { templates: [] })).then((j) => j.templates || []).catch(() => []);
  }
  return templatesP;
}

/** Can this saved voice sing with the in-app engine? (any engine except the device voice; consent must not be denied) */
export function localVoiceEligibility(v) {
  if (!v) return { ok: false, reason: '목소리를 찾을 수 없어요.' };
  if (v.engine === 'device') return { ok: false, reason: '기기 내장 음성은 노래로 만들 수 없어요.' };
  if (v.consent && v.consent.given === false) return { ok: false, reason: '동의 확인이 없는 목소리는 쓸 수 없어요.' };
  if (v.engine === 'eleven' || v.engine === 'eleven-stock') return { ok: true, online: true, reason: 'ElevenLabs 목소리(인터넷 필요)' };
  if (v.engine === 'clone-local') return { ok: true, slow: true, reason: '기기 안 복제 목소리(조금 느려요)' };
  return { ok: true, reason: '기기 안 목소리' };
}

/** vocal param → { voice, spec, gender, f0Hz, label, kind } */
async function resolveLocalVocal(vocal = {}) {
  let presetId = vocal.preset;
  if (!presetId && vocal.archetype) presetId = ARCHETYPE_LOCAL[vocal.archetype]?.preset;
  if (vocal.voiceId) {
    const v = await ctx.getVoice?.(vocal.voiceId);
    const el = localVoiceEligibility(v);
    if (!el.ok) throw new MusicError(el.reason, { code: 'voice-not-eligible' });
    if (el.online && !isOnline()) throw new MusicError('이 목소리는 ElevenLabs 목소리라 인터넷이 필요해요. 기기 안 목소리를 골라 주세요.', { code: 'offline' });
    const gender = v.gender === 'male' ? 'male' : v.age === 'child' ? 'child' : 'female';
    return { voice: { engine: v.engine, id: v.id, ...(v.engine === 'supertonic' ? { style: v.style || v.data?.style, mix: v.mix || v.data?.mix } : {}) }, spec: v.spec, gender, f0Hz: v.qa?.f0Hz || null, label: v.name || '내 목소리', kind: 'my-voice', engine: v.engine };
  }
  const list = await templates();
  const t = list.find((x) => x.id === presetId) || list.find((x) => x.id === 'f-20s-jia') || null;
  if (!t) return { voice: { engine: 'supertonic', style: 'F1' }, spec: {}, gender: 'female', f0Hz: 190, label: '기본 목소리', kind: 'preset', engine: 'supertonic' };
  const gender = t.age === 'child' ? 'child' : t.gender === 'male' ? 'male' : 'female';
  return { voice: t.voice, spec: t.spec, gender, f0Hz: t.qa?.f0Hz || null, label: t.name, presetId: t.id, kind: 'preset', engine: 'supertonic' };
}

function localModelState() {
  const st = ctx.engineStatus?.()?.supertonic?.state;
  return st || 'unknown';
}

async function composeLocal(params = {}, { onProgress, signal, debug = false } = {}) {
  if (typeof ctx.synth !== 'function') throw new MusicError('목소리 엔진을 불러오지 못했어요. 앱을 새로 고쳐 주세요.', { code: 'no-synth' });
  const vocal = await resolveLocalVocal(params.vocal || {});
  if (vocal.engine === 'supertonic' && !['ready', 'unknown'].includes(localModelState())) {
    throw new MusicError('기본 목소리 모델을 먼저 받아 주세요. (설정 → 오프라인 목소리) 한 번 받으면 인터넷 없이 노래를 만들 수 있어요.', { code: 'no-model' });
  }
  const sections0 = Array.isArray(params.lyrics) ? params.lyrics : parseLyrics(params.lyrics || '');
  const { normalizeKo } = await import('./text-ko.js');
  const sing = await import('./sing/index.js');
  const dropped = [];
  const sections = sections0.map((s) => ({ ...s, lines: (s.lines || []).map((l) => {
    const c = sing.cleanLyricLine(normalizeKo(l));
    if (c.dropped) dropped.push(...(normalizeKo(l).match(/[^\s가-힣,.!?~…·'"“”‘’()\-–—:;]+/g) || []));
    return c.text;
  }).filter(Boolean) })).filter((s) => s.lines.length);
  if (!sections.length) throw new MusicError('노래로 부를 한글 가사를 써 주세요. (영어·기호는 부르지 않아요)', { code: 'empty-lyrics' });
  const genre = sing.styleOf(params.genre || ARCHETYPE_LOCAL[params.vocal?.archetype]?.genre || 'ballad');
  const tempoScale = params.tempoScale || ({ slow: 0.88, mid: 1, fast: 1.12 }[params.tempo] ?? 1);
  try {
    const r = await sing.renderSong({
      sections, genre, mood: params.mood, tempoScale, keyShift: clamp(Math.round(params.keyShift || 0), -6, 6), seed: params.seed || 1,
      voice: vocal.voice, spec: vocal.spec, gender: vocal.gender, f0Hz: vocal.f0Hz,
    }, { synth: ctx.synth, onProgress, signal, debug });
    const uniqDropped = [...new Set(dropped)].slice(0, 3).join(', ');
    return {
      ...r, sections, engine: 'local', vocalMode: vocal.kind, vocalLabel: vocal.label, presetId: vocal.presetId || null,
      key: r.song.key, bpm: r.song.bpm, genre, model: 'in-app', aiLabel: 'AI 생성 음성·음악',
      notice: uniqDropped ? `한글이 아닌 부분(${uniqDropped})은 부르지 않았어요.` : null,
    };
  } catch (e) {
    if (e?.name === 'AbortError' || e?.code === 'aborted') throw abortErr();
    if (e instanceof MusicError) throw e;
    if (e?.code === 'BACKEND_MISSING' || e?.code === 'VOICE_NOT_FOUND') throw new MusicError(e.message, { code: 'voice-not-eligible' });
    throw new MusicError(`노래를 만들지 못했어요: ${e?.message || e}`, { code: e?.code || 'local-failed' });
  }
}

/** engine: 'local' (default, offline) | 'eleven' (optional, needs the "온라인 엔진 추가 사용" setting + key + internet) */
async function compose(params = {}, opts = {}) {
  if (params.engine === 'eleven') {
    const s = await settings();
    if (!s.musicOnlineEngine) throw new MusicError('온라인 엔진(ElevenLabs)은 꺼져 있어요. ‘온라인 엔진 추가 사용’을 켜야 쓸 수 있어요.', { code: 'online-disabled' });
    return composeEleven(params, opts);
  }
  return composeLocal(params, opts);
}

// ───────────────────────── public object ─────────────────────────
const api = {
  init(c = {}) { ctx = { ...ctx, ...c }; return api; },
  /** default (in-app) engine status; `online` describes the optional ElevenLabs engine */
  async status() {
    const s = await settings();
    const online = isOnline();
    const hasKey = !!String(s.elevenApiKey || '').trim();
    const m = localModelState();
    const localState = m === 'ready' || m === 'unknown' ? 'ready' : m === 'downloading' ? 'downloading' : 'no-model';
    return {
      engine: 'local', needsInternet: false, label: '인터넷 없이', state: localState, online,
      local: { state: localState, model: 'in-app (Supertonic 3 + TD-PSOLA)' },
      onlineEngine: { enabled: !!s.musicOnlineEngine, needsInternet: true, label: '인터넷 필요', hasKey, state: !s.musicOnlineEngine ? 'disabled' : !online ? 'offline' : !hasKey ? 'no-key' : 'ready', model: MUSIC_MODEL,
        myVoice: { method: 'voice-changer', model: STS_MODEL, experimental: true } },
      hasKey,
    };
  },
  compose,
  localVoiceEligibility,
  async presets() { return templates(); },
  archetypeLocal: ARCHETYPE_LOCAL,
  localGenres: LOCAL_GENRES,
  /** any decodable audio (the song MP3) → stereo 16-bit WAV Blob (for "WAV로 저장") */
  async toWav(blob) {
    if (/wav/i.test(blob?.type || '')) return blob;
    const b = await decodeBuffer(blob);
    const [L, R] = channels(b);
    return encodeWavStereo(L, R, b.sampleRate);
  },
  voiceEligibility,
  checkStyleText,
  parseLyrics,
  lyricsToText,
  estimateFit,
  archetypes: ARCHETYPES,
  genres: GENRES,
  moods: MOODS,
  tempos: TEMPOS,
  limits: { minSec: MIN_SEC, maxSec: MAX_SEC },
  model: MUSIC_MODEL,
};

export default api;
