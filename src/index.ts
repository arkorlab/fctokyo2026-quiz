import { Hono, type Context } from 'hono';
import { bodyLimit } from 'hono/body-limit';
import { deleteCookie, getCookie, setCookie } from 'hono/cookie';

import {
  ADMIN_SESSION_MS,
  MIN_ADMIN_PASSWORD_LENGTH,
  adminPasswordState,
  clearLoginFailures,
  closeAdminSession,
  issueParticipant,
  loginBlockedFor,
  openAdminSession,
  randomToken,
  recordLoginFailure,
  safeEqual,
  verifyAdminSession,
  verifyParticipant,
} from './auth.ts';
import {
  applyHostAction,
  castVote,
  getSnapshot,
  heartbeat,
  votesOf,
  type HostAction,
  type Snapshot,
} from './db.ts';
import { adminPage } from './pages/admin.ts';
import { participantPage } from './pages/participant.ts';
import { DURATION_MS, QUESTIONS, QUESTION_IDS, questionById, type Choice, type QuestionId } from './quiz.ts';

interface Env {
  readonly DB: D1Database;
  /** Protects /admin. Unset or shorter than 12 characters, the host controls stay locked. */
  readonly ADMIN_PASSWORD?: string;
  /** Optional, 32+ characters: signs participant cookies. Otherwise a random key kept in D1. */
  readonly SESSION_SECRET?: string;
}

type AppContext = Context<{ Bindings: Env }>;

const SID_MAX_AGE_S = 7 * 24 * 60 * 60;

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

/** Every request body the API accepts is a few dozen bytes of JSON. */
const MAX_BODY_BYTES = 4 * 1024;
const MAX_PASSWORD_LENGTH = 256;
const FAILED_LOGIN_DELAY_MS = 400;

const app = new Hono<{ Bindings: Env }>();

/* ------------------------------------------------------------------ cookies ------------------ */

function isSecure(c: AppContext): boolean {
  return new URL(c.req.url).protocol === 'https:';
}

/**
 * `__Host-` cookies are HTTPS-only, host-only and Path=/, so no subdomain or plain-HTTP response
 * can set or shadow them. Local development over http://127.0.0.1 uses plain names.
 */
function cookieName(c: AppContext, base: 'sid' | 'admin'): string {
  return isSecure(c) ? `__Host-${base}` : `quiz_${base}`;
}

function cookieOptions(c: AppContext, sameSite: 'Lax' | 'Strict', maxAge: number) {
  return { path: '/', httpOnly: true, secure: isSecure(c), sameSite, maxAge } as const;
}

/** The participant's id from its signed cookie, if it has one. */
function currentParticipant(c: AppContext): Promise<string | undefined> {
  return verifyParticipant(c.env, getCookie(c, cookieName(c, 'sid')));
}

/** The participant's id, or a new one whose cookie is set on this response. */
async function ensureParticipant(c: AppContext): Promise<string> {
  const existing = await currentParticipant(c);
  if (existing !== undefined) return existing;
  const { id, cookie } = await issueParticipant(c.env);
  setCookie(c, cookieName(c, 'sid'), cookie, cookieOptions(c, 'Lax', SID_MAX_AGE_S));
  return id;
}

function isHost(c: AppContext): Promise<boolean> {
  return verifyAdminSession(c.env, getCookie(c, cookieName(c, 'admin')), Date.now());
}

/**
 * Failed sign-ins are counted per address. An IPv6 user usually holds a whole /64, so the count
 * is kept per /64 there.
 */
function clientKey(c: AppContext): string {
  const ip = (c.req.header('cf-connecting-ip') ?? 'local').toLowerCase();
  if (!ip.includes(':')) return ip;
  const mapped = /^::ffff:(\d+\.\d+\.\d+\.\d+)$/u.exec(ip);
  if (mapped !== null) return mapped[1]!;
  const [head = '', tail = ''] = ip.split('::');
  const left = head === '' ? [] : head.split(':');
  const right = tail === '' ? [] : tail.split(':');
  const groups = ip.includes('::')
    ? [...left, ...Array<string>(Math.max(0, 8 - left.length - right.length)).fill('0'), ...right]
    : left;
  return `${groups
    .slice(0, 4)
    .map((group) => group.replace(/^0+(?=.)/u, ''))
    .join(':')}::/64`;
}

/* ------------------------------------------------------------------ views -------------------- */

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

/* ------------------------------------------------------------------ headers ------------------ */

/** Sent with every response the Worker makes. Static files get the same from `public/_headers`. */
const COMMON_HEADERS: Readonly<Record<string, string>> = {
  'strict-transport-security': 'max-age=31536000',
  'x-content-type-options': 'nosniff',
  'x-frame-options': 'DENY',
  'referrer-policy': 'same-origin',
  'cross-origin-resource-policy': 'same-origin',
};

/** API responses are data, never documents. */
const API_CSP = "default-src 'none'; frame-ancestors 'none'";

/**
 * The pages' own policy: Q2's shape. Scripts run only with this response's nonce (and what they
 * load); `'self'` is only a fallback for browsers without `'strict-dynamic'`. Trusted Types with
 * no policies at all means no string ever reaches an HTML sink.
 */
function pageCsp(nonce: string): string {
  return [
    "default-src 'self'",
    `script-src 'self' 'nonce-${nonce}' 'strict-dynamic'`,
    "style-src 'self'",
    "img-src 'self'",
    "font-src 'self'",
    "connect-src 'self'",
    "object-src 'none'",
    "base-uri 'none'",
    "form-action 'none'",
    "frame-ancestors 'none'",
    "require-trusted-types-for 'script'",
    "trusted-types 'none'",
  ].join('; ');
}

const PAGE_HEADERS: Readonly<Record<string, string>> = {
  ...COMMON_HEADERS,
  'cross-origin-opener-policy': 'same-origin',
  'cross-origin-embedder-policy': 'require-corp',
  'permissions-policy': 'camera=(), microphone=(), geolocation=(), payment=(), usb=(), fullscreen=(self)',
  // Each response carries its own nonce, so no cache may hand one page to another visitor.
  'cache-control': 'private, no-cache',
  'content-type': 'text/html; charset=utf-8',
};

/* ------------------------------------------------------------------ API guard ---------------- */

app.use('/api/*', async (c, next) => {
  if (c.req.method === 'POST') {
    // State changes come only from this origin's own pages: fetch metadata first, Origin as well.
    const site = c.req.header('sec-fetch-site');
    if (site !== undefined && site !== 'same-origin') return c.json({ error: 'cross_site' }, 403);
    const origin = c.req.header('origin');
    if (origin !== undefined && origin !== new URL(c.req.url).origin) {
      return c.json({ error: 'cross_origin' }, 403);
    }
    if (!/^application\/json\s*(;|$)/iu.test(c.req.header('content-type') ?? '')) {
      return c.json({ error: 'json_required' }, 415);
    }
  }
  await next();
  const headers = c.res.headers;
  for (const [name, value] of Object.entries(COMMON_HEADERS)) headers.set(name, value);
  headers.set('content-security-policy', API_CSP);
  if (!headers.has('cache-control')) headers.set('cache-control', 'no-store');
});

app.post(
  '/api/*',
  bodyLimit({ maxSize: MAX_BODY_BYTES, onError: (c) => c.json({ error: 'payload_too_large' }, 413) }),
);

/** The JSON object in a request body, or an empty one. */
async function readBody(c: AppContext): Promise<Record<string, unknown>> {
  const body: unknown = await c.req.json().catch(() => undefined);
  return typeof body === 'object' && body !== null && !Array.isArray(body) ? (body as Record<string, unknown>) : {};
}

/* ------------------------------------------------------------------ audience API ------------- */

/** The server clock, for the screens to line their countdown up with `endsAt`. */
app.get('/api/time', (c) => c.json({ now: Date.now() }));

/** One state read, for screens that cannot hold a stream open. */
app.get('/api/state', async (c) => {
  const observer = c.req.query('observer') === '1';
  if (!observer && c.req.query('hb') === '1') {
    const sid = await ensureParticipant(c);
    c.executionCtx.waitUntil(heartbeat(c.env.DB, sid, Date.now()).catch(() => undefined));
  }
  const { snapshot } = await getSnapshot(c.env.DB, POLL_MAX_AGE_MS);
  const now = Date.now();
  return c.json({ ...toView(snapshot, now), serverNow: now });
});

/** Server-sent events: the state whenever it changes, and at least every 15 seconds. */
app.get('/api/stream', async (c) => {
  const observer = c.req.query('observer') === '1';
  const sid = observer ? undefined : await ensureParticipant(c);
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

/** This screen's own votes, so a reload keeps showing what it answered. Starts a session. */
app.get('/api/me', async (c) => {
  const sid = await ensureParticipant(c);
  return c.json({ votes: await votesOf(c.env.DB, sid) });
});

/** A vote needs a session the server issued earlier (GET /api/me or the stream). */
app.post('/api/vote', async (c) => {
  const sid = await currentParticipant(c);
  if (sid === undefined) return c.json({ ok: false, error: 'no_session' }, 401);
  const body = await readBody(c);
  const questionId = body.questionId;
  const choice = body.choice;
  if (typeof questionId !== 'string' || !QUESTION_IDS.has(questionId)) {
    return c.json({ ok: false, error: 'invalid_question' }, 400);
  }
  if (choice !== 'safe' && choice !== 'danger') return c.json({ ok: false, error: 'invalid_choice' }, 400);
  const result = await castVote(c.env.DB, sid, questionId as QuestionId, choice as Choice);
  if (result.ok) return c.json({ ok: true, questionId, round: result.round, choice: result.choice });
  if (result.reason === 'already_voted') {
    return c.json({ ok: false, error: 'already_voted', choice: result.choice }, 409);
  }
  return c.json({ ok: false, error: result.reason }, 409);
});

/* ------------------------------------------------------------------ host API ----------------- */

app.get('/api/admin/session', async (c) => {
  const state = adminPasswordState(c.env);
  return c.json({
    configured: state === 'ok',
    ...(state === 'ok' ? {} : { reason: state, minLength: MIN_ADMIN_PASSWORD_LENGTH }),
    authenticated: state === 'ok' && (await isHost(c)),
  });
});

app.post('/api/admin/login', async (c) => {
  const state = adminPasswordState(c.env);
  if (state !== 'ok') return c.json({ error: 'admin_not_configured', reason: state }, 503);
  const db = c.env.DB;
  const key = clientKey(c);
  const now = Date.now();
  const blockedFor = await loginBlockedFor(db, key, now);
  if (blockedFor > 0) {
    const retryAfter = Math.ceil(blockedFor / 1000);
    c.header('retry-after', String(retryAfter));
    return c.json({ error: 'too_many_attempts', retryAfter }, 429);
  }
  const body = await readBody(c);
  const password = typeof body.password === 'string' ? body.password.slice(0, MAX_PASSWORD_LENGTH) : '';
  if (!(await safeEqual(password, c.env.ADMIN_PASSWORD!))) {
    await recordLoginFailure(db, key, now);
    await new Promise((resolve) => setTimeout(resolve, FAILED_LOGIN_DELAY_MS));
    return c.json({ error: 'wrong_password' }, 401);
  }
  const previous = getCookie(c, cookieName(c, 'admin'));
  const [id] = await Promise.all([
    openAdminSession(c.env, now),
    clearLoginFailures(db, key),
    closeAdminSession(c.env, previous),
  ]);
  setCookie(c, cookieName(c, 'admin'), id, cookieOptions(c, 'Strict', ADMIN_SESSION_MS / 1000));
  return c.json({ ok: true });
});

/** Ends the session on the server too, so a copied cookie stops working. */
app.post('/api/admin/logout', async (c) => {
  await closeAdminSession(c.env, getCookie(c, cookieName(c, 'admin')));
  deleteCookie(c, cookieName(c, 'admin'), { path: '/', secure: isSecure(c) });
  return c.json({ ok: true });
});

app.post('/api/admin/action', async (c) => {
  if (adminPasswordState(c.env) !== 'ok') return c.json({ error: 'admin_not_configured' }, 503);
  if (!(await isHost(c))) return c.json({ error: 'unauthorized' }, 401);
  const body = await readBody(c);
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

/* ------------------------------------------------------------------ pages -------------------- */

/**
 * The two pages are rendered here, not served from `public/`, so each response carries its own
 * nonce on every <script> and the matching policy in its header.
 */
function servePage(render: (nonce: string) => string, extra: Record<string, string> = {}): Response {
  const nonce = randomToken(18);
  return new Response(render(nonce), {
    headers: { ...PAGE_HEADERS, ...extra, 'content-security-policy': pageCsp(nonce) },
  });
}

app.get('/', () => servePage(participantPage));
app.get('/admin', () => servePage(adminPage, { 'x-robots-tag': 'noindex' }));
app.get('/admin/', (c) => c.redirect('/admin', 301));
app.get('/index.html', (c) => c.redirect('/', 301));

app.onError((error, c) => {
  console.error(error);
  return c.json({ error: 'server_error' }, 500, {
    ...COMMON_HEADERS,
    'content-security-policy': API_CSP,
    'cache-control': 'no-store',
  });
});

/**
 * Static files in `public/` are served before this Worker runs (with the headers in
 * `public/_headers`), so whatever reaches here does not exist.
 */
app.all('*', (c) =>
  c.text('Not found', 404, { ...COMMON_HEADERS, 'content-security-policy': API_CSP, 'cache-control': 'no-store' }),
);

export default app;
