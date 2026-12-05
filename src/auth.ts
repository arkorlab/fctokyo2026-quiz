import { withSchema } from './db.ts';

const encoder = new TextEncoder();

function base64url(bytes: Uint8Array): string {
  let binary = '';
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary).replaceAll('+', '-').replaceAll('/', '_').replace(/=+$/u, '');
}

export function randomToken(bytes: number): string {
  return base64url(crypto.getRandomValues(new Uint8Array(bytes)));
}

async function sha256(text: string): Promise<string> {
  return base64url(new Uint8Array(await crypto.subtle.digest('SHA-256', encoder.encode(text))));
}

/** Compares two strings in time that depends on their hashes only, never on where they differ. */
export async function safeEqual(a: string, b: string): Promise<boolean> {
  const [x, y] = await Promise.all([
    crypto.subtle.digest('SHA-256', encoder.encode(a)),
    crypto.subtle.digest('SHA-256', encoder.encode(b)),
  ]);
  const left = new Uint8Array(x);
  const right = new Uint8Array(y);
  let diff = 0;
  for (let i = 0; i < left.length; i++) diff |= left[i]! ^ right[i]!;
  return diff === 0;
}

/* ------------------------------------------------------------------ signing key -------------- */

/**
 * The key that signs participant cookies and tags host sessions. SESSION_SECRET if it is set and
 * long enough; otherwise 32 random bytes generated once and kept in D1. It is never derived from
 * ADMIN_PASSWORD, so a cookie gives nothing to guess the password against offline.
 */
const MIN_SESSION_SECRET_LENGTH = 32;
let storedKey: string | undefined;
const importedKeys = new Map<string, Promise<CryptoKey>>();

async function signingSecret(db: D1Database, configured: string | undefined): Promise<string> {
  if (configured !== undefined && configured.length >= MIN_SESSION_SECRET_LENGTH) return configured;
  if (storedKey !== undefined) return storedKey;
  const candidate = randomToken(32);
  const value = await withSchema(db, async () => {
    const [, read] = await db.batch([
      db.prepare(`INSERT OR IGNORE INTO settings (key, value) VALUES ('signing_key', ?)`).bind(candidate),
      db.prepare(`SELECT value FROM settings WHERE key = 'signing_key'`),
    ]);
    const row = (read!.results as { value: string }[])[0];
    if (row === undefined) throw new Error('signing key missing');
    return row.value;
  });
  storedKey = value;
  return value;
}

async function hmac(secret: string, message: string): Promise<string> {
  let key = importedKeys.get(secret);
  if (key === undefined) {
    key = crypto.subtle.importKey('raw', encoder.encode(secret), { name: 'HMAC', hash: 'SHA-256' }, false, [
      'sign',
    ]);
    importedKeys.set(secret, key);
  }
  const signature = await crypto.subtle.sign('HMAC', await key, encoder.encode(message));
  return base64url(new Uint8Array(signature));
}

export interface SecretEnv {
  readonly DB: D1Database;
  readonly ADMIN_PASSWORD?: string;
  readonly SESSION_SECRET?: string;
}

/* ------------------------------------------------------------------ participants ------------- */

/** A new participant id and the signed cookie value that carries it. */
export async function issueParticipant(env: SecretEnv): Promise<{ id: string; cookie: string }> {
  const id = randomToken(16);
  const secret = await signingSecret(env.DB, env.SESSION_SECRET);
  return { id, cookie: `${id}.${await hmac(secret, `sid:${id}`)}` };
}

/** The participant id in a cookie value, if its signature holds. */
export async function verifyParticipant(env: SecretEnv, value: string | undefined): Promise<string | undefined> {
  if (value === undefined) return undefined;
  const dot = value.indexOf('.');
  if (dot <= 0 || value.length > 200) return undefined;
  const id = value.slice(0, dot);
  const secret = await signingSecret(env.DB, env.SESSION_SECRET);
  return (await safeEqual(await hmac(secret, `sid:${id}`), value.slice(dot + 1))) ? id : undefined;
}

/* ------------------------------------------------------------------ host --------------------- */

/** Shorter passwords leave the host screen locked: a talk's admin page is public. */
export const MIN_ADMIN_PASSWORD_LENGTH = 12;

export function adminPasswordState(env: SecretEnv): 'ok' | 'missing' | 'weak' {
  const password = env.ADMIN_PASSWORD ?? '';
  if (password === '') return 'missing';
  return password.length < MIN_ADMIN_PASSWORD_LENGTH ? 'weak' : 'ok';
}

async function passwordTag(env: SecretEnv): Promise<string> {
  const secret = await signingSecret(env.DB, env.SESSION_SECRET);
  return hmac(secret, `pw:${env.ADMIN_PASSWORD ?? ''}`);
}

export const ADMIN_SESSION_MS = 12 * 60 * 60 * 1000;

/** Opens a host session. The cookie carries a random id; D1 keeps only its SHA-256. */
export async function openAdminSession(env: SecretEnv, now: number): Promise<string> {
  const id = randomToken(32);
  const [idHash, tag] = await Promise.all([sha256(id), passwordTag(env)]);
  await withSchema(env.DB, () =>
    env.DB.batch([
      env.DB.prepare(`DELETE FROM admin_sessions WHERE expires_at <= ?`).bind(now),
      env.DB.prepare(`INSERT INTO admin_sessions (id_hash, pw_tag, expires_at) VALUES (?, ?, ?)`).bind(
        idHash,
        tag,
        now + ADMIN_SESSION_MS,
      ),
    ]),
  );
  return id;
}

/**
 * Whether a cookie value names a live host session opened with the current ADMIN_PASSWORD.
 * Changing the password ends every session; signing out ends this one.
 */
export async function verifyAdminSession(env: SecretEnv, id: string | undefined, now: number): Promise<boolean> {
  if (id === undefined || id.length < 20 || id.length > 100 || adminPasswordState(env) !== 'ok') return false;
  const idHash = await sha256(id);
  const row = await withSchema(env.DB, () =>
    env.DB.prepare(`SELECT pw_tag, expires_at FROM admin_sessions WHERE id_hash = ?`)
      .bind(idHash)
      .first<{ pw_tag: string; expires_at: number }>(),
  );
  if (row === null || row.expires_at <= now) return false;
  return safeEqual(row.pw_tag, await passwordTag(env));
}

export async function closeAdminSession(env: SecretEnv, id: string | undefined): Promise<void> {
  if (id === undefined || id.length > 100) return;
  const idHash = await sha256(id);
  await withSchema(env.DB, () => env.DB.prepare(`DELETE FROM admin_sessions WHERE id_hash = ?`).bind(idHash).run());
}

/* ------------------------------------------------------------------ sign-in limit ------------ */

/** Failed sign-ins allowed per client address in a window, counted in D1 across all isolates. */
const LOGIN_WINDOW_MS = 10 * 60_000;
const LOGIN_MAX_FAILURES = 10;

/** Milliseconds until this address may try again, or 0. */
export async function loginBlockedFor(db: D1Database, ip: string, now: number): Promise<number> {
  const row = await withSchema(db, () =>
    db.prepare(`SELECT count, window_start FROM login_failures WHERE ip = ?`).bind(ip).first<{ count: number; window_start: number }>(),
  );
  if (row === null || row.window_start <= now - LOGIN_WINDOW_MS || row.count < LOGIN_MAX_FAILURES) return 0;
  return row.window_start + LOGIN_WINDOW_MS - now;
}

export async function recordLoginFailure(db: D1Database, ip: string, now: number): Promise<void> {
  await withSchema(db, () =>
    db
      .prepare(
        `INSERT INTO login_failures (ip, count, window_start) VALUES (?1, 1, ?2)
           ON CONFLICT (ip) DO UPDATE SET
             count = CASE WHEN window_start > ?2 - ?3 THEN count + 1 ELSE 1 END,
             window_start = CASE WHEN window_start > ?2 - ?3 THEN window_start ELSE ?2 END`,
      )
      .bind(ip, now, LOGIN_WINDOW_MS)
      .run(),
  );
}

export async function clearLoginFailures(db: D1Database, ip: string): Promise<void> {
  await withSchema(db, () => db.prepare(`DELETE FROM login_failures WHERE ip = ?`).bind(ip).run());
}
