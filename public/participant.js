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
  participants: $('participants-count'),
  label: $('question-label'),
  phase: $('phase'),
  phaseLabel: $('phase-label'),
  policy: $('policy'),
  timer: $('timer'),
  seconds: $('seconds'),
  meter: $('timer-meter'),
  fill: $('timer-fill'),
  hint: $('hint'),
  total: $('total'),
  verdict: $('verdict'),
  verdictGlyph: $('verdict-glyph'),
  verdictTitle: $('verdict-title'),
  verdictSub: $('verdict-sub'),
  explanation: $('explanation'),
  conn: $('conn'),
  connLabel: $('conn-label'),
  choices: [...document.querySelectorAll('.choice')],
  results: [...document.querySelectorAll('.result')],
};

/* ------------------------------------------------------------------ my votes ------------------ */

// Which answer this screen gave, per question and round. The server holds the truth (one vote per
// session); this copy only lets a reload show it at once.
const STORAGE_KEY = 'csp-quiz:votes';
let myVotes = {};
try {
  myVotes = JSON.parse(localStorage.getItem(STORAGE_KEY) ?? '{}') ?? {};
} catch {
  myVotes = {};
}

function saveVotes() {
  try {
    localStorage.setItem(STORAGE_KEY, JSON.stringify(myVotes));
  } catch {
    // Private mode: the server still remembers.
  }
}

const voteKey = (s) => `${s.question.id}:${s.round}`;
const myVote = () => (state === undefined ? undefined : myVotes[voteKey(state)]);

async function loadMyVotes() {
  try {
    const response = await fetch('/api/me', { cache: 'no-store', credentials: 'same-origin' });
    const { votes } = await response.json();
    for (const v of votes) myVotes[`${v.questionId}:${v.round}`] = v.choice;
    saveVotes();
    render();
  } catch {
    // Not fatal: a second tap would be refused by the server anyway.
  }
}

/* ------------------------------------------------------------------ state -------------------- */

let state;
let pending;
let notice;
let renderedPolicy = '';
let renderedPhase = '';

function hintFor(phase, mine) {
  if (notice !== undefined && notice.until > Date.now() && notice.version === state?.version) {
    return { text: notice.text, strong: true };
  }
  if (state === undefined) return { text: '接続しています…' };
  if (state.revealed) {
    if (mine === undefined) return { text: `正解は「${CHOICE_LABEL[state.correct]}」でした` };
    return mine === state.correct
      ? { text: '正解です！', strong: true }
      : { text: `残念…正解は「${CHOICE_LABEL[state.correct]}」でした`, strong: true };
  }
  switch (phase) {
    case 'idle':
      return { text: 'まもなく開始します。そのままお待ちください' };
    case 'open':
      if (pending !== undefined) return { text: '送信しています…' };
      return mine === undefined
        ? { text: '「安全」か「危険」をタップ（1問につき1回）', strong: true }
        : { text: `「${CHOICE_LABEL[mine]}」で回答しました。結果をお待ちください` };
    case 'closed':
      return mine === undefined
        ? { text: '回答の受付は終了しました' }
        : { text: `「${CHOICE_LABEL[mine]}」で回答しました。正解発表をお待ちください` };
    default:
      return { text: '' };
  }
}

function render() {
  if (state === undefined) return;
  const phase = currentPhase(state);
  renderedPhase = phase;
  const mine = myVote();
  const shown = state.revealed ? 'revealed' : phase;

  els.label.textContent = `${state.question.label} / ${state.question.count}`;
  els.phase.dataset.tone = phaseTone(shown);
  els.phaseLabel.textContent = PHASE_LABEL[shown];
  els.participants.textContent = state.participants.toLocaleString('ja-JP');
  if (state.question.policy !== renderedPolicy) {
    renderPolicy(els.policy, state.question.policy);
    renderedPolicy = state.question.policy;
  }

  const canVote = phase === 'open' && mine === undefined && pending === undefined;
  for (const button of els.choices) {
    const choice = button.dataset.choice;
    button.disabled = !canVote;
    button.setAttribute('aria-pressed', String(mine === choice));
    button.dataset.pending = String(pending === choice);
    button.querySelector('.choice-note').textContent =
      mine === choice ? 'あなたの回答' : pending === choice ? '送信中…' : '';
  }

  const hint = hintFor(phase, mine);
  els.hint.textContent = hint.text;
  els.hint.dataset.tone = hint.strong ? 'strong' : 'normal';

  const share = shares(state.counts);
  els.total.textContent = share.total.toLocaleString('ja-JP');
  for (const row of els.results) {
    const choice = row.dataset.choice;
    row.querySelector('.count').textContent = state.counts[choice].toLocaleString('ja-JP');
    row.querySelector('.pct').textContent = String(share[choice]);
    row.querySelector('.bar-fill').style.transform = `scaleX(${share[choice] / 100})`;
    row.querySelector('.correct-tag').hidden = !(state.revealed && state.correct === choice);
    row.dataset.outcome = state.revealed ? (state.correct === choice ? 'right' : 'wrong') : '';
  }

  els.verdict.hidden = !state.revealed;
  els.explanation.hidden = !state.revealed;
  if (state.revealed) {
    els.verdictGlyph.replaceChildren(glyph(state.correct));
    if (mine === undefined) {
      els.verdictTitle.textContent = `正解は「${CHOICE_LABEL[state.correct]}」`;
      els.verdictSub.textContent = 'この問題には回答していません';
    } else if (mine === state.correct) {
      els.verdictTitle.textContent = '正解！';
      els.verdictSub.textContent = `正解は「${CHOICE_LABEL[state.correct]}」。あなたの回答も「${CHOICE_LABEL[mine]}」`;
    } else {
      els.verdictTitle.textContent = `正解は「${CHOICE_LABEL[state.correct]}」`;
      els.verdictSub.textContent = `あなたの回答は「${CHOICE_LABEL[mine]}」でした`;
    }
    renderExplanation(els.explanation, state.explanation);
  }
}

/* ------------------------------------------------------------------ countdown ---------------- */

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
      els.meter.setAttribute('aria-valuenow', String(second));
      els.meter.setAttribute('aria-valuetext', `残り${second}秒`);
    }
  }
  requestAnimationFrame(tick);
}

/* ------------------------------------------------------------------ voting ------------------- */

async function vote(choice) {
  if (state === undefined || pending !== undefined || myVote() !== undefined) return;
  if (currentPhase(state) !== 'open') return;
  const asked = state;
  pending = choice;
  render();
  try {
    const body = { questionId: asked.question.id, choice };
    let { status, data } = await postJSON('/api/vote', body);
    if (status === 401) {
      // The session cookie was lost (cleared, or blocked until now): get one, then try once more.
      await loadMyVotes();
      ({ data } = await postJSON('/api/vote', body));
    }
    if (data.ok) {
      myVotes[`${data.questionId}:${data.round}`] = data.choice;
      saveVotes();
      navigator.vibrate?.(20);
    } else if (data.error === 'already_voted') {
      myVotes[voteKey(asked)] = data.choice;
      saveVotes();
    } else if (data.error === 'closed') {
      notice = { text: '締め切り後のため受け付けられませんでした', until: Date.now() + 6000, version: asked.version };
    } else if (data.error === 'wrong_question') {
      notice = { text: '問題が切り替わりました', until: Date.now() + 4000, version: state.version };
    } else {
      throw new Error(data.error ?? 'failed');
    }
  } catch {
    notice = { text: '送信できませんでした。もう一度タップしてください', until: Date.now() + 6000, version: asked.version };
  } finally {
    pending = undefined;
    render();
  }
}

for (const button of els.choices) {
  button.addEventListener('click', () => vote(button.dataset.choice));
}

/* ------------------------------------------------------------------ start -------------------- */

clock.sync(5).then(() => render());
setInterval(() => {
  if (document.visibilityState === 'visible') clock.sync(3);
}, 60_000);

// The session cookie comes from /api/me first, so the stream that follows checks in as the same
// participant that votes (two first requests at once would each be handed a new session).
await loadMyVotes();

subscribe({
  onState(next) {
    state = next;
    render();
  },
  onConnection(status) {
    els.conn.dataset.state = status;
    els.connLabel.textContent = CONNECTION_LABEL[status] ?? status;
  },
});

requestAnimationFrame(tick);
