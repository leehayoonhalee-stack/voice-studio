// llm/rules.js — rule-based offline fallbacks (no model, no network, instant; works on any phone).
// Used when there is no internet AND no on-device model, so no AI feature ever dead-ends.
//   designVoiceRules({ description, count }, { baseVoices, templates }) → { voices:[DesignedVoice] }
//   scriptDraft({ topic, mood, cast, count, continueFrom })              → { cast?, lines, draft:true }
//   lyricsDraft({ topic, mood, genre, lengthSec, title })                → { title, sections, text, draft:true }
//   polishRules({ text })                                                 → { text }
// Drafts are clearly labelled "간단 초안" by ai.js (servedBy.provider === 'rules').

import { guardVoice, finalizeLyrics, lyricsPlanFor, AGES, firstEmoji } from './tasks.js';

// ───────────────────────────── helpers ─────────────────────────────
function hash(s) { let h = 2166136261; for (const c of String(s)) { h ^= c.codePointAt(0); h = Math.imul(h, 16777619); } return h >>> 0; }
function rng(seed) { let x = seed || 1; return () => { x ^= x << 13; x ^= x >>> 17; x ^= x << 5; return ((x >>> 0) % 100000) / 100000; }; }
function pickN(arr, n, rand) { const a = arr.slice(); const out = []; while (a.length && out.length < n) out.push(a.splice(Math.floor(rand() * a.length), 1)[0]); return out; }
const has = (text, words) => words.some((w) => text.includes(w));
/** Korean final-consonant check for particles (은/는, 이/가, 을/를, 와/과, 으로/로). */
export function josa(word, pair) {
  const w = String(word || '').trim();
  const ch = w.charCodeAt(w.length - 1);
  const [withF, noF] = pair.split('/');
  if (ch < 0xac00 || ch > 0xd7a3) return w + noF; // non-Hangul end → assume vowel
  const jong = (ch - 0xac00) % 28;
  if (pair === '으로/로') return w + (jong === 0 || jong === 8 ? '로' : '으로');
  return w + (jong ? withF : noF);
}
/** shorten a topic sentence to a singable/quotable noun phrase */
function shortTopic(topic, max = 10) {
  const t = String(topic || '').replace(/["'“”‘’.!?]/g, '').replace(/\s+/g, ' ').trim();
  if (!t) return '오늘';
  if (t.length <= max) return t;
  const words = t.split(' ');
  // Korean noun phrases end in the head noun ("비 오는 날의 그리움" → "그리움"), so prefer the last word
  const head = words[words.length - 1].replace(/(으로|에서|에게|까지|부터|처럼|이랑|하고|을|를|이|가|은|는|의|에|와|과|도|로)$/, '');
  if (head.length >= 2 && head.length <= max) return head;
  let out = '';
  for (const w of words) { if ((out + ' ' + w).trim().length > max) break; out = (out + ' ' + w).trim(); }
  out = out.replace(/\s*\S*(의|을|를|에|와|과)$/, (m) => (m.trim().length > 1 ? m.replace(/(의|을|를|에|와|과)$/, '') : m));
  return out || t.slice(0, max);
}

// ───────────────────────────── designVoice (keywords → parameters) ─────────────────────────────
const KW = {
  female: ['여자', '여성', '여고생', '여중생', '엄마', '어머니', '할머니', '누나', '언니', '소녀', '아가씨', '딸', '이모', '고모', '숙녀', '아줌마', '여학생', '여왕', '공주', '마녀', '여선생', '아내'],
  male: ['남자', '남성', '남고생', '남중생', '아빠', '아버지', '할아버지', '형', '오빠', '소년', '아저씨', '청년', '아들', '삼촌', '남학생', '왕자', '임금', '남편', '사나이', '총각'],
  neutral: ['중성', '로봇', '인공지능', 'AI', '외계인', '요정', '정령', '기계'],
  child: ['아이', '어린이', '꼬마', '유치원', '초등', '아기', '어린', '키즈', '동생', '여자아이', '남자아이'],
  teen: ['10대', '십대', '중학생', '고등학생', '청소년', '사춘기', '학생', '소년', '소녀', '여고생', '남고생', '여중생', '남중생', '고딩', '중딩'],
  '20s': ['20대', '이십대', '대학생', '청년', '사회초년생', '신입'],
  '30s': ['30대', '삼십대'],
  '40s': ['40대', '사십대', '중년'],
  '50s': ['50대', '오십대', '아저씨', '아줌마', '부장'],
  '60s': ['60대', '70대', '80대', '육십대', '할머니', '할아버지', '노인', '어르신', '노년', '할매', '할배'],
  fast: ['빠른', '빠르', '빨리', '속사포', '급한', '경쾌', '활발', '수다'],
  slow: ['느린', '느릿', '천천히', '여유', '느긋', '나긋'],
  high: ['높은', '가는', '하이톤', '가늘', '앳된'],
  low: ['낮은', '굵은', '중저음', '저음', '묵직', '깊은', '울림'],
  warm: ['따뜻', '포근', '다정', '부드러', '온화', '자상', '상냥', '친절', '편안', '위로'],
  cold: ['차가운', '냉정', '시크', '건조', '무뚝뚝', '딱딱'],
  bright: ['밝은', '명랑', '발랄', '상큼', '경쾌', '맑은', '또렷', '청량', '생기'],
  dark: ['어두운', '침울', '무거운', '음산', '쓸쓸'],
  husky: ['허스키', '거친', '걸걸', '탁한', '쉰', '갈라진'],
  calm: ['차분', '조용', '잔잔', '침착', '점잖', '고요', '안정'],
  energetic: ['씩씩', '활기', '힘찬', '에너지', '신나', '열정', '우렁찬'],
  formal: ['아나운서', '뉴스', '앵커', '안내', '비서', '사무', '공지', '방송', '발표'],
  narrator: ['동화', '낭독', '내레이션', '나레이션', '라디오', 'DJ', '오디오북', '이야기', '해설'],
  robot: ['로봇', '기계음'],
};
// adjective for the name: the earliest trait word in the description wins
const ADJ_STEMS = [
  ['허스키', '허스키한'], ['차분', '차분한'], ['따뜻', '따뜻한'], ['포근', '포근한'], ['다정', '다정한'], ['부드러', '부드러운'],
  ['상냥', '상냥한'], ['명랑', '명랑한'], ['발랄', '발랄한'], ['또렷', '또렷한'], ['맑', '맑은'], ['밝', '밝은'], ['씩씩', '씩씩한'],
  ['활기', '활기찬'], ['귀여', '귀여운'], ['낮', '낮은'], ['굵', '굵은'], ['느긋', '느긋한'], ['느릿', '느긋한'], ['빠르', '경쾌한'],
  ['빠른', '경쾌한'], ['시크', '시크한'], ['점잖', '점잖은'], ['조용', '조용한'], ['잔잔', '잔잔한'], ['우렁', '우렁찬'], ['진지', '진지한'],
  ['카리스마', '카리스마 있는'], ['나긋', '나긋한'], ['친절', '친절한'], ['수줍', '수줍은'], ['장난', '장난스러운'],
];
const ROLES = ['아나운서', '앵커', '선생님', '할머니', '할아버지', '엄마', '아빠', 'DJ', '내레이터', '성우', '상담사', '비서', '안내원', '선장', '탐정', '마법사', '로봇', '요정', '왕자', '공주', '기사', '교수', '의사', '아저씨', '아줌마', '누나', '언니', '형', '오빠', '삼촌', '이모', '소년', '소녀', '꼬마'];
const GENERIC = {
  female: { child: '여자아이', teen: '소녀', '20s': '20대 여성', '30s': '30대 여성', '40s': '40대 여성', '50s': '50대 여성', '60s': '할머니' },
  male: { child: '남자아이', teen: '소년', '20s': '20대 남성', '30s': '30대 남성', '40s': '40대 남성', '50s': '50대 남성', '60s': '할아버지' },
  neutral: { child: '아이', teen: '10대', '20s': '중성 목소리', '30s': '중성 목소리', '40s': '중성 목소리', '50s': '중성 목소리', '60s': '어르신' },
};

/** description → { gender, age, flags } */
export function parseVoiceDescription(description) {
  const t = String(description || '');
  const flags = {};
  for (const k of Object.keys(KW)) flags[k] = has(t, KW[k]);
  // explicit numbers: "7살", "35세", "40대"
  let age = null;
  const yrs = t.match(/(\d{1,2})\s*(살|세)/);
  const dec = t.match(/(\d)0\s*대/);
  if (yrs) { const n = +yrs[1]; age = n <= 12 ? 'child' : n <= 19 ? 'teen' : n >= 60 ? '60s' : `${Math.floor(n / 10)}0s`; }
  else if (dec) { const n = +dec[1]; age = n <= 1 ? 'teen' : n >= 6 ? '60s' : `${n}0s`; }
  else age = ['60s', 'child', 'teen', '50s', '40s', '20s', '30s'].find((a) => flags[a]) || null;
  let gender = flags.neutral && !flags.female && !flags.male ? 'neutral' : flags.female && !flags.male ? 'female' : flags.male && !flags.female ? 'male' : null;
  if (!gender) {
    // role words decide when both/none matched
    if (/할머니|엄마|언니|누나|아줌마|소녀|여자아이/.test(t)) gender = 'female';
    else if (/할아버지|아빠|형|오빠|아저씨|소년|남자아이/.test(t)) gender = 'male';
    else gender = flags.low ? 'male' : 'female';
  }
  if (!age) age = flags.child ? 'child' : flags.formal ? '30s' : flags.narrator ? '40s' : '30s';
  return { gender, age, flags };
}

function nameFor(description, { gender, age, flags }) {
  const role = ROLES.find((r) => description.includes(r));
  let best = null;
  for (const [stem, adj] of ADJ_STEMS) {
    const i = description.indexOf(stem);
    if (i >= 0 && (!best || i < best.i)) best = { i, adj };
  }
  const adj = best?.adj || (gender === 'male' ? '편안한' : '또렷한');
  const noun = role || (flags.narrator ? '이야기꾼' : flags.formal ? '안내 목소리' : GENERIC[gender][age]);
  return `${adj} ${noun}`.slice(0, 20);
}

function emojiFor(description, { gender, age, flags }) {
  if (flags.robot) return '🤖';
  if (/DJ|라디오/.test(description)) return '📻';
  if (/아나운서|앵커|뉴스/.test(description)) return '🎙️';
  if (/동화|이야기|낭독/.test(description)) return '📖';
  if (/요정|마법/.test(description)) return '🧚';
  if (/선생님|교수/.test(description)) return '🧑‍🏫';
  return null; // guardVoice picks an age/gender emoji
}

const AGE_IDX = Object.fromEntries(AGES.map((a, i) => [a, i]));

/** keyword → parameters, grounded on the curated templates (data/templates.json) */
export function designVoiceRules({ description, count = 3, override = null } = {}, { templates = [], baseVoices = null } = {}) {
  const desc = String(description || '').trim();
  const parsed = parseVoiceDescription(desc);
  if (override?.gender) parsed.gender = override.gender;
  if (override?.age) parsed.age = override.age;
  const { gender, age, flags } = parsed;
  const words = desc.split(/[\s,.!?·]+/).filter((w) => w.length >= 2);
  const scored = (templates || []).filter((t) => t?.voice?.engine === 'supertonic').map((t) => {
    let s = 0;
    if (t.gender === gender) s += 4; else if (gender === 'neutral' || t.gender === 'neutral') s += 1; else s -= 4;
    const d = Math.abs((AGE_IDX[t.age] ?? 3) - (AGE_IDX[age] ?? 3));
    s += d === 0 ? 4 : d === 1 ? 1.5 : -d;
    const pace = t.pace || '';
    if (flags.fast && pace === '빠름') s += 1.5;
    if ((flags.slow || flags.calm) && pace === '느릿함') s += 1.5;
    const hay = [t.name, t.description, t.personality, t.nuance, ...(t.tags || [])].join(' ');
    for (const w of words) if (hay.includes(w)) s += 1;
    if (flags.robot && t.spec?.effects?.robot) s += 5;
    return { t, s };
  }).sort((a, b) => b.s - a.s);

  // fallback grounding from base-voices when templates are missing
  const baseFallback = () => {
    const pool = (baseVoices?.voices || []).filter((v) => gender === 'neutral' || v.gender === gender);
    const best = pool.find((v) => (v.suggestedAges || []).includes(age)) || pool[0];
    const id = best?.id || (gender === 'male' ? 'M4' : 'F1');
    return { voice: { engine: 'supertonic', style: id }, spec: { speed: 1, pitch: 0, effects: {} } };
  };
  const bases = scored.length ? scored.slice(0, Math.max(2, count)).map((x) => x.t) : [baseFallback()];

  const deltas = (variant) => {
    let speed = 0; let pitch = 0; let warmth = 0; let brightness = 0;
    if (flags.fast || flags.energetic) speed += 0.06;
    if (flags.slow || flags.calm) speed -= 0.06;
    if (flags.high) pitch += 0.5;
    if (flags.low) pitch -= 1;
    if (flags.warm) warmth += 2;
    if (flags.cold) warmth -= 1;
    if (flags.bright) brightness += 1;
    if (flags.dark || flags.husky) brightness -= 1;
    if (flags.husky) warmth -= 0.5;
    if (variant === 1) { warmth += 1; speed -= 0.03; } // 부드러운
    if (variant === 2) { brightness += 0.5; speed += 0.02; } // 또렷한
    return { speed, pitch, warmth, brightness };
  };
  const suffix = ['', ' · 부드럽게', ' · 또렷하게'];
  const baseName = override?.name || nameFor(desc, parsed);
  const emoji = (firstEmoji(override?.emoji) || null) || emojiFor(desc, parsed);
  const voices = [];
  for (let i = 0; i < count; i++) {
    const b = bases[i === 2 ? 0 : Math.min(i, bases.length - 1)];
    const d = deltas(i);
    const mix = b.voice.mix || { [b.voice.style]: 1 };
    let styles = Object.entries(mix).map(([id, weight]) => ({ id, weight }));
    // husky → lean on the roughest base voices
    if (flags.husky) styles.push(gender === 'female' ? { id: 'F5', weight: 0.3 } : { id: 'M2', weight: 0.35 });
    const sp = b.spec || {};
    const fx = sp.effects || {};
    const v = guardVoice({
      name: baseName + suffix[i],
      emoji,
      persona: override?.persona || desc.slice(0, 120),
      description: `${desc.slice(0, 80)}${desc.length > 80 ? '…' : ''} — 설명 키워드로 고른 기본 설정이에요.`,
      gender, age, styles,
      speed: (sp.speed ?? 1) + d.speed,
      pitch: (sp.pitch ?? 0) + d.pitch,
      warmth: (fx.warmth ?? 0) + d.warmth,
      brightness: (fx.brightness ?? 0) + d.brightness,
    }, i);
    if (flags.robot) v.spec.effects.robot = true;
    v.basedOn = b.id || null; // template id used as the starting point
    voices.push(v);
  }
  return { voices, parsed };
}

// ───────────────────────────── script draft ─────────────────────────────
const MOODS = {
  bright: ['밝', '유쾌', '신나', '즐거', '코믹', '웃긴', '웃기', '재미', '활기', '명랑'],
  calm: ['차분', '잔잔', '따뜻', '감성', '힐링', '포근', '편안'],
  serious: ['진지', '긴장', '미스터리', '공포', '무서', '스릴', '심각'],
  sad: ['슬픈', '슬프', '이별', '그리움', '눈물', '쓸쓸', '아련'],
  romantic: ['설렘', '설레', '로맨틱', '사랑', '고백', '연애'],
};
function moodOf(mood, topic) {
  const t = `${mood || ''} ${topic || ''}`;
  return Object.keys(MOODS).find((k) => has(t, MOODS[k])) || 'bright';
}
const SCRIPT_POOL = {
  bright: {
    open: ['있잖아, {t} 얘기 들었어?', '오늘 {t} 생각만 하면 웃음이 나와.', '드디어 {t} 이야기를 할 때가 왔어!'],
    mid: ['정말? 나도 궁금했어. 얼른 말해 봐.', '와, 그거 진짜 재밌겠다!', '그럼 우리 같이 해 보는 거 어때?', '나는 처음에 좀 걱정했는데, 생각보다 괜찮더라.', '맞아, 그 부분이 제일 신났어.', '그다음엔 어떻게 됐어?', '하하, 상상만 해도 웃겨.', '좋아, 그럼 바로 시작하자!', '나도 하나 알려 줄게. 이건 비밀이야.', '오, 그거 좋은 생각인데?'],
    close: ['역시 {t} 이야기는 언제 해도 즐거워.', '다음에 또 이렇게 얘기하자!', '오늘 정말 재밌었어. 고마워!'],
  },
  calm: {
    open: ['오늘은 {t} 이야기를 천천히 해 볼까요.', '{t} 하면 떠오르는 기억이 하나 있어요.', '창밖을 보니 {t} 생각이 나네요.'],
    mid: ['좋아요. 천천히 들려주세요.', '그 이야기를 들으니 마음이 편안해져요.', '저도 비슷한 기억이 있어요.', '그때 어떤 기분이었어요?', '조용히 생각해 보면, 참 소중한 순간이었죠.', '맞아요. 서두를 필요는 없어요.', '고마워요. 이렇게 이야기 나눌 수 있어서.', '그럼 우리, 차 한잔하면서 계속 얘기해요.', '그 말이 오래 마음에 남을 것 같아요.', '듣고 있으니 저도 그곳에 있는 것 같아요.'],
    close: ['오늘 나눈 {t} 이야기, 오래 기억할게요.', '편안한 시간이었어요. 또 만나요.', '천천히, 오늘도 수고 많았어요.'],
  },
  serious: {
    open: ['잠깐, {t} 일 말이야. 뭔가 이상하지 않아?', '지금부터 하는 이야기는 꼭 잘 들어야 해. {t} 문제야.', '{t} 소식, 아직 못 들었어?'],
    mid: ['무슨 일인데? 자세히 말해 봐.', '설마, 그럴 리가 없잖아.', '확실한 거야? 증거는 있어?', '조용히 해. 누가 듣고 있을지도 몰라.', '일단 침착하자. 하나씩 따져 보자고.', '그렇다면 시간이 많지 않아.', '나도 뭔가 이상하다고 느꼈어.', '좋아. 내가 먼저 확인해 볼게.', '조심해. 이건 생각보다 위험할 수 있어.', '그래도 우리가 해결해야 해.'],
    close: ['{t} 일은 끝까지 지켜보자.', '오늘은 여기까지. 내일 다시 이야기하자.', '이제야 조금 실마리가 보이는 것 같아.'],
  },
  sad: {
    open: ['요즘 {t} 생각이 자꾸 나.', '{t} 이야기를 꺼내기가 쉽지 않네.', '있잖아, {t} 기억나?'],
    mid: ['응, 나도 가끔 생각해.', '괜찮아. 천천히 말해도 돼.', '그때는 몰랐는데, 지금은 알 것 같아.', '많이 힘들었겠다.', '울어도 괜찮아. 내가 옆에 있을게.', '시간이 지나면 조금은 나아질 거야.', '그래도 그 시간이 있어서 다행이야.', '고마워. 들어 줘서.', '나도 그 마음 알아.', '언젠가 웃으면서 이야기할 날이 올 거야.'],
    close: ['{t} 기억은 소중히 간직하자.', '오늘 이야기해서 마음이 조금 가벼워졌어.', '고마워. 너라서 다행이야.'],
  },
  romantic: {
    open: ['저기, {t} 얘기 좀 해도 될까?', '오늘따라 {t} 생각이 나서 연락했어.', '{t} 하니까 네 생각이 나더라.'],
    mid: ['응, 무슨 얘기인데? 왠지 떨린다.', '사실 나도 같은 생각을 했어.', '진짜? 그 말 듣고 심장이 쿵 했어.', '너랑 있으면 시간이 너무 빨리 가.', '그럼 우리, 이번 주말에 같이 갈래?', '좋아. 기다리고 있을게.', '그 말, 다시 한 번만 해 줘.', '부끄럽지만, 고마워.', '나는 처음 봤을 때부터 알았던 것 같아.', '웃는 모습이 참 예쁘다.'],
    close: ['{t} 덕분에 오늘이 특별해졌어.', '잘 자. 내일 또 보자.', '우리 이야기는 이제 시작이야.'],
  },
};
// topic-bearing middle lines ({k} = the most concrete noun in the topic, e.g. "우산")
const TOPIC_MID = {
  bright: ['{k} 얘기가 나와서 말인데, 나 진짜 웃긴 일 있었어.', '{k} 생각만 해도 벌써 신난다!', '맞다, {k} 얘기 아직 안 끝났지?'],
  calm: ['{k} 생각을 하면 마음이 조금 따뜻해져요.', '그날의 {k}, 아직도 또렷하게 기억나요.', '{k} 이야기를 하니까 그때 공기까지 떠올라요.'],
  serious: ['{k} 쪽은 내가 다시 확인해 볼게.', '{k} 말이야, 그냥 넘길 일이 아니야.', '아무래도 {k}에 단서가 있는 것 같아.'],
  sad: ['{k} 보면 아직도 그때가 생각나.', '그 {k} 얘기는 아직 조금 아파.', '{k} 하나에 이렇게 마음이 흔들릴 줄 몰랐어.'],
  romantic: ['{k} 생각하면 자꾸 네 얼굴이 떠올라.', '그날의 {k}, 나는 아직 기억해.', '{k} 덕분에 우리가 이렇게 가까워졌네.'],
};
/** topic → phrase usable as "{t} 이야기" (keeps the whole topic when it is short enough) */
function scriptTopic(topic, max = 24) {
  const t = String(topic || '').replace(/["'“”‘’.!?]/g, '').replace(/\s+/g, ' ').trim();
  if (!t) return '오늘';
  if (t.length <= max) return t;
  let out = '';
  for (const w of t.split(' ')) { if ((out + ' ' + w).trim().length > max) break; out = (out + ' ' + w).trim(); }
  return out || t.slice(0, max);
}
const MODIFIER_END = /(는|은|된|한|던|린|진|른|운|란|난|간|온|본|낸|든|쁜|픈|큰|긴|게|며|고|서|하게)$/;
const NOT_NOUN_WORD = new Set(['같이', '함께', '너무', '정말', '아주', '조금', '그냥', '오늘', '우리', '나의', '너의']);
/** most concrete noun-like word in the topic ("비 오는 날 우산을 같이 쓰게 된 두 친구" → "우산") */
function topicKeyword(topic) {
  const words = String(topic || '').replace(/[^\p{L}\p{N}\s]/gu, ' ').split(/\s+/).filter(Boolean);
  const cands = [];
  for (const w of words) {
    const m = w.match(/^(.+?)(을|를|에서|에게|으로|까지|부터|처럼|이랑|은|는|의|와|과|도)$/);
    const base = m && m[1].length >= 2 ? m[1] : w;
    if (base.length < 2 || NOT_NOUN_WORD.has(base)) continue;
    if (!m && w.length >= 3 && MODIFIER_END.test(w)) continue; // 잃어버린, 반짝이는 …
    if (!m && w.length === 2 && /(는|된|한|던|게|고|서)$/.test(w)) continue; // 오는, 쓰게 …
    cands.push({ base, obj: !!m && /^(을|를)$/.test(m[2]) });
  }
  return (cands.find((c) => c.obj) || cands[0] || {}).base || '';
}
const DEFAULT_CAST = [
  { name: '하늘', gender: 'female', age: '20s', persona: '밝고 호기심 많은 성격, 말이 조금 빠름' },
  { name: '준호', gender: 'male', age: '30s', persona: '차분하고 다정한 성격, 또박또박 말함' },
];

export function scriptDraft({ topic, mood, cast, count, continueFrom } = {}) {
  const n = Math.max(2, Math.min(60, Math.round(Number(count) || 8)));
  const t = scriptTopic(topic);
  const k = topicKeyword(topic);
  const m = moodOf(mood, topic);
  const pool = SCRIPT_POOL[m];
  const rand = rng(hash(`${topic}|${mood}|${n}|${(continueFrom || []).length}`));
  const given = (Array.isArray(cast) ? cast : []).filter((c) => c && String(c.name || '').trim());
  const people = given.length ? given.map((c) => String(c.name).trim()) : DEFAULT_CAST.map((c) => c.name);
  const fill = (s) => s.replace(/\{t\}/g, t).replace(/\{k\}/g, k || t).replace(/(일|문제|소식) \1/g, '$1');
  const cont = (Array.isArray(continueFrom) ? continueFrom : []).length > 0;
  const lines = [];
  const mids = pickN(pool.mid, pool.mid.length, rand);
  // weave the topic through the middle: a topic line every ~4 lines, starting at the 2nd middle line
  if (topic && String(topic).trim()) {
    const tl = pickN(TOPIC_MID[m], TOPIC_MID[m].length, rand);
    tl.forEach((line, j) => mids.splice(Math.min(mids.length, 1 + j * 4), 0, line));
  }
  for (let i = 0; i < n; i++) {
    let text;
    if (i === 0 && !cont) text = fill(pool.open[Math.floor(rand() * pool.open.length)]);
    else if (i === n - 1 && n >= 3) text = fill(pool.close[Math.floor(rand() * pool.close.length)]);
    else text = fill(mids[(i - (cont ? 0 : 1) + mids.length) % mids.length]);
    lines.push({ castName: people[i % people.length], text });
  }
  const out = { lines, draft: true };
  if (!given.length) out.cast = DEFAULT_CAST.map((c) => ({ ...c }));
  return out;
}

// ───────────────────────────── lyrics draft ─────────────────────────────
function genreOf(genre, mood) {
  const g = `${genre || ''} ${mood || ''}`;
  if (has(g, ['동요', '어린이', '키즈'])) return 'kids';
  if (has(g, ['힙합', '랩', 'hiphop', 'rap'])) return 'hiphop';
  if (has(g, ['트로트'])) return 'trot';
  if (has(g, ['록', '락', 'rock', '밴드'])) return 'rock';
  if (has(g, ['댄스', '팝', 'pop', 'EDM', '신나'])) return 'dance';
  if (has(g, ['발라드', '슬픈', '이별', '감성', '잔잔'])) return 'ballad';
  return 'pop';
}
const LYRIC_POOL = {
  ballad: {
    verse: ['조용히 내리는 저녁 빛에', '{t} 너를 떠올려', '아무 말 없이 걷던 길에', '아직 남은 너의 온기', '창가에 기대어 앉아', '지난 계절을 세어 봐', '바람이 불어올 때면', '네 목소리가 들려'],
    pre: ['괜찮다고 말했지만', '마음은 아직 그 자리에'],
    chorus: ['{t}, 내 마음속에', '오래도록 머물러 줘', '{t}, 다시 부르면', '그때처럼 웃어 줘'],
    bridge: ['시간이 흘러가도', '잊지 않을게', '이 노래가 닿기를', '너에게로'],
  },
  dance: {
    verse: ['눈을 뜨면 시작되는 하루', '{t} 생각에 두근두근', '발끝부터 리듬을 타', '오늘은 멈추지 마', '반짝이는 거리 위로', '우리 함께 달려가', '음악 소리 커져 가면', '모든 걱정 날려 버려'],
    pre: ['하나 둘 셋 손을 들어', '지금 이 순간 시작해'],
    chorus: ['{t}, 오늘 밤 다 같이', '신나게 춤을 춰', '{t}, 멈추지 말고', '빛나게 노래해'],
    bridge: ['더 높이 더 크게', '소리 질러 봐', '우리가 주인공', '바로 지금이야'],
  },
  kids: {
    verse: ['아침 해가 방긋 웃어요', '{t} 만나러 가요', '깡충깡충 뛰어가면', '나비도 따라와요', '친구들과 손을 잡고', '노래하며 걸어가요', '하늘 높이 구름 위로', '꿈이 둥실 떠가요'],
    pre: ['랄랄라 노래해요', '다 같이 불러요'],
    chorus: ['{t}, 정말 좋아요', '우리 모두 함께해요', '{t}, 신나는 하루', '웃음꽃이 피어요'],
    bridge: ['짝짝짝 손뼉 치고', '쿵쿵쿵 발 구르고', '하나 되어 노래해요', '랄랄라 랄랄라'],
  },
  hiphop: {
    verse: ['새벽 세 시 펜을 들어', '{t} 내 얘길 적어', '남들 말은 신경 안 써', '내 길 위에 발을 뻗어', '넘어져도 다시 일어서', '이 박자 위에 나를 실어', '작은 방 안 시작했지만', '꿈은 크게 키워 왔어'],
    pre: ['볼륨을 높여 봐', '이제 내 차례야'],
    chorus: ['{t}, 내가 걸어온 길', '누구도 못 막아', '{t}, 끝까지 간다', '멈추지 않아'],
    bridge: ['한 번 더 외쳐 봐', '내 이름 기억해', '이 순간 영원히', '여기 서 있어'],
  },
  trot: {
    verse: ['고향 가는 기찻길에', '{t} 실어 보내네', '울긋불긋 꽃이 피면', '그 사람이 생각나네', '한 잔 술에 노래하면', '근심 걱정 사라지네', '세월아 너는 가거라', '내 마음은 청춘이야'],
    pre: ['얼씨구 좋다', '지화자 좋다'],
    chorus: ['{t}, 내 사랑아', '어디서 무얼 하나', '{t}, 다시 만나', '덩실덩실 춤을 추세'],
    bridge: ['인생은 한 번뿐이야', '웃으며 살아 보세', '오늘도 노래하며', '흥겹게 가 보세'],
  },
  rock: {
    verse: ['낡은 기타 줄을 감고', '{t} 향해 소리쳐', '어둠 속을 달려가도', '두렵지 않아 이젠', '부서진 꿈 조각들을', '하나둘 다시 모아', '심장 소리 크게 울려', '세상 끝까지 가'],
    pre: ['더는 숨지 않아', '지금 불을 붙여'],
    chorus: ['{t}, 외쳐 봐 더 크게', '우린 멈추지 않아', '{t}, 끝없이 달려', '하늘을 찢어 봐'],
    bridge: ['넘어져도 괜찮아', '다시 일어서면 돼', '이 노래가 끝나도', '우린 계속 가'],
  },
  pop: {
    verse: ['햇살이 비치는 오후', '{t} 너를 생각해', '평범한 하루 속에서', '특별한 마음이 자라', '작은 설렘을 모아서', '노래로 만들어 볼게', '같은 하늘 아래에서', '우리 같은 꿈을 꿔'],
    pre: ['조금만 더 가까이', '내게 와 줄래'],
    chorus: ['{t}, 너와 나 함께', '빛나는 이 순간', '{t}, 오늘도 우리', '노래를 불러'],
    bridge: ['언젠가 먼 훗날', '오늘을 기억해', '이 멜로디 속에', '우리가 있어'],
  },
};

export function lyricsDraft({ topic, mood, genre, lengthSec, title } = {}) {
  const t = shortTopic(topic || title, 8);
  const g = genreOf(genre, mood);
  const pool = LYRIC_POOL[g];
  const plan = lyricsPlanFor(lengthSec).plan;
  const rand = rng(hash(`${topic}|${genre}|${mood}|${lengthSec}`));
  const fill = (s) => s.replace(/\{t\}/g, t);
  const verses = pickN(pool.verse, pool.verse.length, rand);
  let vi = 0;
  const sections = plan.map(([type, k]) => {
    let lines;
    if (type === 'verse') { lines = []; for (let i = 0; i < k; i++) lines.push(verses[(vi++) % verses.length]); }
    else if (type === 'pre-chorus') lines = pool.pre.slice(0, k);
    else if (type === 'chorus') lines = pool.chorus.slice(0, k);
    else lines = pool.bridge.slice(0, k);
    return { type, lines: lines.map(fill) };
  });
  const out = finalizeLyrics({ title: String(title || '').trim() || `${t}의 노래`, sections });
  out.draft = true;
  return out;
}

// ───────────────────────────── polish ─────────────────────────────
export function polishRules({ text } = {}) {
  const out = String(text || '').split('\n').map((line) => {
    let s = line.replace(/[ \t]+/g, ' ').trim();
    if (!s) return s;
    s = s.replace(/\s+([,.!?…])/g, '$1') // no space before punctuation
      .replace(/([,!?])(?=[가-힣A-Za-z0-9])/g, '$1 ') // space after , ! ?
      .replace(/\.(?=[가-힣])/g, '. ')
      .replace(/([!?])\1+/g, '$1')
      .replace(/\.{4,}/g, '...')
      .replace(/,{2,}/g, ',');
    if (!/[.!?…~"'”’)\]]$/.test(s)) {
      const last = s.split(/[.!?]\s/).pop(); // the final sentence decides the mark
      const q = /(까|니|나요|가요|죠|래|냐|는데요|을까요|ㄹ까)$/.test(s) || (/(뭐|왜|어디|언제|누구|어떻게|어떤|몇|무슨|얼마)/.test(last) && /(해|돼|야|어|아|지|요)$/.test(s));
      s += q ? '?' : '.';
    }
    return s;
  }).join('\n');
  return { text: out };
}
