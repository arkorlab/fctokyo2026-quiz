import { Hono, type Context } from 'hono';
import { getCookie, setCookie, deleteCookie } from 'hono/cookie';

import { createSigned, randomId, safeEqual, verifySigned } from './auth.ts';
import {
  applyHostAction,
  castVote,
  getSnapshot,
  heartbeat,
  votesOf,
  type HostAction,
  type Snapshot,
} from './db.ts';
import { DURATION_MS, QUESTIONS, QUESTION_IDS, questionById, type Choice, type QuestionId } from './quiz.ts';

interface Env {
  readonly DB: D1Database;
  readonly ASSETS: Fetcher;
  /** Protects /admin. Without it the host controls stay locked. */
  readonly ADMIN_PASSWORD?: string;
  /** Optional: signs participant session cookies. Falls back to a key derived from ADMIN_PASSWORD. */
  readonly SESSION_SECRET?: string;
}

type AppContext = Context<{ Bindings: Env }>;

const SID_COOKIE = 'quiz_sid';
const ADMIN_COOKIE = 'quiz_admin';
const SID_MAX_AGE_S = 7 * 24 * 60 * 60;
const ADMIN_MAX_AGE_S = 12 * 60 * 60;

/** How often a stream looks at the shared snapshot, and how old that snapshot may be. */
const TICK_MS = 500;
const SNAPSHOT_MAX_AGE_MS = 700;
/** A poll may be served a slightly older snapshot than a stream. */
const POLL_MAX_AGE_MS = 900;
/** Participant screens check in this often while connected. */
const HEARTBEAT_MS = 20_000;
/** A stream with nothing new still sends the state this often, so proxies keep it open. */
const KEEPALIVE_MS = 15_000;
/**
 * A stream ends after this long, or after this many D1 calls of its own, whichever comes first,
 * and the browser reconnects within a second. The D1 budget keeps one long-lived request well
 * inside the Workers per-invocation query limit, whatever plan the host runs on.
 */
const STREAM_LIFETIME_MS = 120_000;
const STREAM_LIFETIME_JITTER_MS = 30_000;
const STREAM_QUERY_BUDGET = 40;

const app = new Hono<{ Bindings: Env }>();

function sessionSecret(env: Env): string {
  return `sid:${env.SESSION_SECRET ?? env.ADMIN_PASSWORD ?? 'local-development-only'}`;
}

function adminSecret(env: Env): string | undefined {
  return env.ADMIN_PASSWORD === undefined || env.ADMIN_PASSWORD === ''
    ? undefined
    : `admin:${env.ADMIN_PASSWORD}`;
}

function isSecure(c: AppContext): boolean {
  return new URL(c.req.url).protocol === 'https:';
}

/** The participant's session id, from its signed cookie, or a new one set on this response. */
async function ensureSession(c: AppContext): Promise<string> {
  const secret = sessionSecret(c.env);
  const existing = await verifySigned(secret, 'sid', getCookie(c, SID_COOKIE));
  if (existing !== undefined) return existing;
  const id = randomId();
  setCookie(c, SID_COOKIE, await createSigned(secret, 'sid', id), {
    path: '/',
    httpOnly: true,
    secure: isSecure(c),
    sameSite: 'Lax',
    maxAge: SID_MAX_AGE_S,
  });
  return id;
}

async function isAdmin(c: AppContext): Promise<boolean> {
  const secret = adminSecret(c.env);
  if (secret === undefined) return false;
  const expires = await verifySigned(secret, 'admin', getCookie(c, ADMIN_COOKIE));
  return expires !== undefined && Number(expires) > Date.now();
}

/** What every screen is sent. The answer stays on the server until the host reveals it. */
function toView(s: Snapshot, now: number) {
  const question = questionById(s.questionId);
  const index = QUESTIONS.indexOf(question);
  const phase =
    s.status === 'open' ? (s.endsAt !== null && now < s.endsAt ? 'open' : 'closed') : s.status;
  const total = s.counts.safe + s.counts.danger;
  return {
    version: s.version,
    question: {
      id: question.id,
      label: question.label,
      index,
      count: QUESTIONS.length,
      policy: question.policy,
    },
    round: s.round,
    phase,
    startedAt: s.startedAt,
    endsAt: s.endsAt,
    durationMs: DURATION_MS,
    revealed: s.revealed,
    correct: s.revealed ? question.answer : null,
    explanation: s.revealed ? question.explanation : null,
    counts: s.counts,
    total,
    participants: s.participants,
  };
}

function viewKey(view: ReturnType<typeof toView>): string {
  return JSON.stringify(view);
}

const NO_STORE = { 'cache-control': 'no-store' } as const;

app.use('/api/*', async (c, next) => {
  // Cross-site requests cannot act: state changes need a same-origin JSON POST.
  if (c.req.method === 'POST') {
    const origin = c.req.header('origin');
    if (origin !== undefined && origin !== new URL(c.req.url).origin) {
      return c.json({ error: 'cross_origin' }, 403);
    }
    if (!(c.req.header('content-type') ?? '').startsWith('application/json')) {
      return c.json({ error: 'json_required' }, 415);
    }
  }
  await next();
  c.header('cache-control', 'no-store');
  c.header('x-content-type-options', 'nosniff');
});

/** The server clock, for the screens to line their countdown up with `endsAt`. */
app.get('/api/time', (c) => c.json({ now: Date.now() }, 200, NO_STORE));

/** One state read, for screens that cannot hold a stream open. */
app.get('/api/state', async (c) => {
  const observer = c.req.query('observer') === '1';
  if (!observer && c.req.query('hb') === '1') {
    const sid = await ensureSession(c);
    c.executionCtx.waitUntil(heartbeat(c.env.DB, sid, Date.now()).catch(() => undefined));
  }
  const { snapshot } = await getSnapshot(c.env.DB, POLL_MAX_AGE_MS);
  const now = Date.now();
  return c.json({ ...toView(snapshot, now), serverNow: now });
});

/** Server-sent events: the state whenever it changes, and at least every 15 seconds. */
app.get('/api/stream', async (c) => {
  const observer = c.req.query('observer') === '1';
  const sid = observer ? undefined : await ensureSession(c);
  const db = c.env.DB;
  const signal = c.req.raw.signal;
  const { readable, writable } = new TransformStream<Uint8Array, Uint8Array>();
  const writer = writable.getWriter();
  const encoder = new TextEncoder();

  const run = async (): Promise<void> => {
    const openedAt = Date.now();
    const lifetime = STREAM_LIFETIME_MS + Math.floor(Math.random() * STREAM_LIFETIME_JITTER_MS);
    let budget = STREAM_QUERY_BUDGET;
    let lastKey = '';
    let lastSent = 0;
    let lastBeat = 0;
    try {
      await writer.write(encoder.encode(`retry: 1000\n\n`));
      while (!signal.aborted && Date.now() - openedAt < lifetime && budget > 0) {
        if (sid !== undefined && Date.now() - lastBeat >= HEARTBEAT_MS) {
          budget--;
          lastBeat = Date.now();
          await heartbeat(db, sid, lastBeat).catch(() => undefined);
        }
        try {
          const { snapshot, queried } = await getSnapshot(db, SNAPSHOT_MAX_AGE_MS);
          if (queried) budget--;
          const now = Date.now();
          const view = toView(snapshot, now);
          const key = viewKey(view);
          if (key !== lastKey || now - lastSent >= KEEPALIVE_MS) {
            await writer.write(encoder.encode(`data: ${JSON.stringify({ ...view, serverNow: now })}\n\n`));
            lastKey = key;
            lastSent = now;
          }
        } catch {
          budget--;
          await writer.write(encoder.encode(`: retrying\n\n`));
        }
        await new Promise((resolve) => setTimeout(resolve, TICK_MS));
      }
      await writer.write(encoder.encode(`event: bye\ndata: {}\n\n`));
    } catch {
      // The screen went away; nothing to tell it.
    } finally {
      await writer.close().catch(() => undefined);
    }
  };

  c.executionCtx.waitUntil(run());
  return c.body(readable, 200, {
    'content-type': 'text/event-stream; charset=utf-8',
    'cache-control': 'no-store, no-transform',
    'x-accel-buffering': 'no',
  });
});

/** This screen's own votes, so a reload keeps showing what it answered. */
app.get('/api/me', async (c) => {
  const sid = await ensureSession(c);
  return c.json({ votes: await votesOf(c.env.DB, sid) });
});

app.post('/api/vote', async (c) => {
  const body = await c.req.json<{ questionId?: unknown; choice?: unknown }>().catch(() => ({}) as Record<string, unknown>);
  const questionId = body.questionId;
  const choice = body.choice;
  if (typeof questionId !== 'string' || !QUESTION_IDS.has(questionId)) {
    return c.json({ error: 'invalid_question' }, 400);
  }
  if (choice !== 'safe' && choice !== 'danger') return c.json({ error: 'invalid_choice' }, 400);
  const sid = await ensureSession(c);
  const result = await castVote(c.env.DB, sid, questionId as QuestionId, choice as Choice);
  if (result.ok) return c.json({ ok: true, questionId, round: result.round, choice: result.choice });
  if (result.reason === 'already_voted') {
    return c.json({ ok: false, error: 'already_voted', choice: result.choice }, 409);
  }
  return c.json({ ok: false, error: result.reason }, 409);
});

/* ---------------------------------------------------------------- host ---------------------- */

const failedLogins = new Map<string, { count: number; until: number }>();
const LOGIN_WINDOW_MS = 10 * 60_000;
const LOGIN_MAX_FAILURES = 10;

app.get('/api/admin/session', async (c) =>
  c.json({ configured: adminSecret(c.env) !== undefined, authenticated: await isAdmin(c) }),
);

app.post('/api/admin/login', async (c) => {
  const secret = adminSecret(c.env);
  if (secret === undefined) return c.json({ error: 'admin_not_configured' }, 503);
  const ip = c.req.header('cf-connecting-ip') ?? 'local';
  const now = Date.now();
  const record = failedLogins.get(ip);
  if (record !== undefined && record.until > now && record.count >= LOGIN_MAX_FAILURES) {
    return c.json({ error: 'too_many_attempts' }, 429);
  }
  const body = await c.req.json<{ password?: unknown }>().catch(() => ({}) as Record<string, unknown>);
  const password = typeof body.password === 'string' ? body.password : '';
  if (!(await safeEqual(password, c.env.ADMIN_PASSWORD!))) {
    const next = record !== undefined && record.until > now ? record.count + 1 : 1;
    failedLogins.set(ip, { count: next, until: now + LOGIN_WINDOW_MS });
    await new Promise((resolve) => setTimeout(resolve, 400));
    return c.json({ error: 'wrong_password' }, 401);
  }
  failedLogins.delete(ip);
  const expires = String(now + ADMIN_MAX_AGE_S * 1000);
  setCookie(c, ADMIN_COOKIE, await createSigned(secret, 'admin', expires), {
    path: '/api',
    httpOnly: true,
    secure: isSecure(c),
    sameSite: 'Strict',
    maxAge: ADMIN_MAX_AGE_S,
  });
  return c.json({ ok: true });
});

app.post('/api/admin/logout', (c) => {
  deleteCookie(c, ADMIN_COOKIE, { path: '/api', secure: isSecure(c) });
  return c.json({ ok: true });
});

app.post('/api/admin/action', async (c) => {
  if (adminSecret(c.env) === undefined) return c.json({ error: 'admin_not_configured' }, 503);
  if (!(await isAdmin(c))) return c.json({ error: 'unauthorized' }, 401);
  const body = await c.req
    .json<{ type?: unknown; questionId?: unknown; revealed?: unknown }>()
    .catch(() => ({}) as Record<string, unknown>);
  let action: HostAction;
  switch (body.type) {
    case 'select':
      if (typeof body.questionId !== 'string' || !QUESTION_IDS.has(body.questionId)) {
        return c.json({ error: 'invalid_question' }, 400);
      }
      action = { type: 'select', questionId: body.questionId as QuestionId };
      break;
    case 'start':
    case 'close':
    case 'reset':
      action = { type: body.type };
      break;
    case 'reveal':
      action = { type: 'reveal', revealed: body.revealed !== false };
      break;
    default:
      return c.json({ error: 'invalid_action' }, 400);
  }
  const snapshot = await applyHostAction(c.env.DB, action);
  const now = Date.now();
  return c.json({ ok: true, state: { ...toView(snapshot, now), serverNow: now } });
});

app.all('/api/*', (c) => c.json({ error: 'not_found' }, 404));

app.onError((error, c) => {
  console.error(error);
  return c.json({ error: 'server_error' }, 500, NO_STORE);
});

/** Everything else is a static file from `public/`. */
app.all('*', (c) => c.env.ASSETS.fetch(c.req.raw));

export default app;
