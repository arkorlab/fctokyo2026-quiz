import {
  CHOICE_LABEL,
  CONNECTION_LABEL,
  PHASE_LABEL,
  clock,
  currentPhase,
  glyph,
  phaseTone,
  postJSON,
  remainingMs,
  renderExplanation,
  renderPolicy,
  shares,
  subscribe,
} from '/client.js';

const $ = (id) => document.getElementById(id);

for (const slot of document.querySelectorAll('.glyph-slot[data-choice]')) {
  slot.replaceWith(glyph(slot.dataset.choice));
}

const els = {
  loginForm: $('login-form'),
  password: $('password'),
  loginSubmit: $('login-submit'),
  loginError: $('login-error'),
  loginErrorText: $('login-error-text'),
  label: $('question-label'),
  phase: $('phase'),
  phaseLabel: $('phase-label'),
  policy: $('policy'),
  timer: $('timer'),
  seconds: $('seconds'),
  fill: $('timer-fill'),
  total: $('total'),
  participants: $('participants'),
  rate: $('rate'),
  explanation: $('explanation'),
  qr: $('qr'),
  joinUrl: $('join-url'),
  conn: $('conn'),
  connLabel: $('conn-label'),
  projector: $('projector'),
  projectorExit: $('projector-exit'),
  logout: $('logout'),
  status: $('control-status'),
  questionButtons: [...document.querySelectorAll('[data-question]')],
  start: document.querySelector('[data-action="start"]'),
  close: document.querySelector('[data-action="close"]'),
  reveal: document.querySelector('[data-action="reveal"]'),
  reset: document.querySelector('[data-action="reset"]'),
  results: [...document.querySelectorAll('.result')],
};

/* ------------------------------------------------------------------ views -------------------- */

function setView(view) {
  document.body.dataset.view = view;
  for (const el of document.querySelectorAll('[data-when]')) el.hidden = el.dataset.when !== view;
}

function showLoginError(text) {
  els.loginError.hidden = text === undefined;
  els.loginErrorText.textContent = text ?? '';
}

async function checkSession() {
  try {
    const response = await fetch('/api/admin/session', { cache: 'no-store', credentials: 'same-origin' });
    const session = await response.json();
    if (!session.configured) {
      setView('login');
      showLoginError(
        session.reason === 'weak'
          ? `ADMIN_PASSWORD が短すぎるためロックしています。${session.minLength} 文字以上に変更して再デプロイしてください。`
          : 'ADMIN_PASSWORD が設定されていません。Arkor の環境変数に設定してから再デプロイしてください。',
      );
      els.password.disabled = true;
      return;
    }
    if (session.authenticated) startStage();
    else {
      setView('login');
      els.loginSubmit.disabled = false;
      els.password.focus();
    }
  } catch {
    setView('login');
    showLoginError('サーバーに接続できませんでした。再読み込みしてください。');
  }
}

els.loginForm.addEventListener('submit', async (event) => {
  event.preventDefault();
  els.loginSubmit.disabled = true;
  showLoginError(undefined);
  try {
    const { status, ok, data } = await postJSON('/api/admin/login', { password: els.password.value });
    if (ok) {
      els.password.value = '';
      startStage();
    } else if (status === 429) {
      const minutes = Math.max(1, Math.ceil((data.retryAfter ?? 60) / 60));
      showLoginError(`失敗が続いたため一時的にロックしています。約 ${minutes} 分後にお試しください。`);
    } else if (status === 503) {
      showLoginError('ADMIN_PASSWORD が未設定か短すぎます。');
    } else {
      showLoginError('パスワードが違います。');
      els.password.select();
    }
  } catch {
    showLoginError('サーバーに接続できませんでした。');
  } finally {
    els.loginSubmit.disabled = false;
  }
});

els.logout.addEventListener('click', async () => {
  await postJSON('/api/admin/logout').catch(() => undefined);
  location.reload();
});

/* ------------------------------------------------------------------ stage -------------------- */

let state;
let subscription;
let renderedPolicy = '';
let renderedPhase = '';
let busy = false;

function startStage() {
  setView('stage');
  renderJoin();
  clock.sync(5).then(() => render());
  subscription ??= subscribe({
    observer: true,
    onState(next) {
      // A host action's own response may be newer than an event still on its way.
      if (state !== undefined && next.version < state.version) return;
      state = next;
      render();
    },
    onConnection(status) {
      els.conn.dataset.state = status;
      els.connLabel.textContent = CONNECTION_LABEL[status] ?? status;
    },
  });
}

const SVG_NS = 'http://www.w3.org/2000/svg';

/** The join QR code, drawn as one SVG path from the module grid (no markup strings). */
function renderJoin() {
  const url = `${location.origin}/`;
  els.joinUrl.textContent = location.host;
  if (typeof globalThis.qrcode !== 'function') return;
  const qr = globalThis.qrcode(0, 'M');
  qr.addData(url);
  qr.make();
  const size = qr.getModuleCount();
  let d = '';
  for (let row = 0; row < size; row++) {
    for (let col = 0; col < size; col++) if (qr.isDark(row, col)) d += `M${col} ${row}h1v1h-1z`;
  }
  const svg = document.createElementNS(SVG_NS, 'svg');
  svg.setAttribute('viewBox', `0 0 ${size} ${size}`);
  svg.setAttribute('shape-rendering', 'crispEdges');
  const path = document.createElementNS(SVG_NS, 'path');
  path.setAttribute('d', d);
  path.setAttribute('fill', '#000');
  svg.append(path);
  els.qr.replaceChildren(svg);
}

function render() {
  if (state === undefined) return;
  const phase = currentPhase(state);
  renderedPhase = phase;
  const shown = state.revealed ? 'revealed' : phase;

  els.label.textContent = `${state.question.label} / ${state.question.count}`;
  els.phase.dataset.tone = phaseTone(shown);
  els.phaseLabel.textContent = PHASE_LABEL[shown];
  if (state.question.policy !== renderedPolicy) {
    renderPolicy(els.policy, state.question.policy);
    renderedPolicy = state.question.policy;
  }

  const share = shares(state.counts);
  els.total.textContent = share.total.toLocaleString('ja-JP');
  els.participants.textContent = state.participants.toLocaleString('ja-JP');
  els.rate.textContent =
    state.participants > 0 ? String(Math.min(100, Math.round((share.total / state.participants) * 100))) : '0';
  for (const row of els.results) {
    const choice = row.dataset.choice;
    row.querySelector('.count').textContent = state.counts[choice].toLocaleString('ja-JP');
    row.querySelector('.pct').textContent = String(share[choice]);
    row.querySelector('.bar-fill').style.transform = `scaleX(${share[choice] / 100})`;
    row.querySelector('.correct-tag').hidden = !(state.revealed && state.correct === choice);
    row.dataset.outcome = state.revealed ? (state.correct === choice ? 'right' : 'wrong') : '';
  }
  els.explanation.hidden = !state.revealed;
  renderExplanation(els.explanation, state.revealed ? state.explanation : '');

  for (const button of els.questionButtons) {
    button.setAttribute('aria-pressed', String(button.dataset.question === state.question.id));
    button.disabled = busy;
  }
  els.start.disabled = busy || phase === 'open';
  els.start.firstChild.textContent = phase === 'closed' ? '再スタート ' : 'スタート ';
  els.close.disabled = busy || phase !== 'open';
  els.reveal.disabled = busy;
  els.reveal.setAttribute('aria-pressed', String(state.revealed));
  els.reveal.firstChild.textContent = state.revealed ? '正解を隠す ' : '正解表示 ';
  els.reset.disabled = busy;
}

let lastSecond = -1;
function tick() {
  if (state !== undefined) {
    const phase = currentPhase(state);
    if (phase !== renderedPhase) render();
    const remaining = phase === 'idle' ? state.durationMs : remainingMs(state);
    const second = Math.ceil(remaining / 1000);
    const warn = phase === 'open' && remaining <= 5000;
    els.fill.style.transform = `scaleX(${remaining / state.durationMs})`;
    els.fill.dataset.tone = warn ? 'warn' : 'normal';
    els.timer.dataset.tone = warn ? 'warn' : 'normal';
    if (second !== lastSecond) {
      lastSecond = second;
      els.seconds.textContent = String(second);
    }
  }
  requestAnimationFrame(tick);
}

/* ------------------------------------------------------------------ actions ------------------ */

const DONE = {
  select: (s) => `${s.question.label} に切り替えました`,
  start: () => '20秒のカウントダウンを開始しました',
  close: () => '回答を締め切りました',
  reveal: (s) => (s.revealed ? `正解「${CHOICE_LABEL[s.correct]}」を表示しました` : '正解を隠しました'),
  reset: (s) => `${s.question.label} の票をリセットしました`,
};

function setStatus(text, tone = 'normal') {
  els.status.textContent = text;
  els.status.dataset.tone = tone;
}

async function act(type, extra = {}) {
  if (busy) return;
  busy = true;
  render();
  try {
    const { status, data } = await postJSON('/api/admin/action', { type, ...extra });
    if (status === 401) {
      setView('login');
      showLoginError('セッションが切れました。もう一度ログインしてください。');
      return;
    }
    if (!data.ok) throw new Error(data.error ?? String(status));
    state = data.state;
    setStatus(DONE[type](state));
  } catch (error) {
    setStatus(`操作に失敗しました（${error.message}）。もう一度お試しください。`, 'error');
  } finally {
    busy = false;
    render();
  }
}

for (const button of els.questionButtons) {
  button.addEventListener('click', () => act('select', { questionId: button.dataset.question }));
}
els.start.addEventListener('click', () => act('start'));
els.close.addEventListener('click', () => act('close'));
els.reveal.addEventListener('click', () => act('reveal', { revealed: !(state?.revealed ?? false) }));

// Resetting votes cannot be undone: the button asks for a second press within four seconds.
let resetTimer;
els.reset.addEventListener('click', () => {
  if (els.reset.dataset.confirm === 'true') {
    clearTimeout(resetTimer);
    els.reset.dataset.confirm = 'false';
    els.reset.textContent = '票リセット';
    act('reset');
    return;
  }
  els.reset.dataset.confirm = 'true';
  els.reset.textContent = 'もう一度押すとリセット';
  resetTimer = setTimeout(() => {
    els.reset.dataset.confirm = 'false';
    els.reset.textContent = '票リセット';
  }, 4000);
});

/* ------------------------------------------------------------------ projector ---------------- */

function setProjector(on) {
  document.body.classList.toggle('projector', on);
  els.projector.setAttribute('aria-pressed', String(on));
  try {
    localStorage.setItem('csp-quiz:projector', on ? '1' : '0');
  } catch {
    // Not remembered; nothing else changes.
  }
}

els.projector.addEventListener('click', () => setProjector(true));
els.projectorExit.addEventListener('click', () => setProjector(false));
try {
  if (localStorage.getItem('csp-quiz:projector') === '1') setProjector(true);
} catch {
  // Starts with the controls shown.
}

document.addEventListener('keydown', (event) => {
  if (document.body.dataset.view !== 'stage') return;
  if (event.metaKey || event.ctrlKey || event.altKey) return;
  if (event.target instanceof HTMLInputElement || event.target instanceof HTMLTextAreaElement) return;
  const key = event.key.toLowerCase();
  const question = { 1: 'q1', 2: 'q2', 3: 'q3' }[key];
  if (question !== undefined) act('select', { questionId: question });
  else if (key === 's' && currentPhase(state) !== 'open') act('start');
  else if (key === 'c' && currentPhase(state) === 'open') act('close');
  else if (key === 'a') act('reveal', { revealed: !(state?.revealed ?? false) });
  else if (key === 'p') setProjector(!document.body.classList.contains('projector'));
  else if (key === 'f') {
    if (document.fullscreenElement) document.exitFullscreen?.();
    else document.documentElement.requestFullscreen?.();
  } else return;
  event.preventDefault();
});

setInterval(() => {
  if (document.visibilityState === 'visible') clock.sync(3);
}, 60_000);

checkSession();
requestAnimationFrame(tick);
