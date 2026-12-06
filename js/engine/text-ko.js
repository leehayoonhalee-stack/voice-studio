// text-ko.js — conservative Korean text normalisation before TTS (engine owner).
// Turns digits, units, symbols and Latin initialisms into Hangul readings so the TTS model
// does not have to guess. Used for the supertonic and device engines (ElevenLabs normalises itself).
//
//   normalizeKo('사과 3개와 배 12개') → '사과 세 개와 배 열두 개'
//   normalizeKo('3시 30분')           → '세 시 삼십 분'
//   normalizeKo('2026년 6월 10일')     → '이천이십육 년 유월 십 일'
//   normalizeKo('010-1234-5678')      → '공일공, 일이삼사, 오육칠팔'
// Rules (in order): phone numbers → dates/times with separators → money/percent/units → ranges (3~5개)
//   → number+counter (native vs Sino-Korean) → decimals → plain numbers → initialisms (AI → 에이아이).
// Anything it does not recognise is left unchanged. Pure function, no DOM — runs in Node for tests.

const DIG = ['영', '일', '이', '삼', '사', '오', '육', '칠', '팔', '구'];
const PHONE_DIG = ['공', '일', '이', '삼', '사', '오', '육', '칠', '팔', '구'];

/** Sino-Korean reading of a non-negative integer (string or number) up to 10^20. */
export function sino(numStr) {
  let s = String(numStr).replace(/^0+(?=\d)/, '');
  if (!/^\d+$/.test(s)) return String(numStr);
  if (s === '0') return '영';
  if (s.length > 20) return s.split('').map((d) => DIG[d]).join('');
  const units4 = ['', '만', '억', '조', '경'];
  const small = ['', '십', '백', '천'];
  const groups = [];
  while (s.length) { groups.unshift(s.slice(-4)); s = s.slice(0, -4); }
  let out = '';
  groups.forEach((g, gi) => {
    const big = units4[groups.length - 1 - gi];
    const n = Number(g);
    if (!n) return;
    let part = '';
    const digits = g.padStart(4, '0').split('').map(Number);
    digits.forEach((d, i) => {
      if (!d) return;
      const u = small[3 - i];
      part += (d === 1 && u ? '' : DIG[d]) + u;
    });
    if (big === '만' && n === 1 && groups.length === 2) part = ''; // 10000 → 만 (not 일만)
    out += (out ? ' ' : '') + part + big;
  });
  return out.trim();
}

const NATIVE_ONES = ['', '하나', '둘', '셋', '넷', '다섯', '여섯', '일곱', '여덟', '아홉'];
const NATIVE_ONES_ATTR = ['', '한', '두', '세', '네', '다섯', '여섯', '일곱', '여덟', '아홉'];
const NATIVE_TENS = ['', '열', '스물', '서른', '마흔', '쉰', '예순', '일흔', '여든', '아흔'];

/** Native Korean reading (1–99). attr=true → counter form (한/두/세/네/스무). Falls back to Sino ≥100 or 0. */
export function native(n, attr = false) {
  n = Number(n);
  if (!Number.isInteger(n) || n <= 0 || n >= 100) return sino(String(n));
  const t = Math.floor(n / 10), o = n % 10;
  if (attr && o === 0 && t === 2) return '스무';
  return NATIVE_TENS[t] + (attr ? NATIVE_ONES_ATTR[o] : NATIVE_ONES[o]);
}

/** Counters read with native numbers (when the number is 1–99). */
const NATIVE_COUNTERS = ['개', '명', '사람', '마리', '시', '살', '번째', '번', '권', '장', '잔', '병', '대', '채', '벌',
  '켤레', '송이', '그루', '군데', '가지', '시간', '달', '곳', '줄', '통', '척', '알', '쌍', '판', '봉지', '그릇',
  '접시', '조각', '걸음', '바퀴', '차례', '배', '자루', '갑', '포기', '모금', '숟가락', '군데', '개비', '뭉치'];
/** Counters read with Sino-Korean numbers. */
const SINO_COUNTERS = ['년', '월', '일', '분', '초', '원', '층', '호', '개월', '개국', '주', '주일', '세', '인분', '퍼센트', '점',
  '등', '학년', '회', '쪽', '페이지', '도', '박', '위', '년도', '차', '단계', '부', '편', '화', '권째', '번지', '동', '기',
  '달러', '엔', '유로', '위안', '킬로', '미터', '그램', '리터', '센티', '밀리', '평', '인', '명분', '프로', '퍼'];

const UNITS = [
  ['km/h', '킬로미터 퍼 아워'], ['km²', '제곱킬로미터'], ['m²', '제곱미터'], ['㎡', '제곱미터'], ['km', '킬로미터'],
  ['cm', '센티미터'], ['mm', '밀리미터'], ['kg', '킬로그램'], ['mg', '밀리그램'], ['ml', '밀리리터'], ['mL', '밀리리터'],
  ['GB', '기가바이트'], ['MB', '메가바이트'], ['KB', '킬로바이트'], ['TB', '테라바이트'], ['GHz', '기가헤르츠'],
  ['MHz', '메가헤르츠'], ['Hz', '헤르츠'], ['kW', '킬로와트'], ['W', '와트'], ['V', '볼트'], ['kcal', '킬로칼로리'],
  ['cal', '칼로리'], ['℃', '도'], ['°C', '도'], ['°', '도'], ['%', '퍼센트'], ['m', '미터'], ['g', '그램'], ['L', '리터'], ['l', '리터'],
];
const UNIT_RE = UNITS.map(([u]) => u.replace(/[.*+?^${}()|[\]\\/]/g, '\\$&')).join('|');

const LETTERS = { A: '에이', B: '비', C: '씨', D: '디', E: '이', F: '에프', G: '지', H: '에이치', I: '아이', J: '제이', K: '케이',
  L: '엘', M: '엠', N: '엔', O: '오', P: '피', Q: '큐', R: '알', S: '에스', T: '티', U: '유', V: '브이', W: '더블유', X: '엑스', Y: '와이', Z: '지' };
/** Initialisms with a non-spelled conventional reading. Others (2–5 capitals) are spelled letter by letter. */
const WORDS = { TV: '티비', CCTV: '씨씨티비', IPTV: '아이피티비', OK: '오케이', NASA: '나사', UNESCO: '유네스코', FIFA: '피파', COVID: '코비드', LED: '엘이디', WIFI: '와이파이',
  WiFi: '와이파이', 'Wi-Fi': '와이파이', iPhone: '아이폰', YouTube: '유튜브', ChatGPT: '챗지피티', Claude: '클로드', Google: '구글', email: '이메일', 'e-mail': '이메일' };

const spell = (w) => w.split('').map((c) => LETTERS[c] || c).join('');

function decimalReading(intPart, frac) {
  return `${sino(intPart)} 점 ${frac.split('').map((d) => DIG[d]).join('')}`;
}

function numberReading(numStr, counter) {
  const clean = numStr.replace(/,/g, '');
  if (clean.includes('.')) {
    const [a, b] = clean.split('.');
    return decimalReading(a || '0', b);
  }
  const n = Number(clean);
  const nativeOk = counter && NATIVE_COUNTERS.includes(counter) && n >= 1 && n < 100 && !/^0\d/.test(clean)
    && !(counter === '시' && n > 12)                 // 13시 → 십삼 시 (24-hour clock)
    && !(counter === '대' && n % 10 === 0);           // 20대 → 이십 대 (age decade), 2대 → 두 대
  if (nativeOk) {
    if (counter === '번째') return n === 1 ? '첫' : native(n, true);
    return native(n, true);
  }
  if (counter === '월') {
    if (n === 6) return '유';
    if (n === 10) return '시';
  }
  return sino(clean);
}

/** "<reading> <counter>" with spacing rules (6월 → 유월, 10월 → 시월). */
function withCounter(numStr, c) {
  const r = numberReading(numStr, c);
  if (c === '월' && (r === '유' || r === '시')) return `${r}월`;
  return `${r} ${c}`;
}

const NUM = '\\d{1,3}(?:,\\d{3})+(?:\\.\\d+)?|\\d+(?:\\.\\d+)?';
const ALL_COUNTERS = [...new Set([...NATIVE_COUNTERS, ...SINO_COUNTERS])].sort((a, b) => b.length - a.length);
const COUNTER_RE = ALL_COUNTERS.join('|');

export function normalizeKo(input) {
  let t = String(input ?? '').normalize('NFC');
  if (!/[0-9A-Za-z%℃°₩$€¥~&]/.test(t)) return t;

  // 1) phone numbers: 010-1234-5678, 02-123-4567, 1588-1234 → digits with short pauses
  t = t.replace(/(?<![\d.])(0\d{1,2}|1\d{3})-(\d{3,4})(?:-(\d{4}))?(?![\d-])/g, (m, a, b, c) =>
    [a, b, c].filter(Boolean).map((g) => g.split('').map((d) => PHONE_DIG[d]).join('')).join(', '));

  // 2) dates: 2026.12.06 / 2026-12-06 / 2026/12/06  →  이천이십육 년 십이 월 육 일
  t = t.replace(/(?<![\d.])(\d{4})[.\-/](\d{1,2})[.\-/](\d{1,2})\.?(?![\d])/g, (m, y, mo, d) =>
    `${sino(y)} 년 ${withCounter(String(Number(mo)), '월')} ${sino(String(Number(d)))} 일`);
  // times: 3:30, 14:05(:10)
  t = t.replace(/(?<![\d:])(\d{1,2}):(\d{2})(?::(\d{2}))?(?![\d:])/g, (m, h, mi, s) => {
    const hh = Number(h);
    let r = `${hh >= 1 && hh <= 12 ? native(hh, true) : sino(String(hh))} 시`;
    if (Number(mi)) r += ` ${sino(String(Number(mi)))} 분`;
    if (s && Number(s)) r += ` ${sino(String(Number(s)))} 초`;
    return r;
  });

  // 3) money with symbols
  t = t.replace(new RegExp(`₩\\s?(${NUM})`, 'g'), (m, n) => `${numberReading(n)} 원`);
  t = t.replace(new RegExp(`\\$\\s?(${NUM})`, 'g'), (m, n) => `${numberReading(n)} 달러`);
  t = t.replace(new RegExp(`€\\s?(${NUM})`, 'g'), (m, n) => `${numberReading(n)} 유로`);
  t = t.replace(new RegExp(`¥\\s?(${NUM})`, 'g'), (m, n) => `${numberReading(n)} 엔`);
  // unit ranges: 10~20% → 십 퍼센트에서 이십 퍼센트
  t = t.replace(new RegExp(`(${NUM})\\s?[~∼〜]\\s?(${NUM})\\s?(${UNIT_RE})(?![A-Za-z])`, 'g'), (m, a, b, u) => {
    const word = UNITS.find(([k]) => k === u)[1];
    return `${numberReading(a)} ${word}에서 ${numberReading(b)} ${word}`;
  });
  // units directly after a number (3km, 36.5℃, 30%)
  t = t.replace(new RegExp(`(-?)(${NUM})\\s?(${UNIT_RE})(?![A-Za-z])`, 'g'), (m, neg, n, u) => {
    const word = UNITS.find(([k]) => k === u)[1];
    return `${neg ? '마이너스 ' : ''}${numberReading(n)} ${word}`;
  });

  // 4) ranges: 3~5개 → 세 개에서 다섯 개 ; 10~20% handled above (each side)
  t = t.replace(new RegExp(`(${NUM})\\s?[~∼〜]\\s?(${NUM})\\s?(${COUNTER_RE})`, 'g'), (m, a, b, c) =>
    `${withCounter(a, c)}에서 ${withCounter(b, c)}`);
  t = t.replace(new RegExp(`(${NUM})\\s?[~∼〜]\\s?(${NUM})`, 'g'), (m, a, b) => `${numberReading(a)}에서 ${numberReading(b)}`);

  // 5) number + counter (native vs Sino); 제1 → 제일
  t = t.replace(/제(\d+)\s?/g, (m, n) => `제${sino(n)} `);
  t = t.replace(new RegExp(`(-?)(${NUM})\\s?(${COUNTER_RE})`, 'g'), (m, neg, n, c) =>
    `${neg ? '마이너스 ' : ''}${withCounter(n, c)}`);

  // 6) remaining numbers (decimals, thousands separators, plain integers)
  t = t.replace(new RegExp(`(?<![\\d])(-?)(${NUM})`, 'g'), (m, neg, n) => {
    const clean = n.replace(/,/g, '');
    if (!clean.includes('.') && clean.length > 1 && clean.startsWith('0')) return clean.split('').map((d) => PHONE_DIG[d]).join('');
    return `${neg ? '마이너스 ' : ''}${numberReading(n)}`;
  });

  // 7) Latin words / initialisms
  t = t.replace(/[A-Za-z][A-Za-z\-]*[A-Za-z]|[A-Z]/g, (w) => {
    if (WORDS[w]) return WORDS[w];
    if (/^[A-Z]{1,5}$/.test(w)) return spell(w);
    if (/^[A-Z]{1,4}s$/.test(w)) return spell(w.slice(0, -1)) + '스';
    return w;
  });
  t = t.replace(/\s?&\s?/g, ' 앤드 ').replace(/[~∼〜]/g, ' ');
  return t.replace(/[ \t]{2,}/g, ' ').trim();
}

export default normalizeKo;
