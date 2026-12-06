// llm/tasks.js — provider-neutral AI tasks (owned by the AI-layer engineer).
// Each task = { kind, system, user, schema, schemaName, maxTokens, effort, finalize(data) → result }.
// Every provider (local / claude / gpt / gemini) runs the SAME task object and returns parsed JSON;
// finalize() cleans and validates it, so results look identical whoever served them.
//
// Kinds: 'script' (대본), 'lyrics' (가사), 'voice' (설명 → 오프라인 목소리 파라미터), 'polish' (TTS용 다듬기).

export const AGES = ['child', 'teen', '20s', '30s', '40s', '50s', '60s'];
export const GENDERS = ['male', 'female', 'neutral'];
export const STYLES = ['F1', 'F2', 'F3', 'F4', 'F5', 'M1', 'M2', 'M3', 'M4', 'M5'];
export const LYRICS_SECTION_TYPES = ['intro', 'verse', 'pre-chorus', 'chorus', 'bridge', 'outro'];
export const LYRICS_KO_LABEL = { intro: '인트로', verse: '절', 'pre-chorus': '프리코러스', chorus: '후렴', bridge: '브릿지', outro: '아웃트로' };

const EMOJI_RE = /[\u{1F300}-\u{1FAFF}\u{2600}-\u{27BF}\u{FE0F}\u{200D}]/gu;
// one emoji (a full grapheme, so ZWJ sequences and skin tones stay whole)
export function firstEmoji(x) {
  const str = String(x || '');
  const segs = typeof Intl !== 'undefined' && Intl.Segmenter ? [...new Intl.Segmenter('ko', { granularity: 'grapheme' }).segment(str)].map((g) => g.segment) : (str.match(EMOJI_RE) || []);
  return segs.find((g) => /\p{Extended_Pictographic}/u.test(g)) || '';
}
const HAN_RE = /[\u3400-\u9FFF\uF900-\uFAFF]+/g; // small models sometimes leak Chinese characters into Korean
const unquote = (s) => String(s || '').replace(/^[\s"'“”‘’「」]+|[\s"'“”‘’「」]+$/g, '');
export const clamp = (v, lo, hi, def) => {
  const n = Number(v);
  return Number.isFinite(n) ? Math.min(hi, Math.max(lo, n)) : def;
};
const str = (s, max = 400) => String(s ?? '').replace(/\s+/g, ' ').trim().slice(0, max);
export const taskError = (message, code, extra = {}) => Object.assign(new Error(message), { code, ...extra });

// ───────────────────────────── script (대본) ─────────────────────────────
export function scriptSchema(proposeCast) {
  const line = {
    type: 'object',
    properties: {
      castName: { type: 'string', description: '말하는 인물 이름 (출연진 이름과 정확히 같게)' },
      text: { type: 'string', description: '소리 내어 읽을 대사 한 줄' },
    },
    required: ['castName', 'text'],
    additionalProperties: false,
  };
  const props = { lines: { type: 'array', items: line } };
  const required = ['lines'];
  if (proposeCast) {
    props.cast = {
      type: 'array',
      items: {
        type: 'object',
        properties: {
          name: { type: 'string' },
          gender: { type: 'string', enum: GENDERS },
          age: { type: 'string', enum: AGES },
          persona: { type: 'string', description: '성격·말투 한두 문장' },
        },
        required: ['name', 'gender', 'age', 'persona'],
        additionalProperties: false,
      },
    };
    required.unshift('cast');
  }
  return { type: 'object', properties: props, required, additionalProperties: false };
}

export const SCRIPT_SYSTEM = [
  '당신은 한국어 오디오 드라마·대화 대본 작가입니다. 결과물은 TTS(음성 합성)로 그대로 읽힙니다.',
  '규칙:',
  '- 실제 사람이 말하듯 자연스러운 구어체 한국어로 씁니다. 인물마다 성격과 말투가 드러나게 합니다.',
  '- 대사(text)에는 소리 내어 읽을 말만 넣습니다. 지문, 괄호 속 행동·감정 설명, 효과음 표기, 이모지, 마크다운, 이름표("민수:")를 넣지 않습니다.',
  '- 한 줄은 짧게(대개 1~2문장, 60자 안팎) 씁니다. 긴 말은 여러 줄로 나눕니다.',
  '- 숫자·단위·기호는 읽는 그대로 한글로 풀어 씁니다(예: 3시 → 세 시, 10% → 십 퍼센트, 2026년 → 이천이십육 년). 영어 약어도 한글 발음으로 씁니다.',
  '- 문장 끝에는 마침표·물음표·느낌표를 붙여 억양이 살아나게 합니다.',
  '- 요청한 줄 수를 정확히 맞춥니다. castName 은 출연진 이름과 글자 하나까지 똑같이 씁니다.',
  '- 폭력·혐오·성적인 내용 없이 누구나 들을 수 있게 씁니다.',
].join('\n');

export function scriptTask({ topic, mood, cast, count, continueFrom } = {}) {
  const n = Math.max(2, Math.min(60, Math.round(Number(count) || 8)));
  const castList = (Array.isArray(cast) ? cast : []).filter((c) => c && String(c.name || '').trim());
  const proposeCast = castList.length === 0;
  const parts = [`주제: ${str(topic, 500) || '자유 주제'}`];
  if (mood) parts.push(`분위기: ${str(mood, 100)}`);
  if (proposeCast) {
    parts.push('출연진: 정해지지 않았어요. 주제에 어울리는 인물 2~4명을 제안해 cast 에 넣어 주세요 ' +
      '(name: 한국어 이름이나 별명, gender: male|female|neutral, age: child|teen|20s|30s|40s|50s|60s, persona: 성격·말투).');
  } else {
    parts.push('출연진(이 이름만 castName 으로 사용):\n' + castList.map((c) => `- ${str(c.name, 40)}${c.persona ? `: ${str(c.persona, 200)}` : ''}`).join('\n'));
  }
  const prev = (Array.isArray(continueFrom) ? continueFrom : []).filter((l) => l && l.text).slice(-40);
  if (prev.length) {
    parts.push('지금까지의 대화(이어서 씁니다. 반복하지 말고 자연스럽게 다음 장면으로 이어 가세요):\n' +
      prev.map((l) => `${l.castName || l.name || '?'}: ${str(l.text, 300)}`).join('\n'));
  }
  parts.push(`대사 ${n}줄을 써 주세요.`);
  const castNames = castList.map((c) => str(c.name, 40));
  return {
    kind: 'script',
    label: '대본',
    system: SCRIPT_SYSTEM,
    user: parts.join('\n\n'),
    schema: scriptSchema(proposeCast),
    // on-device grammar can enforce exact counts (small models otherwise stop early)
    localSchema: withCounts(scriptSchema(proposeCast), { lines: [n, n], cast: [2, 4] }),
    schemaName: 'script',
    maxTokens: 32000,
    localMaxTokens: Math.min(2400, 140 + n * 70 + (proposeCast ? 200 : 0)),
    effort: 'medium',
    // "within the local model's ability": short scenes with little context
    localFit: n <= 16 && prev.length <= 12,
    meta: { proposeCast, count: n, castNames },
    finalize: (data) => finalizeScript(data, { proposeCast, castNames }),
  };
}

const cleanLine = (s) => String(s || '')
  .replace(EMOJI_RE, '')
  .replace(HAN_RE, '')
  .replace(/\([^)]*\)|\[[^\]]*\]|\*[^*]*\*/g, '')
  .replace(/^\s*[^\s:：]{1,12}\s*[:：]\s*/, (m) => (m.length < 14 ? '' : m)) // stray "민수:" name tags
  .replace(/\s+/g, ' ').trim();

/** copy of a schema with minItems/maxItems on top-level array properties (local grammar only) */
export function withCounts(schema, counts) {
  const c = JSON.parse(JSON.stringify(schema));
  for (const [k, [lo, hi]] of Object.entries(counts)) {
    if (c.properties?.[k]?.type === 'array') Object.assign(c.properties[k], { minItems: lo, maxItems: hi });
  }
  return c;
}

export function finalizeScript(data, { proposeCast, castNames = [] } = {}) {
  let lines = (data?.lines || []).map((l) => ({ castName: unquote(str(l?.castName, 40)), text: unquote(cleanLine(l?.text)) })).filter((l) => l.text);
  const out = {};
  if (proposeCast && Array.isArray(data?.cast)) {
    out.cast = data.cast.map((c) => ({
      name: unquote(str(c?.name, 40)),
      gender: GENDERS.includes(c?.gender) ? c.gender : 'neutral',
      age: AGES.includes(c?.age) ? c.age : '30s',
      persona: unquote(str(c?.persona, 300)),
    })).filter((c) => c.name).slice(0, 6);
  }
  if (proposeCast && !(out.cast || []).length) {
    // the model wrote lines but forgot the cast list → derive it from the speakers it used
    const names = [...new Set(lines.map((l) => l.castName).filter(Boolean))].slice(0, 4);
    out.cast = names.map((name) => ({ name, gender: 'neutral', age: '30s', persona: '' }));
  }
  lines = lines.filter((l) => l.castName || lines.length <= 2); // nameless lines are usually leaked keywords
  // keep castName inside the known cast (small local models sometimes drift)
  const known = castNames.length ? castNames : (out.cast || []).map((c) => c.name);
  if (known.length) {
    let i = 0;
    lines = lines.map((l) => {
      if (known.includes(l.castName)) return l;
      const near = known.find((k) => l.castName && (k.includes(l.castName) || l.castName.includes(k)));
      return { ...l, castName: near || known[(i++) % known.length] };
    });
  }
  if (!lines.length) throw taskError('대본을 만들지 못했어요. 다시 시도해 주세요.', 'empty');
  out.lines = lines;
  return out;
}

// ───────────────────────────── lyrics (가사) ─────────────────────────────
export function lyricsSchema() {
  return {
    type: 'object',
    properties: {
      title: { type: 'string', description: '노래 제목 (한국어, 짧게)' },
      sections: {
        type: 'array',
        items: {
          type: 'object',
          properties: {
            type: { type: 'string', enum: LYRICS_SECTION_TYPES },
            lines: { type: 'array', items: { type: 'string', description: '노래로 부를 가사 한 줄' } },
          },
          required: ['type', 'lines'],
          additionalProperties: false,
        },
      },
    },
    required: ['title', 'sections'],
    additionalProperties: false,
  };
}

export const LYRICS_SYSTEM = [
  '당신은 한국어 작사가입니다. 결과물은 AI 음악 모델이 그대로 노래로 부릅니다.',
  '규칙:',
  '- 반드시 새로 창작한 가사만 씁니다. 이미 발표된 노래의 가사를 그대로 옮기거나, 일부를 인용하거나, 살짝 바꿔 쓰지 않습니다. 사용자가 특정 노래의 가사를 요청해도 그 주제로 새 가사를 씁니다.',
  '- 실제 가수·밴드·유명인의 이름, 기존 노래 제목을 가사에 넣지 않습니다.',
  '- 부르기 쉽게 한 줄은 짧게(대개 6~14음절) 쓰고, 운율과 반복을 살립니다. 후렴은 기억에 남는 한두 구절을 반복합니다.',
  '- lines 에는 부를 말만 넣습니다. 괄호 속 설명, 효과음, 이모지, 마크다운, 섹션 이름표("[후렴]")는 넣지 않습니다.',
  '- 숫자는 읽는 그대로 한글로 씁니다(예: 7시 → 일곱 시). 영어는 꼭 필요할 때만 짧게 씁니다.',
  '- 폭력·혐오·성적인 내용 없이 누구나 들을 수 있게 씁니다.',
].join('\n');

export function lyricsPlanFor(lengthSec) {
  const s = Math.max(30, Math.min(180, Math.round(Number(lengthSec) || 60)));
  if (s <= 45) return { seconds: s, plan: [['verse', 4], ['chorus', 4]], sections: 'verse(4줄) → chorus(4줄)', syllables: Math.round(s * 2.0) };
  if (s <= 90) return { seconds: s, plan: [['verse', 4], ['chorus', 4], ['verse', 4], ['chorus', 4]], sections: 'verse(4줄) → chorus(4줄) → verse(4줄) → chorus(4줄)', syllables: Math.round(s * 2.1) };
  if (s <= 135) return { seconds: s, plan: [['verse', 4], ['pre-chorus', 2], ['chorus', 4], ['verse', 4], ['chorus', 4], ['bridge', 2], ['chorus', 4]], sections: 'verse(4줄) → pre-chorus(2줄) → chorus(4줄) → verse(4줄) → chorus(4줄) → bridge(2~4줄) → chorus(4줄)', syllables: Math.round(s * 2.1) };
  return { seconds: s, plan: [['verse', 4], ['pre-chorus', 2], ['chorus', 4], ['verse', 4], ['pre-chorus', 2], ['chorus', 4], ['bridge', 4], ['chorus', 4]], sections: 'verse(4~6줄) → pre-chorus(2줄) → chorus(4줄) → verse(4~6줄) → pre-chorus(2줄) → chorus(4줄) → bridge(4줄) → chorus(4줄)', syllables: Math.round(s * 2.1) };
}

export function lyricsTask({ topic, mood, genre, lengthSec, title, style } = {}) {
  const plan = lyricsPlanFor(lengthSec);
  const parts = [`주제: ${str(topic || title, 500) || '자유 주제'}`];
  if (title) parts.push(`제목 아이디어: ${str(title, 80)}`);
  if (genre) parts.push(`장르: ${str(genre, 60)}`);
  if (mood) parts.push(`분위기: ${str(mood, 60)}`);
  if (style) parts.push(`원하는 느낌(참고): ${str(style, 200)}`);
  parts.push(`노래 길이: 약 ${plan.seconds}초`);
  parts.push(`구성: ${plan.sections}`);
  parts.push(`전체 분량은 약 ${plan.syllables}음절 안팎으로 맞춰 주세요(너무 길면 노래 길이에 다 들어가지 않아요).`);
  parts.push('새로 창작한 가사를 써 주세요.');
  return {
    kind: 'lyrics',
    label: '가사',
    system: LYRICS_SYSTEM,
    user: parts.join('\n'),
    schema: lyricsSchema(),
    schemaName: 'lyrics',
    maxTokens: 16000,
    localMaxTokens: Math.min(2000, 200 + plan.syllables * 4),
    effort: 'medium',
    localFit: plan.seconds <= 135,
    meta: { plan },
    finalize: (data) => finalizeLyrics(data),
  };
}

export function finalizeLyrics(data) {
  const clean = (s) => unquote(String(s || '')
    .replace(EMOJI_RE, '')
    .replace(HAN_RE, '')
    .replace(/^\s*\[[^\]]*\]\s*/, '')
    .replace(/\([^)]*\)/g, '')
    .replace(/[*_#`]/g, '')
    .replace(/\s+/g, ' ').trim().slice(0, 200));
  let v = 0;
  const sections = (data?.sections || []).map((s) => {
    const type = LYRICS_SECTION_TYPES.includes(s?.type) ? s.type : 'verse';
    if (type === 'verse') v += 1;
    return { type, label: type === 'verse' ? `${v}${LYRICS_KO_LABEL.verse}` : LYRICS_KO_LABEL[type], lines: (s?.lines || []).map(clean).filter(Boolean).slice(0, 30) };
  }).filter((s) => s.lines.length);
  if (!sections.length) throw taskError('가사를 만들지 못했어요. 다시 시도해 주세요.', 'empty');
  return {
    title: clean(data?.title) || '',
    sections,
    text: sections.map((s) => `[${s.label}]\n${s.lines.join('\n')}`).join('\n\n'),
  };
}

// ─────────────────────── voice (설명 → 오프라인 목소리 파라미터) ───────────────────────
// The LLM chooses a Supertonic style mix + VoiceSpec, grounded on data/base-voices.json.
// finalizeVoice() enforces the casting rules, so even a weak model can't produce a shrill/chipmunk voice.

export function voiceSchema(count) {
  const voice = {
    type: 'object',
    properties: {
      name: { type: 'string', description: '목소리 이름 (한국어, 2~12자, 실존 인물 이름 금지)' },
      emoji: { type: 'string', description: '목소리를 나타내는 이모지 1개' },
      persona: { type: 'string', description: '성격·말투 한 문장' },
      description: { type: 'string', description: '어떤 목소리인지 한 문장' },
      gender: { type: 'string', enum: GENDERS },
      age: { type: 'string', enum: AGES },
      styles: {
        type: 'array',
        description: '섞을 기본 목소리 1~3개와 비율(합이 1이 되게)',
        items: {
          type: 'object',
          properties: { id: { type: 'string', enum: STYLES }, weight: { type: 'number' } },
          required: ['id', 'weight'],
          additionalProperties: false,
        },
      },
      speed: { type: 'number', description: '말 빠르기 0.85~1.15 (1 = 보통)' },
      pitch: { type: 'number', description: '음높이 반음 -2~+2 (아이도 +2까지)' },
      warmth: { type: 'number', description: '따뜻함 -3~+3' },
      brightness: { type: 'number', description: '밝기 -3~+3' },
    },
    required: ['name', 'emoji', 'persona', 'description', 'gender', 'age', 'styles', 'speed', 'pitch', 'warmth', 'brightness'],
    additionalProperties: false,
  };
  return {
    type: 'object',
    properties: { voices: { type: 'array', items: voice, description: `서로 조금씩 다른 후보 ${count}개` } },
    required: ['voices'],
    additionalProperties: false,
  };
}

/** base-voices.json → compact grounding table for the prompt */
export function groundingTable(baseVoices) {
  const list = baseVoices?.voices || [];
  return list.map((v) => `${v.id} | ${v.gender === 'female' ? '여' : '남'} | 높이 ${v.pitchLevel} | 음색 ${v.brightness} | 빠르기 ${v.tempo} | ${(v.suggestedTraits || []).join(', ')} | 어울리는 나이 ${(v.suggestedAges || []).join('/')} | 역할 ${(v.suggestedRoles || []).slice(0, 3).join(', ')}`).join('\n');
}

export const VOICE_SYSTEM = [
  '당신은 한국어 성우 캐스팅 디렉터입니다. 사용자가 말로 설명한 목소리를, 이 앱의 오프라인 음성 엔진(기본 목소리 10개를 섞는 방식) 설정값으로 바꿉니다.',
  '규칙:',
  '- styles 에는 아래 표의 기본 목소리 중 1~3개를 고르고 weight(합 1)를 정합니다. 남녀 목소리는 중성적인 목소리를 원할 때만 섞습니다.',
  '- 아이(child) 목소리: F2·F1 을 바탕으로 하되 따뜻한 F3 를 0.2 이상 섞고, pitch 는 +1~+2 만 씁니다(남자아이도 F2 바탕 + pitch +2). brightness 는 0 이하로 둡니다(날카로움 방지).',
  '- 10대: 여 F2/F1 + pitch +1, 남 M1 + pitch +1~+2. 20~40대: pitch 0 근처. 50~60대: 느리게(speed 0.86~0.95), 여 F3/F5, 남 M5/M2/M4.',
  '- pitch 는 -2~+2 반음, speed 는 0.85~1.15, warmth·brightness 는 -3~+3 사이만 씁니다. 날카롭고 높은 목소리를 만들지 않습니다.',
  '- name 은 "다정한 라디오 DJ"처럼 목소리 특징을 담은 짧은 한국어 이름으로 짓고, 실존 인물·연예인·유튜버 이름이나 그 흉내는 쓰지 않습니다.',
  '- 실존 인물(연예인·정치인·유튜버 등)을 따라 해 달라는 요청이면, 그 사람을 흉내 내지 말고 설명된 분위기(예: 낮고 차분한 중년 남성)만 반영합니다.',
].join('\n');

export function voiceTask({ description, count = 3, baseVoices } = {}) {
  const n = Math.max(1, Math.min(4, Math.round(Number(count) || 3)));
  const desc = str(description, 600);
  if (!desc) throw taskError('어떤 목소리를 원하는지 한두 문장으로 적어 주세요.', 'empty-input');
  return {
    kind: 'voice',
    label: '설명으로 목소리 만들기',
    system: `${VOICE_SYSTEM}\n\n기본 목소리 표(id | 성별 | 높이 | 음색 | 빠르기 | 특징 | 나이 | 역할):\n${groundingTable(baseVoices)}`,
    user: `원하는 목소리: ${desc}\n\n서로 조금씩 다른 후보 ${n}개를 만들어 주세요.`,
    schema: voiceSchema(n),
    schemaName: 'voice_design',
    maxTokens: 4000,
    localMaxTokens: 260 * n + 120,
    effort: 'low',
    localFit: true,
    meta: { count: n, description: desc },
    finalize: (data) => finalizeVoices(data, { description: desc, count: n }),
  };
}

const COLORS = {
  female: ['#FFE0E9', '#FFE8D6', '#F3E8FF', '#FFF0D6', '#E8F4FF'],
  male: ['#DCEBFF', '#E3F2E1', '#EDE7F6', '#FFF3D6', '#E0F2F1'],
  neutral: ['#EDE7F6', '#E0F7FA', '#F1F8E9', '#FFF8E1', '#FCE4EC'],
};
const AGE_EMOJI = {
  female: { child: '👧', teen: '👩‍🎓', '20s': '👩', '30s': '👩', '40s': '👩‍💼', '50s': '👩‍🦱', '60s': '👵' },
  male: { child: '👦', teen: '🧑‍🎓', '20s': '👨', '30s': '👨', '40s': '👨‍💼', '50s': '👨‍🦳', '60s': '👴' },
  neutral: { child: '🧒', teen: '🧑', '20s': '🧑', '30s': '🧑', '40s': '🧑', '50s': '🧓', '60s': '🧓' },
};
let seq = 0;
const newId = (p) => `${p}_${Date.now().toString(36)}${(seq++).toString(36)}${Math.random().toString(36).slice(2, 6)}`;

/** Clamp + enforce casting rules on one designed voice. Exported so rules.js / lookalike use the same guard. */
export function guardVoice(v = {}, i = 0) {
  const gender = GENDERS.includes(v.gender) ? v.gender : 'neutral';
  const age = AGES.includes(v.age) ? v.age : '30s';
  // styles → mix (max 3, renormalised)
  let styles = (Array.isArray(v.styles) ? v.styles : Object.entries(v.mix || {}).map(([id, weight]) => ({ id, weight })))
    .map((s) => ({ id: String(s?.id || '').toUpperCase(), weight: clamp(s?.weight, 0, 1, 0) }))
    .filter((s) => STYLES.includes(s.id) && s.weight > 0.01);
  // merge duplicates
  const m = {};
  for (const s of styles) m[s.id] = (m[s.id] || 0) + s.weight;
  styles = Object.entries(m).map(([id, weight]) => ({ id, weight })).sort((a, b) => b.weight - a.weight).slice(0, 3);
  if (!styles.length) styles = [{ id: gender === 'male' ? 'M4' : 'F1', weight: 1 }];
  // gender consistency (only neutral may cross)
  if (gender !== 'neutral' && age !== 'child') {
    const want = gender === 'male' ? 'M' : 'F';
    const same = styles.filter((s) => s.id[0] === want);
    if (same.length) styles = same;
  }
  let pitch = clamp(v.pitch, -2, 2, 0);
  let brightness = clamp(v.brightness, -3, 3, 0);
  let warmth = clamp(v.warmth, -3, 3, 0);
  let speed = clamp(v.speed, 0.85, 1.15, 1);
  if (age === 'child') {
    // children: female base, warm F3 >= 0.2, pitch +1..+2, never bright (anti-shrill)
    styles = styles.filter((s) => s.id[0] === 'F');
    if (!styles.length) styles = [{ id: 'F2', weight: 0.6 }, { id: 'F1', weight: 0.2 }];
    const tot0 = styles.reduce((a, s) => a + s.weight, 0);
    styles = styles.map((s) => ({ ...s, weight: s.weight / tot0 }));
    const f3 = styles.find((s) => s.id === 'F3');
    if (!f3 || f3.weight < 0.2) {
      styles = styles.filter((s) => s.id !== 'F3').slice(0, 2).map((s) => ({ ...s, weight: s.weight * 0.8 }));
      styles.push({ id: 'F3', weight: 0.2 });
    }
    pitch = clamp(pitch, 1, 2, 2);
    brightness = Math.min(0, brightness);
    warmth = Math.max(warmth, 1);
    speed = clamp(speed, 0.88, 1.05, 0.95);
  } else if (age === 'teen') {
    pitch = clamp(pitch, 0, 2, 1);
  } else if (age === '50s' || age === '60s') {
    pitch = clamp(pitch, -2, 0.5, 0);
    speed = Math.min(speed, age === '60s' ? 0.95 : 1.0);
  }
  // F2-heavy mixes are the brightest → never add brightness on top
  const f2 = styles.find((s) => s.id === 'F2');
  if (f2 && f2.weight >= 0.5) brightness = Math.min(brightness, 0);
  const tot = styles.reduce((a, s) => a + s.weight, 0) || 1;
  const mix = {};
  for (const s of styles) mix[s.id] = Math.round((s.weight / tot) * 100) / 100;
  const style = styles[0].id;
  const r1 = (x) => Math.round(x * 10) / 10;
  const r2 = (x) => Math.round(x * 100) / 100;
  const name = str(v.name, 24).replace(EMOJI_RE, '') || '새 목소리';
  const emoji = firstEmoji(v.emoji) || AGE_EMOJI[gender][age];
  return {
    id: v.id || newId('d'),
    name,
    emoji,
    color: v.color || COLORS[gender][i % 5],
    persona: str(v.persona, 200),
    description: str(v.description, 300),
    gender,
    age,
    voice: Object.keys(mix).length > 1 ? { engine: 'supertonic', style, mix } : { engine: 'supertonic', style },
    spec: {
      speed: r2(speed),
      pitch: r1(pitch),
      volume: 1,
      quality: 'normal',
      formant: age === 'child' || Math.abs(pitch) > 1.5, // formant-preserving pitch keeps timbre natural
      effects: { warmth: r1(warmth), brightness: r1(brightness), vibrato: 0, tremolo: 0, reverb: 0, echo: 0, chorus: 0,
        telephone: false, radio: false, robot: v.robot === true, whisper: false, polish: true },
    },
  };
}

export function finalizeVoices(data, { count = 3 } = {}) {
  const voices = (data?.voices || []).slice(0, count).map((v, i) => guardVoice(v, i));
  if (!voices.length) throw taskError('목소리 설정을 만들지 못했어요. 설명을 조금 바꿔 다시 시도해 주세요.', 'empty');
  // de-duplicate names
  const seen = new Set();
  for (const v of voices) {
    let n = v.name; let k = 2;
    while (seen.has(n)) n = `${v.name} ${k++}`;
    v.name = n; seen.add(n);
  }
  return { voices };
}

// Small on-device models are unreliable with raw numbers, so locally we ask only for labels
// (gender/age/pace/traits/name/persona) and ai.js turns them into parameters with the rule table.
export const VOICE_TRAITS = ['차분한', '따뜻한', '다정한', '부드러운', '밝은', '명랑한', '씩씩한', '또렷한', '허스키한', '낮고 굵은', '맑고 높은', '시크한', '진지한', '느긋한', '경쾌한', '귀여운', '로봇 같은'];
export function voiceTraitsTask({ description, count = 3 } = {}) {
  const n = Math.max(1, Math.min(4, Math.round(Number(count) || 3)));
  const desc = str(description, 600);
  if (!desc) throw taskError('어떤 목소리를 원하는지 한두 문장으로 적어 주세요.', 'empty-input');
  const item = {
    type: 'object',
    properties: {
      name: { type: 'string', description: '목소리 이름, 한국어 2~10자 (예: 다정한 라디오 DJ)' },
      emoji: { type: 'string' },
      persona: { type: 'string', description: '성격·말투 한 문장' },
      gender: { type: 'string', enum: GENDERS },
      age: { type: 'string', enum: AGES },
      pace: { type: 'string', enum: ['느림', '보통', '빠름'] },
      traits: { type: 'array', items: { type: 'string', enum: VOICE_TRAITS }, description: '목소리 특징 1~3개' },
    },
    required: ['name', 'emoji', 'persona', 'gender', 'age', 'pace', 'traits'],
    additionalProperties: false,
  };
  return {
    kind: 'voice',
    label: '설명으로 목소리 만들기',
    system: '당신은 한국어 성우 캐스팅 디렉터입니다. 사용자가 설명한 목소리를 읽고 성별·나이대·말 빠르기·특징을 고르고, 짧은 한국어 이름과 성격 한 문장을 붙입니다. 실존 인물 이름은 쓰지 않습니다. 후보들은 서로 조금씩 다르게 만듭니다.',
    user: `원하는 목소리: ${desc}\n\n후보 ${n}개를 만들어 주세요.`,
    schema: { type: 'object', properties: { voices: { type: 'array', items: item } }, required: ['voices'], additionalProperties: false },
    schemaName: 'voice_traits',
    localSchema: { type: 'object', properties: { voices: { type: 'array', items: item, minItems: n, maxItems: n } }, required: ['voices'], additionalProperties: false },
    maxTokens: 1500,
    localMaxTokens: 200 * n + 120,
    effort: 'low',
    localFit: true,
    meta: { count: n, description: desc, traits: true },
    finalize: (data) => ({
      traits: (data?.voices || []).slice(0, n).map((v) => ({
        name: str(v?.name, 20).replace(/[()（）[\]{}<>~+\-\d]/g, '').trim(),
        emoji: String(v?.emoji || ''),
        persona: str(v?.persona, 160),
        gender: GENDERS.includes(v?.gender) ? v.gender : null,
        age: AGES.includes(v?.age) ? v.age : null,
        pace: ['느림', '보통', '빠름'].includes(v?.pace) ? v.pace : '보통',
        traits: (v?.traits || []).filter((t) => VOICE_TRAITS.includes(t)).slice(0, 3),
      })),
    }),
  };
}

// ───────────────────────────── polish (TTS용 다듬기) ─────────────────────────────
export function polishSchema() {
  return { type: 'object', properties: { text: { type: 'string' } }, required: ['text'], additionalProperties: false };
}
export const POLISH_SYSTEM = [
  '당신은 한국어 교정 편집자입니다. 주어진 글을 TTS(음성 합성)가 자연스럽게 읽도록 다듬습니다.',
  '- 띄어쓰기와 문장부호(마침표·쉼표·물음표)만 바로잡고, 너무 긴 문장은 쉼표나 마침표로 나눕니다.',
  '- 내용·어휘·말투·줄 순서는 바꾸지 않습니다. 줄바꿈은 그대로 둡니다. 새 내용을 더하지 않습니다.',
  '- 숫자·영어·기호는 그대로 둡니다(앱이 따로 읽기 변환을 합니다).',
].join('\n');

export function polishTask({ text } = {}) {
  const t = String(text || '').slice(0, 6000);
  if (!t.trim()) throw taskError('다듬을 글이 없어요.', 'empty-input');
  return {
    kind: 'polish',
    label: '문장 다듬기',
    system: POLISH_SYSTEM,
    user: t,
    schema: polishSchema(),
    schemaName: 'polished_text',
    maxTokens: 8000,
    localMaxTokens: Math.min(3000, Math.round(t.length * 1.6) + 64),
    effort: 'low',
    localFit: t.length <= 1200,
    meta: { original: t },
    finalize: (data) => {
      const out = String(data?.text || '').trim();
      if (!out) throw taskError('다듬은 글을 받지 못했어요.', 'empty');
      // guard: a polisher must not rewrite content — reject results that change too much
      const strip = (s) => s.replace(/[\s.,!?…·~"'“”‘’()\-]/g, '');
      const a = strip(t); const b = strip(out);
      const lenRatio = b.length / Math.max(1, a.length);
      if (lenRatio < 0.85 || lenRatio > 1.15) throw taskError('다듬는 중 내용이 너무 많이 바뀌어서 원래 글을 유지했어요.', 'changed-too-much');
      const nl = (x) => x.split('\n').filter((l) => l.trim()).length;
      if (nl(out) !== nl(t)) throw taskError('다듬는 중 줄 나눔이 바뀌어서 원래 글을 유지했어요.', 'changed-too-much');
      return { text: out };
    },
  };
}

export const TASKS = { script: scriptTask, lyrics: lyricsTask, voice: voiceTask, polish: polishTask };

/** Pull a JSON object out of model text (handles ```json fences, leading chatter, <think> blocks). */
export function parseJsonLoose(raw) {
  let s = String(raw || '').replace(/<think>[\s\S]*?<\/think>/g, '').trim();
  const fence = s.match(/```(?:json)?\s*([\s\S]*?)```/);
  if (fence) s = fence[1].trim();
  try { return JSON.parse(s); } catch { /* fall through */ }
  const a = s.indexOf('{'); const b = s.lastIndexOf('}');
  if (a >= 0 && b > a) {
    try { return JSON.parse(s.slice(a, b + 1)); } catch { /* fall through */ }
  }
  throw taskError('AI 응답을 읽지 못했어요. 다시 시도해 주세요.', 'bad-json');
}
