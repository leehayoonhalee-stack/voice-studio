// SPEC.md data contract + casting rules. Run from any directory: node /path/to/data/validate.mjs
// Casting rules (v3): human presets must sound like real people — small pitch only, no heavy effects;
// exactly one of each special voice (alien, robot, gpt, claude, gemini); persona fields required.
// v3.1 ("쨍함" pass): effects.polish (default-on voice polish) allowed; human presets may not boost brightness;
// boys may carry up to 40% M share (pre-puberty voices are androgynous); young teen boys up to 40% F share;
// pitch <= +2 for every human preset (children included) and child F2 share <= 0.6.
// v3.2: spec.prosody (optional engine field) required on human presets, absent on specials; no breath for children.
// v3.3 (real-speech pass): signed style mixes (extrapolation; weights -0.8..2, negatives total >= -0.8, gender rules count
// positive weights only); prosody.clauseMin 12..80; spec.texture {tremor 0..0.4, breathy 0..0.3} only for 60s humans;
// children may use pitch up to +3 (measured on extrapolated child mixes: still below the reference p90 harshness).
// v3.4: human pace labels are checked as an ordering inside each age band (see paceOf below).
import { readFile } from 'node:fs/promises';
import { isDeepStrictEqual } from 'node:util';

const errors = [];
const warnings = [];
const check = (ok, message) => { if (!ok) errors.push(message); };
const warn = (ok, message) => { if (!ok) warnings.push(message); };
const object = v => v !== null && typeof v === 'object' && !Array.isArray(v);
const string = v => typeof v === 'string' && v.trim().length > 0;
const range = (v, min, max) => typeof v === 'number' && Number.isFinite(v) && v >= min && v <= max;
const categories = {
  daily: '일상 대화', narration: '내레이션·다큐', news: '뉴스·아나운서',
  ad: '광고·홍보', story: '동화·오디오북', education: '강의·교육',
  game: '게임·애니 캐릭터', asmr: 'ASMR·명상', fx: '특수 효과',
};
const ages = { child: '어린이', teen: '10대', '20s': '20대', '30s': '30대', '40s': '40대', '50s': '50대', '60s': '60대 이상' };
const styles = ['F1', 'F2', 'F3', 'F4', 'F5', 'M1', 'M2', 'M3', 'M4', 'M5'];
const effectNumbers = ['warmth', 'brightness', 'vibrato', 'tremolo', 'reverb', 'echo', 'chorus'];
const heavyNumbers = ['vibrato', 'tremolo', 'reverb', 'echo', 'chorus'];
const effectFlags = ['telephone', 'radio', 'robot', 'whisper'];
const SPECIALS = ['alien', 'robot', 'gpt', 'claude', 'gemini'];
const PACES = ['느릿함', '보통', '빠름'];
// pace label vs spec.speed. Specials: absolute thresholds. Human presets (v3.4): the label describes the persona's pace
// relative to people of the same age, and spec.speed is fitted per base style to measured real-speech articulation rates
// (Supertonic talks ~10-15% faster than real speakers at speed 1, elderly targets need 0.78-0.85), so the check is an
// ordering inside each age band: every '빠름' preset must be faster than every '느릿함' preset of that age.
const paceOf = speed => (speed <= 0.94 ? '느릿함' : speed >= 1.03 ? '빠름' : '보통');
const paceByAge = {};
const TARGET_PER_CELL = 4;

function keys(value, required, optional, path) {
  if (!object(value)) { check(false, `${path}: expected object`); return false; }
  for (const k of required) check(Object.hasOwn(value, k), `${path}.${k}: missing`);
  for (const k of Object.keys(value)) check([...required, ...optional].includes(k), `${path}.${k}: unexpected key`);
  return true;
}
function array(value, path) {
  check(Array.isArray(value), `${path}: expected array`);
  return Array.isArray(value) ? value : [];
}
function unique(items, path, pattern) {
  const seen = new Set();
  for (const item of items) {
    const id = item?.id;
    check(string(id) && (!pattern || pattern.test(id)), `${path}: invalid id ${id}`);
    check(!seen.has(id), `${path}: duplicate id ${id}`);
    seen.add(id);
  }
}
function textFields(value, fields, path) {
  for (const field of fields) check(string(value[field]), `${path}.${field}: expected nonempty string`);
}
function avatar(value, path) {
  textFields(value, ['name', 'emoji', 'color'], path);
  check(/^#[\da-f]{6}$/i.test(value.color), `${path}.color: expected #RRGGBB`);
}
/** VoiceRef(supertonic) with optional style mix {F1:0.6, F3:0.4}: weights sum 1 (negatives allowed = extrapolation), style = dominant. */
function voice(value, path) {
  if (!keys(value, ['engine', 'style'], ['mix'], path)) return;
  check(value.engine === 'supertonic', `${path}.engine: expected supertonic`);
  check(styles.includes(value.style), `${path}.style: expected F1..F5 or M1..M5`);
  if (value.mix === undefined) return;
  if (!object(value.mix)) { check(false, `${path}.mix: expected object`); return; }
  const entries = Object.entries(value.mix);
  check(entries.length >= 2, `${path}.mix: needs 2+ styles (omit mix for a single style)`);
  for (const [k, w] of entries) {
    check(styles.includes(k), `${path}.mix.${k}: unknown style`);
    check(range(w, 0.02, 2) || range(w, -0.8, -0.02), `${path}.mix.${k}: weight must be 0.02..2 or -0.8..-0.02`);
  }
  const sum = entries.reduce((s, [, w]) => s + (Number(w) || 0), 0);
  check(Math.abs(sum - 1) < 0.01, `${path}.mix: weights must sum to 1 (got ${sum.toFixed(3)})`);
  const neg = entries.reduce((s, [, w]) => s + (w < 0 ? w : 0), 0);
  check(neg >= -0.8 - 1e-9, `${path}.mix: negative weights total ${neg.toFixed(3)} (limit -0.8)`);
  const top = Math.max(...entries.map(([, w]) => w));
  check(value.mix[value.style] === top, `${path}.style: must be the dominant mix style`);
}
const PROSODY_NUM = [['pauseScale', 0.5, 2], ['pauseJitter', 0, 0.3], ['speedJitter', 0, 0.06], ['finalLengthening', 0, 0.15], ['breath', 0, 1], ['clauseMin', 12, 80]];
function prosody(value, path) {
  if (!keys(value, [], [...PROSODY_NUM.map(([k]) => k), 'questionLift', 'phraseChunking'], path)) return;
  for (const [k, min, max] of PROSODY_NUM) if (value[k] !== undefined) check(range(value[k], min, max), `${path}.${k}: expected ${min}..${max}`);
  for (const k of ['questionLift', 'phraseChunking']) if (value[k] !== undefined) check(typeof value[k] === 'boolean', `${path}.${k}: expected boolean`);
}
const mixOf = v => (object(v?.mix) ? v.mix : { [v?.style]: 1 });
function texture(value, path) {
  if (!keys(value, [], ['tremor', 'breathy'], path)) return;
  if (value.tremor !== undefined) check(range(value.tremor, 0, 0.4), `${path}.tremor: expected 0..0.4`);
  if (value.breathy !== undefined) check(range(value.breathy, 0, 0.3), `${path}.breathy: expected 0..0.3`);
}
function spec(value, path) {
  if (!keys(value, ['speed', 'pitch', 'volume', 'quality', 'effects'], ['prosody', 'texture'], path)) return;
  if (value.prosody !== undefined) prosody(value.prosody, `${path}.prosody`);
  if (value.texture !== undefined) texture(value.texture, `${path}.texture`);
  for (const [k, min, max] of [['speed', 0.7, 1.5], ['pitch', -8, 8], ['volume', 0.3, 2]]) {
    check(range(value[k], min, max), `${path}.${k}: expected ${min}..${max}`);
  }
  check(value.quality === 'normal', `${path}.quality: expected normal`);
  if (!keys(value.effects, [...effectNumbers, ...effectFlags], ['polish'], `${path}.effects`)) return;
  if (value.effects.polish !== undefined) check(typeof value.effects.polish === 'boolean', `${path}.effects.polish: expected boolean`);
  for (const k of effectNumbers) {
    const db = ['warmth', 'brightness'].includes(k);
    check(range(value.effects[k], db ? -6 : 0, db ? 8 : 1), `${path}.effects.${k}: out of range`);
  }
  for (const k of effectFlags) check(typeof value.effects[k] === 'boolean', `${path}.effects.${k}: expected boolean`);
}
async function load(name) {
  try { return JSON.parse(await readFile(new URL(name, import.meta.url), 'utf8')); }
  catch (error) { check(false, `${name}: ${error.message}`); return {}; }
}
const [data, demos] = await Promise.all([load('templates.json'), load('demo-chats.json')]);
keys(data, ['version', 'categories', 'ages', 'templates'], [], 'templates.json');
check(Number.isInteger(data.version) && data.version >= 3, 'version: expected integer >= 3 (casting v3)');
for (const [field, expected] of [['categories', categories], ['ages', ages]]) {
  const rows = array(data[field], field);
  unique(rows, field);
  check(rows.length === Object.keys(expected).length, `${field}: incorrect count`);
  for (const row of rows) {
    if (!keys(row, field === 'categories' ? ['id', 'name', 'emoji'] : ['id', 'name'], [], field)) continue;
    check(Object.hasOwn(expected, row.id) && row.name === expected[row.id], `${field}.${row.id}: unknown id or incorrect Korean name`);
    if (field === 'categories') check(string(row.emoji), `${field}.${row.id}: missing emoji`);
  }
}
const templates = array(data.templates, 'templates');
unique(templates, 'templates');
const byId = new Map();
const specialCount = Object.fromEntries(SPECIALS.map(s => [s, 0]));
const names = new Set(), samples = new Set();
const REQUIRED = ['id', 'name', 'gender', 'age', 'category', 'description', 'personality', 'nuance', 'pace', 'tags', 'sample', 'color', 'emoji', 'voice', 'spec'];
for (const t of templates) {
  if (!keys(t, REQUIRED, ['special', 'qa'], 'template')) continue;
  const p = `template ${t.id}`;
  byId.set(t.id, t);
  avatar(t, p);
  textFields(t, ['description', 'personality', 'nuance', 'sample'], p);
  check(!names.has(t.name), `${p}: duplicate name ${t.name}`); names.add(t.name);
  check(!samples.has(t.sample), `${p}: duplicate sample line`); samples.add(t.sample);
  check(['male', 'female', 'neutral'].includes(t.gender), `${p}: invalid gender`);
  check(Object.hasOwn(ages, t.age), `${p}: invalid age`);
  check(Object.hasOwn(categories, t.category), `${p}: invalid category`);
  check(array(t.tags, `${p}.tags`).length > 0 && t.tags.every(string), `${p}: invalid tags`);
  voice(t.voice, `${p}.voice`);
  spec(t.spec, `${p}.spec`);
  check(PACES.includes(t.pace), `${p}.pace: expected 느릿함/보통/빠름`);
  if (range(t.spec?.speed, 0.7, 1.5)) {
    if (t.special) check(t.pace === paceOf(t.spec.speed), `${p}.pace: '${t.pace}' does not match speed ${t.spec.speed} (expected ${paceOf(t.spec.speed)})`);
    else (paceByAge[t.age] ||= []).push([t.pace, t.spec.speed, t.id]);
  }
  if (t.qa !== undefined) check(object(t.qa), `${p}.qa: expected object`);
  const mix = mixOf(t.voice);
  const fx = t.spec?.effects || {};
  if (t.special !== undefined || t.gender === 'neutral' || t.category === 'fx') {
    // special voices: exactly one of each, effects allowed
    check(SPECIALS.includes(t.special), `${p}: special must be one of ${SPECIALS.join('/')}`);
    check(t.gender === 'neutral' && t.category === 'fx', `${p}: special voices use gender neutral + category fx`);
    if (SPECIALS.includes(t.special)) specialCount[t.special]++;
    if (t.special === 'robot') check(fx.robot === true, `${p}: robot special needs effects.robot`);
    check(t.spec?.prosody === undefined, `${p}: special voices keep their stylised delivery (no spec.prosody)`);
    check(t.spec?.texture === undefined, `${p}: special voices carry no age texture`);
    continue;
  }
  // human presets: natural voice only
  // pitch is a resample: +3 raised presence/HF/sibilance by up to 2-5 dB in the 쨍함 measurements -> max +2 for everyone
  const maxPitch = t.age === 'child' ? 3 : 2;
  check(range(t.spec?.pitch, -maxPitch, maxPitch), `${p}: human pitch must be within ±${maxPitch} semitones (formants move with pitch)`);
  check(range(fx.warmth, -3, 3) && range(fx.brightness, -3, 3), `${p}: human warmth/brightness must be within ±3 dB`);
  check(range(fx.brightness, -3, 0), `${p}: human presets must not boost brightness (sounds harsh/쨍함)`);
  warn(fx.polish !== false, `${p}: voice polish is off for a human preset`);
  check(object(t.spec?.prosody), `${p}: human presets need a spec.prosody profile (real-speech timing)`);
  if (t.age === 'child' && object(t.spec?.prosody)) check(!t.spec.prosody.breath, `${p}: breath noise stays off for children`);
  if (t.spec?.texture !== undefined) check(t.age === '60s', `${p}: age texture (tremor/breathy) is for 60s+ presets only`);
  for (const k of heavyNumbers) check(fx[k] === 0, `${p}: human preset must not use ${k}`);
  for (const k of effectFlags) check(fx[k] === false, `${p}: human preset must not use ${k}`);
  // gender rules look at the positive weights (negative weights steer away from a style family, e.g. children away from M)
  const posSum = Object.values(mix).reduce((s, w) => s + (w > 0 ? w : 0), 0);
  const fShare = Object.entries(mix).filter(([k, w]) => k.startsWith('F') && w > 0).reduce((s, [, w]) => s + w, 0) / posSum;
  if (t.gender === 'female') check(fShare === 1 || Math.abs(fShare - 1) < 1e-9, `${p}: female persona must mix F styles only`);
  if (t.gender === 'male' && !['child', 'teen'].includes(t.age)) check(fShare === 0, `${p}: adult male persona must mix M styles only`);
  if (t.gender === 'male' && t.age === 'teen') check(fShare <= 0.4 + 1e-9, `${p}: teen boy may carry at most 40% F share`);
  // pre-puberty boys sound like girls: build them from female-leaning mixes (some M share adds a boyish edge), not pitched-up M voices
  if (t.gender === 'male' && t.age === 'child') check(fShare >= 0.6 - 1e-9, `${p}: boy voice must be F-dominant (F share >= 0.6)`);
  // F2 is the brightest/most presence-heavy base: children keep it at <= 60% and blend warmer F1/F3/F5 (or M) in
  if (t.age === 'child') check((mix.F2 || 0) / posSum <= 0.6 + 1e-9, `${p}: child voice F2 share must be <= 0.6 (harshness)`);
  if (t.age === '60s') check(t.spec?.speed <= 0.95, `${p}: senior voices should be slower (speed <= 0.95)`);
}
for (const [age, rows] of Object.entries(paceByAge)) {
  const fast = rows.filter(r => r[0] === '빠름'), slow = rows.filter(r => r[0] === '느릿함');
  for (const f of fast) for (const sl of slow) check(f[1] > sl[1], `${f[2]} ('빠름', speed ${f[1]}) must be faster than ${sl[2]} ('느릿함', speed ${sl[1]}) in age ${age}`);
}
for (const s of SPECIALS) check(specialCount[s] === 1, `special '${s}': expected exactly 1, found ${specialCount[s]}`);
const coverage = Object.keys(ages).map(age => {
  const row = { age };
  for (const gender of ['female', 'male']) {
    row[gender] = templates.filter(t => t?.age === age && t?.gender === gender).length;
    check(row[gender] >= 1, `${gender} × ${age}: no preset`);
    warn(row[gender] >= TARGET_PER_CELL, `${gender} × ${age}: ${row[gender]} presets (target ${TARGET_PER_CELL})`);
  }
  return row;
});
keys(demos, ['chats'], [], 'demo-chats.json');
const chats = array(demos.chats, 'chats');
check(chats.length === 5, 'chats: expected 5 demos');
unique(chats, 'chats', /^chat_demo[1-5]$/);
const allCast = [], allLines = [];
for (const chat of chats) {
  if (!keys(chat, ['id', 'title', 'cast', 'lines', 'updatedAt'], [], 'chat')) continue;
  textFields(chat, ['title', 'updatedAt'], chat.id);
  check(typeof chat.updatedAt === 'string' && /^\d{4}-\d{2}-\d{2}T.*Z$/.test(chat.updatedAt) && Number.isFinite(Date.parse(chat.updatedAt)), `${chat.id}: invalid updatedAt`);
  const cast = array(chat.cast, `${chat.id}.cast`), lines = array(chat.lines, `${chat.id}.lines`);
  check(cast.length > 0 && lines.length > 0, `${chat.id}: empty cast or dialogue`);
  allCast.push(...cast); allLines.push(...lines);
  const castIds = new Set(cast.map(c => c?.id));
  const used = new Set();
  for (const c of cast) {
    if (!keys(c, ['id', 'name', 'emoji', 'color', 'templateId', 'voice', 'spec'], [], 'cast')) continue;
    avatar(c, c.id); voice(c.voice, `${c.id}.voice`); spec(c.spec, `${c.id}.spec`);
    const template = byId.get(c.templateId);
    check(!!template, `${c.id}: templateId not found`);
    check(!used.has(c.templateId), `${chat.id}: two cast members share template ${c.templateId}`);
    used.add(c.templateId);
    if (template) {
      check(isDeepStrictEqual(c.voice, template.voice), `${c.id}: voice differs from template`);
      check(isDeepStrictEqual(c.spec, template.spec), `${c.id}: spec differs from template`);
    }
  }
  for (const line of lines) {
    if (!keys(line, ['id', 'castId', 'text', 'pauseAfterMs'], [], 'line')) continue;
    check(castIds.has(line.castId), `${line.id}: unknown castId`);
    check(string(line.text), `${line.id}: empty text`);
    check(Number.isSafeInteger(line.pauseAfterMs) && line.pauseAfterMs >= 0, `${line.id}: invalid pauseAfterMs`);
  }
  if (chat.id === 'chat_demo5') {
    check(chat.title === '단톡방 주말 약속' && cast.length === 4 && lines.length >= 12 && lines.length <= 14, 'chat_demo5: expected weekend chat with 4 friends and 12..14 lines');
    check(cast.every(c => ['20s', '30s'].includes(byId.get(c?.templateId)?.age)), 'chat_demo5: friends must be in their 20s–30s');
  }
}
unique(allCast, 'cast', /^p_[\w-]+$/);
unique(allLines, 'lines', /^m_[\w-]+$/);
const humans = templates.filter(t => t?.gender !== 'neutral');
console.log(`\nGender × age coverage (target ${TARGET_PER_CELL} per cell; specials counted separately)`);
console.table(coverage);
console.log('Category counts');
console.table(Object.entries(categories).map(([id, name]) => ({ id, name, templates: templates.filter(t => t?.category === id).length })));
console.log('Dominant Supertonic style distribution (mixes count once, by dominant style)');
console.table(styles.map(style => ({ style, templates: templates.filter(t => t?.voice?.style === style).length, mixed: templates.filter(t => t?.voice?.style === style && t?.voice?.mix).length })));
console.log('Specials'); console.table(specialCount);
console.log('Demo chats');
console.table(chats.map(c => ({ id: c?.id, title: c?.title, cast: c?.cast?.length, lines: c?.lines?.length })));
if (warnings.length) console.warn(`WARN: ${warnings.length}\n${warnings.map(w => `- ${w}`).join('\n')}`);
if (errors.length) {
  console.error(`FAIL: ${errors.length} validation error(s)\n${errors.map(e => `- ${e}`).join('\n')}`);
  process.exitCode = 1;
} else {
  console.log(`PASS: ${templates.length} templates (${humans.length} human + ${templates.length - humans.length} special), ${Object.keys(categories).length} categories, ${Object.keys(ages).length} ages, ${chats.length} chats, ${allCast.length} cast members, ${allLines.length} lines.`);
}
