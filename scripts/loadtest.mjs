// Load test: N participants hold the live stream open and vote once while the host runs a question.
//
//   node scripts/loadtest.mjs <base-url> <participants> <admin-password> [question]
//   node scripts/loadtest.mjs http://127.0.0.1:8787 300 local-admin-password q1
//
// It resets the question's votes first. Do not point it at a quiz in progress.

const [base = 'http://127.0.0.1:8787', countArg = '200', password = 'local-admin-password', questionId = 'q1'] =
  process.argv.slice(2);
const N = Number(countArg);

const json = { 'content-type': 'application/json', origin: base };

function cookieFrom(response) {
  const raw = response.headers.getSetCookie?.() ?? [];
  return raw.map((c) => c.split(';')[0]).join('; ');
}

function percentile(values, p) {
  if (values.length === 0) return NaN;
  const sorted = [...values].sort((a, b) => a - b);
  return sorted[Math.min(sorted.length - 1, Math.floor((p / 100) * sorted.length))];
}

async function admin(cookie, body) {
  const r = await fetch(`${base}/api/admin/action`, { method: 'POST', headers: { ...json, cookie }, body: JSON.stringify(body) });
  const data = await r.json();
  if (!data.ok) throw new Error(`admin ${body.type}: ${JSON.stringify(data)}`);
  return data.state;
}

class Participant {
  constructor(i) {
    this.i = i;
    this.cookie = '';
    this.state = undefined;
    this.events = 0;
    this.reconnects = 0;
    this.closed = false;
    this.waiters = new Set();
  }

  /** Resolves with the elapsed time once a state satisfies `predicate` (now or later). */
  waitFor(predicate, since = performance.now()) {
    return new Promise((resolve) => {
      if (this.state !== undefined && predicate(this.state)) return resolve(performance.now() - since);
      const waiter = (s) => {
        if (!predicate(s)) return;
        this.waiters.delete(waiter);
        resolve(performance.now() - since);
      };
      this.waiters.add(waiter);
    });
  }

  async join() {
    const r = await fetch(`${base}/api/me`);
    this.cookie = cookieFrom(r);
    await r.json();
  }

  async stream() {
    while (!this.closed) {
      try {
        const r = await fetch(`${base}/api/stream`, { headers: { cookie: this.cookie } });
        const reader = r.body.getReader();
        const decoder = new TextDecoder();
        let buffer = '';
        for (;;) {
          const { value, done } = await reader.read();
          if (done || this.closed) break;
          buffer += decoder.decode(value, { stream: true });
          let cut;
          while ((cut = buffer.indexOf('\n\n')) >= 0) {
            const block = buffer.slice(0, cut);
            buffer = buffer.slice(cut + 2);
            const data = block
              .split('\n')
              .filter((l) => l.startsWith('data: '))
              .map((l) => l.slice(6))
              .join('');
            if (data && !block.includes('event: bye')) {
              this.state = JSON.parse(data);
              this.events++;
              for (const waiter of [...this.waiters]) waiter(this.state);
            }
          }
        }
        if (!this.closed) this.reconnects++;
      } catch {
        if (!this.closed) {
          this.reconnects++;
          await new Promise((r) => setTimeout(r, 500));
        }
      }
    }
  }

  async vote(choice) {
    const started = performance.now();
    const r = await fetch(`${base}/api/vote`, {
      method: 'POST',
      headers: { ...json, cookie: this.cookie },
      body: JSON.stringify({ questionId, choice }),
    });
    const data = await r.json();
    return { ms: performance.now() - started, status: r.status, data };
  }
}

const login = await fetch(`${base}/api/admin/login`, { method: 'POST', headers: json, body: JSON.stringify({ password }) });
if (!login.ok) throw new Error(`login failed: ${login.status}`);
const adminCookie = cookieFrom(login);

await admin(adminCookie, { type: 'select', questionId });
await admin(adminCookie, { type: 'reset' });

console.log(`joining ${N} participants…`);
const people = Array.from({ length: N }, (_, i) => new Participant(i));
await Promise.all(people.map((p) => p.join()));
const connectStarted = performance.now();
for (const p of people) p.stream();
const firstEvent = await Promise.all(people.map((p) => p.waitFor(() => true, connectStarted)));
console.log(`all streams live: first event p50 ${percentile(firstEvent, 50).toFixed(0)} ms, p95 ${percentile(firstEvent, 95).toFixed(0)} ms`);

// Heartbeats land on connect; give the participant count a moment to catch up.
await new Promise((r) => setTimeout(r, 1500));

const started = await admin(adminCookie, { type: 'start' });
const startAt = performance.now();
console.log(`started: endsAt in ${started.endsAt - started.serverNow} ms`);

// How long until each screen sees the question open.
const seenOpen = await Promise.all(
  people.map((p) => p.waitFor((s) => s.phase === 'open' && s.version === started.version, startAt)),
);
console.log(`screens saw 'open': p50 ${percentile(seenOpen, 50).toFixed(0)} ms, p95 ${percentile(seenOpen, 95).toFixed(0)} ms, max ${Math.max(...seenOpen).toFixed(0)} ms`);

// Everyone votes within the first 8 seconds, a few twice.
const expected = { safe: 0, danger: 0 };
const results = await Promise.all(
  people.map(async (p) => {
    await new Promise((r) => setTimeout(r, Math.random() * 8000));
    const choice = Math.random() < 0.4 ? 'safe' : 'danger';
    const first = await p.vote(choice);
    if (first.data.ok) expected[choice]++;
    if (p.i % 10 === 0) {
      const again = await p.vote(choice === 'safe' ? 'danger' : 'safe');
      if (again.data.ok) throw new Error('a second vote was accepted');
    }
    return first;
  }),
);
const ok = results.filter((r) => r.data.ok);
const failed = results.filter((r) => !r.data.ok);
const latencies = ok.map((r) => r.ms);
console.log(
  `votes accepted ${ok.length}/${N}; vote latency p50 ${percentile(latencies, 50).toFixed(0)} ms, p95 ${percentile(latencies, 95).toFixed(0)} ms, max ${Math.max(...latencies).toFixed(0)} ms`,
);
if (failed.length > 0) console.log('refused:', failed.slice(0, 5).map((r) => r.data));

// How long until every screen shows the final tally.
const tallyStarted = performance.now();
const tallySeen = await Promise.all(
  people.map((p) =>
    p.waitFor((s) => s.counts.safe === expected.safe && s.counts.danger === expected.danger, tallyStarted),
  ),
);
console.log(`final tally ${JSON.stringify(expected)} on every screen within ${Math.max(...tallySeen).toFixed(0)} ms of the last vote`);
const participants = people[0].state.participants;
console.log(`participants shown: ${participants} (expected ≥ ${N})`);

// After the window: a vote must be refused.
const wait = Math.max(0, started.endsAt - started.serverNow - (performance.now() - startAt) + 1200);
await new Promise((r) => setTimeout(r, wait));
const late = new Participant(-1);
await late.join();
const lateVote = await late.vote('safe');
console.log(`vote after the window: ${lateVote.status} ${JSON.stringify(lateVote.data)}`);
console.log(`stream reconnects during the run: ${people.reduce((n, p) => n + p.reconnects, 0)}`);

for (const p of people) p.closed = true;
process.exit(0);
