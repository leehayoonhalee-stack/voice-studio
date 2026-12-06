// 템플릿·데모 데이터 불러오기와 검색/매칭 도우미
import { normalizeSpec, cloneJson, makeId, AGE_LABEL } from './util.js';

const BASE_STYLES = [
  { style: 'F1', name: '기본 여성 1', gender: 'female', age: '20s', emoji: '👩', color: '#FFE0E9' },
  { style: 'F2', name: '기본 여성 2', gender: 'female', age: '20s', emoji: '👧', color: '#FFE8CC' },
  { style: 'F3', name: '기본 여성 3', gender: 'female', age: '30s', emoji: '👩‍🦰', color: '#FFF3BF' },
  { style: 'F4', name: '기본 여성 4', gender: 'female', age: '30s', emoji: '👩‍🦱', color: '#F3D9FA' },
  { style: 'F5', name: '기본 여성 5', gender: 'female', age: '40s', emoji: '👩‍💼', color: '#E5DBFF' },
  { style: 'M1', name: '기본 남성 1', gender: 'male', age: '20s', emoji: '👨', color: '#D0EBFF' },
  { style: 'M2', name: '기본 남성 2', gender: 'male', age: '20s', emoji: '👦', color: '#C5F6FA' },
  { style: 'M3', name: '기본 남성 3', gender: 'male', age: '30s', emoji: '👨‍🦱', color: '#D3F9D8' },
  { style: 'M4', name: '기본 남성 4', gender: 'male', age: '30s', emoji: '🧔', color: '#E9ECEF' },
  { style: 'M5', name: '기본 남성 5', gender: 'male', age: '40s', emoji: '👨‍💼', color: '#FFF3BF' },
];

export const BASE_STYLE_OPTIONS = BASE_STYLES.map((b) => ({ id: b.style, label: b.name }));

const FALLBACK = {
  categories: [{ id: 'daily', name: '일상 대화', emoji: '💬' }],
  ages: Object.entries(AGE_LABEL).map(([id, name]) => ({ id, name })),
  templates: BASE_STYLES.map((b) => ({
    id: `base-${b.style}`, name: b.name, gender: b.gender, age: b.age, category: 'daily',
    description: 'Supertonic 기본 목소리', tags: ['기본'], sample: '안녕하세요. 목소리 스튜디오입니다.',
    color: b.color, emoji: b.emoji, voice: { engine: 'supertonic', style: b.style }, spec: normalizeSpec({}),
  })),
};

export const data = { categories: [], ages: [], templates: [], demoChats: [], loaded: false, error: null };

async function fetchJson(url) {
  const res = await fetch(url, { cache: 'no-cache' });
  if (!res.ok) throw new Error(`${url} 를 불러오지 못했어요 (${res.status})`);
  return res.json();
}

export async function loadData() {
  try {
    const t = await fetchJson('./data/templates.json');
    data.categories = Array.isArray(t.categories) ? t.categories : FALLBACK.categories;
    data.ages = Array.isArray(t.ages) ? t.ages : FALLBACK.ages;
    data.templates = (Array.isArray(t.templates) ? t.templates : []).filter((x) => x && x.id && x.voice);
    if (!data.templates.length) data.templates = FALLBACK.templates;
  } catch (err) {
    data.error = err;
    Object.assign(data, cloneJson(FALLBACK));
  }
  try {
    const d = await fetchJson('./data/demo-chats.json');
    data.demoChats = Array.isArray(d.chats) ? d.chats : [];
  } catch {
    data.demoChats = [];
  }
  data.loaded = true;
  return data;
}

export const templateById = (id) => data.templates.find((t) => t.id === id) || null;
export const categoryById = (id) => data.categories.find((c) => c.id === id) || null;
export const ageName = (id) => data.ages.find((a) => a.id === id)?.name || AGE_LABEL[id] || '';

export function filterTemplates({ q = '', gender = 'all', age = 'all', category = 'all' } = {}) {
  const query = q.trim().toLowerCase();
  return data.templates.filter((t) => {
    if (gender !== 'all' && t.gender !== gender) return false;
    if (age !== 'all' && t.age !== age) return false;
    if (category !== 'all' && t.category !== category) return false;
    if (!query) return true;
    const hay = [t.name, t.description, t.personality, t.nuance, t.pace, ...(t.tags || []), categoryById(t.category)?.name, ageName(t.age)]
      .join(' ').toLowerCase();
    return query.split(/\s+/).every((word) => hay.includes(word));
  });
}

/** 템플릿 이름의 마지막 낱말(대개 인물 이름)을 출연진 이름으로 */
export function shortName(tpl) {
  const parts = String(tpl?.name || '').trim().split(/\s+/);
  return parts[parts.length - 1] || '새 인물';
}

/** AI·붙여넣기용: 나이를 템플릿 나이대 id 로 */
export function ageBucket(age) {
  if (age === undefined || age === null || age === '') return null;
  const s = String(age).toLowerCase();
  if (data.ages.some((a) => a.id === s)) return s;
  if (/child|kid|어린|아이|꼬마/.test(s)) return 'child';
  if (/teen|청소년|10대/.test(s)) return 'teen';
  const n = parseInt(s, 10);
  if (!Number.isFinite(n)) return null;
  if (n < 13) return 'child';
  if (n < 20) return 'teen';
  if (n >= 60) return '60s';
  return `${Math.floor(n / 10) * 10}s`;
}

export function normGender(g) {
  const s = String(g || '').toLowerCase();
  if (/^(f|female|woman|girl|여)/.test(s) || s.includes('여성') || s.includes('여자')) return 'female';
  if (/^(m|male|man|boy|남)/.test(s) || s.includes('남성') || s.includes('남자')) return 'male';
  return s ? 'neutral' : null;
}

const NAME_HINTS = [
  [/할머니|할매|외할머니/, 'female', '60s'], [/할아버지|할배/, 'male', '60s'],
  [/엄마|어머니|이모|고모|아줌마/, 'female', '40s'], [/아빠|아버지|삼촌|아저씨/, 'male', '40s'],
  [/누나|언니|여자|소녀|공주|여왕/, 'female', '20s'], [/형|오빠|남자|소년|왕자|왕$/, 'male', '20s'],
  [/아기|꼬마|아이|어린이/, null, 'child'], [/선생님|교수/, null, '40s'], [/앵커|아나운서|기자/, null, '30s'],
];

export function guessFromName(name) {
  for (const [re, gender, age] of NAME_HINTS) if (re.test(name)) return { gender, age };
  return { gender: null, age: null };
}

/**
 * 성별/나이대에 맞는 템플릿을 고른다. 이미 쓴 템플릿은 피하고,
 * 일상/동화 카테고리를 먼저 고른다.
 */
export function pickTemplate({ gender = null, age = null, usedIds = [] } = {}) {
  const used = new Set(usedIds);
  const pref = ['daily', 'story', 'narration', 'education', 'ad', 'news'];
  const score = (t) => {
    let s = 0;
    if (gender && t.gender === gender) s += 100;
    else if (gender && t.gender !== gender) s -= 100;
    if (age && t.age === age) s += 50;
    else if (!age && ['20s', '30s', '40s'].includes(t.age)) s += 30;
    const p = pref.indexOf(t.category);
    s += p >= 0 ? (pref.length - p) * 4 : 0;
    if (used.has(t.id)) s -= 70;
    if (t.category === 'fx' || t.category === 'asmr') s -= 30;
    return s;
  };
  let best = null;
  let bestScore = -Infinity;
  for (const t of data.templates) {
    const s = score(t);
    if (s > bestScore) { best = t; bestScore = s; }
  }
  return best;
}

export function castFromTemplate(tpl, name) {
  return {
    id: makeId('p'),
    name: name || shortName(tpl),
    emoji: tpl.emoji || '🙂',
    color: tpl.color || '#E0E7FF',
    templateId: tpl.id,
    voice: cloneJson(tpl.voice),
    spec: normalizeSpec(tpl.spec),
  };
}

/** 내 목소리(CustomVoice) → VoiceRef */
export function voiceRefOf(v) {
  if (!v) return null;
  if (v.engine === 'supertonic' || v.engine === 'mix') {
    const style = v.data?.style || v.voice?.style || 'F1';
    const mix = v.data?.mix || v.voice?.mix;
    return mix && typeof mix === 'object' ? { engine: 'supertonic', style, mix: { ...mix } } : { engine: 'supertonic', style };
  }
  return { engine: v.engine, id: v.id };
}

export const ENGINE_LABEL = {
  supertonic: '기본 음성', 'clone-local': '오프라인 복제', eleven: 'ElevenLabs', 'eleven-stock': 'ElevenLabs', device: '기기 음성', mix: '직접 조합',
};

/** 두 섞기 비율이 같은가(소수 둘째 자리까지) */
function sameMix(a, b) {
  if (!a || !b) return false;
  const ka = Object.keys(a).filter((k) => Number(a[k]) > 0);
  const kb = Object.keys(b).filter((k) => Number(b[k]) > 0);
  if (ka.length !== kb.length) return false;
  return ka.every((k) => Math.abs(Number(a[k]) - Number(b[k] || 0)) < 0.005);
}

/** 섞은 목소리가 어떤 템플릿과 같은지 찾기 */
export function templateForVoice(voice) {
  if (!voice || voice.engine !== 'supertonic' || !voice.mix) return null;
  return data.templates.find((t) => t.voice?.engine === 'supertonic' && t.voice.style === voice.style && sameMix(t.voice.mix, voice.mix)) || null;
}

/** 사람이 읽는 목소리 이름(내부 코드 F1 같은 것은 보여 주지 않음).
 *  섞은 목소리는 기본 스타일 이름이 아니라 템플릿 이름, 없으면 '직접 조합' */
export function voiceLabel(voice, person = null) {
  if (person?.templateId) {
    const t = templateById(person.templateId);
    if (t) return t.name;
  }
  if (person?.voiceName) return person.voiceName;
  if (!voice) return '목소리 없음';
  if (voice.engine === 'supertonic') {
    if (voice.mix) return templateForVoice(voice)?.name || '직접 조합';
    const b = BASE_STYLES.find((x) => x.style === voice.style);
    return b ? b.name : '기본 음성';
  }
  return ENGINE_LABEL[voice.engine] || voice.engine;
}

/** 내 목소리(CustomVoice) 종류 이름: 목록·태그용 */
export function myVoiceKind(v) {
  if (!v) return '';
  const d = v.data || {};
  if (d.source === 'lookalike') return '닮은 목소리';
  if (d.source === 'design') return '설명으로 만든 목소리';
  if (v.engine === 'supertonic' || v.engine === 'mix') {
    const t = (d.templateId && templateById(d.templateId)) || templateForVoice(voiceRefOf(v));
    if (t) return `${t.name} 바탕`;
    if (d.mix || v.voice?.mix || v.engine === 'mix') return '직접 조합';
  }
  return ENGINE_LABEL[v.engine] || v.engine;
}
