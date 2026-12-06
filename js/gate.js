// gate.js — 앱을 쓰기 전에 비밀번호(4자리)를 묻는 잠금 화면.
// 정적 사이트(GitHub Pages)라서 서버 인증이 아니라 '가벼운 잠금'이다: 코드를 읽을 줄 아는 사람은 우회할 수 있다.
// 비밀번호 원문은 코드에 넣지 않고 해시만 비교한다. 한 번 풀면 이 기기·브라우저에서는 다시 묻지 않는다.
const KEY = 'vs_gate_v1';
const HASH = '3d219884';
function fnv(s) { let h = 2166136261; for (const c of s) { h ^= c.codePointAt(0); h = Math.imul(h, 16777619); } return (h >>> 0).toString(16); }
function digest(pin) { let h = `vs-gate|${pin}`; for (let i = 0; i < 5000; i++) h = fnv(`${h}|${i}`); return h; }

export function isUnlocked() {
  try { return localStorage.getItem(KEY) === HASH; } catch { return false; }
}
export function lock() {
  try { localStorage.removeItem(KEY); } catch { /* 저장소 막힘 */ }
  location.reload();
}

/** 잠겨 있으면 잠금 화면을 띄우고, 맞는 비밀번호를 넣을 때까지 기다린다. */
export function requireUnlock() {
  if (isUnlocked()) return Promise.resolve();
  return new Promise((resolve) => {
    const wrap = document.createElement('div');
    wrap.className = 'gate';
    wrap.setAttribute('role', 'dialog');
    wrap.setAttribute('aria-modal', 'true');
    wrap.setAttribute('aria-labelledby', 'gate-title');
    wrap.innerHTML = `
      <form class="gate-card" novalidate>
        <div class="gate-icon" aria-hidden="true">🔒</div>
        <h1 id="gate-title" class="gate-title">목소리 스튜디오</h1>
        <p class="gate-sub">비밀번호를 입력해 주세요</p>
        <input class="gate-input" type="password" inputmode="numeric" pattern="[0-9]*" maxlength="8"
          autocomplete="current-password" aria-label="비밀번호" required>
        <p class="gate-error" role="alert" aria-live="assertive"></p>
        <button class="btn btn-primary btn-block gate-btn" type="submit">들어가기</button>
      </form>`;
    const main = document.getElementById('main');
    const others = [...document.body.children];
    others.forEach((el) => el.setAttribute('inert', ''));
    document.body.append(wrap);
    document.documentElement.classList.add('is-locked');
    const form = wrap.querySelector('form');
    const input = wrap.querySelector('input');
    const err = wrap.querySelector('.gate-error');
    let fails = 0;
    setTimeout(() => input.focus(), 50);
    form.addEventListener('submit', (e) => {
      e.preventDefault();
      const pin = input.value.trim();
      if (!pin) { err.textContent = '비밀번호를 입력해 주세요.'; input.focus(); return; }
      if (digest(pin) === HASH) {
        try { localStorage.setItem(KEY, HASH); } catch { /* 저장 못 해도 이번엔 연다 */ }
        others.forEach((el) => el.removeAttribute('inert'));
        document.documentElement.classList.remove('is-locked');
        wrap.remove();
        main?.focus?.();
        resolve();
        return;
      }
      fails += 1;
      err.textContent = fails >= 3 ? '비밀번호가 맞지 않아요. 다시 확인해 주세요.' : '비밀번호가 맞지 않아요.';
      input.value = '';
      wrap.querySelector('.gate-card').classList.remove('shake');
      void form.offsetWidth;
      wrap.querySelector('.gate-card').classList.add('shake');
      input.focus();
    });
  });
}
