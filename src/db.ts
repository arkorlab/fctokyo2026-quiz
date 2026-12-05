import { DURATION_MS, GRACE_MS, QUESTIONS, type Choice, type QuestionId } from './quiz.ts';

/**
 * The same statements as `migrations/*.sql`, one per entry. Arkor applies the migration on
 * deploy; this copy creates the tables if a request ever finds them missing (a fresh local
 * database, or a database bound without its migrations), so the app never needs a manual step.
 */
const SCHEMA: readonly string[] = [
  `CREATE TABLE IF NOT EXISTS quiz_state (id INTEGER PRIMARY KEY CHECK (id = 1), question_id TEXT NOT NULL DEFAULT 'q1', status TEXT NOT NULL DEFAULT 'idle' CHECK (status IN ('idle', 'open', 'closed')), started_at INTEGER, ends_at INTEGER, revealed INTEGER NOT NULL DEFAULT 0, version INTEGER NOT NULL DEFAULT 0)`,
  `CREATE TABLE IF NOT EXISTS rounds (question_id TEXT PRIMARY KEY, round INTEGER NOT NULL DEFAULT 1)`,
  `CREATE TABLE IF NOT EXISTS votes (question_id TEXT NOT NULL, round INTEGER NOT NULL, session_id TEXT NOT NULL, choice TEXT NOT NULL CHECK (choice IN ('safe', 'danger')), created_at INTEGER NOT NULL, PRIMARY KEY (question_id, round, session_id)) WITHOUT ROWID`,
  `CREATE INDEX IF NOT EXISTS votes_tally ON votes (question_id, round, choice)`,
  `CREATE INDEX IF NOT EXISTS votes_session ON votes (session_id)`,
  `CREATE TABLE IF NOT EXISTS participants (session_id TEXT PRIMARY KEY, last_seen INTEGER NOT NULL) WITHOUT ROWID`,
  `CREATE INDEX IF NOT EXISTS participants_seen ON participants (last_seen)`,
  `CREATE TABLE IF NOT EXISTS settings (key TEXT PRIMARY KEY, value TEXT NOT NULL) WITHOUT ROWID`,
  `CREATE TABLE IF NOT EXISTS admin_sessions (id_hash TEXT PRIMARY KEY, pw_tag TEXT NOT NULL, expires_at INTEGER NOT NULL) WITHOUT ROWID`,
  `CREATE TABLE IF NOT EXISTS login_failures (ip TEXT PRIMARY KEY, count INTEGER NOT NULL, window_start INTEGER NOT NULL) WITHOUT ROWID`,
  `INSERT OR IGNORE INTO quiz_state (id) VALUES (1)`,
  `INSERT OR IGNORE INTO rounds (question_id, round) VALUES ${QUESTIONS.map((q) => `('${q.id}', 1)`).join(', ')}`,
];

export async function applySchema(db: D1Database): Promise<void> {
  await db.batch(SCHEMA.map((sql) => db.prepare(sql)));
}

/** Runs `fn`, and once more after creating the schema if it failed for a missing table. */
export async function withSchema<T>(db: D1Database, fn: () => Promise<T>): Promise<T> {
  try {
    return await fn();
  } catch (error) {
    if (!/no such table/i.test(String(error))) throw error;
    await applySchema(db);
    return fn();
  }
}

/** A participant counts as present if their screen checked in within this window. */
export const PARTICIPANT_WINDOW_MS = 45_000;

export interface Snapshot {
  readonly questionId: QuestionId;
  readonly status: 'idle' | 'open' | 'closed';
  readonly startedAt: number | null;
  readonly endsAt: number | null;
  readonly revealed: boolean;
  readonly version: number;
  readonly round: number;
  readonly counts: Readonly<Record<Choice, number>>;
  readonly participants: number;
  /** When the read that produced this snapshot started. */
  readonly readAt: number;
}

interface StateRow {
  question_id: QuestionId;
  status: 'idle' | 'open' | 'closed';
  started_at: number | null;
  ends_at: number | null;
  revealed: number;
  version: number;
  round: number;
}

/** Reads everything a screen shows in one round trip (a D1 batch is one transaction). */
export async function readSnapshot(db: D1Database): Promise<Snapshot> {
  const readAt = Date.now();
  return withSchema(db, async () => {
    const [state, tally, present] = await db.batch([
      db.prepare(
        `SELECT s.question_id, s.status, s.started_at, s.ends_at, s.revealed, s.version, r.round
           FROM quiz_state s JOIN rounds r ON r.question_id = s.question_id WHERE s.id = 1`,
      ),
      db.prepare(
        `SELECT v.choice AS choice, COUNT(*) AS n
           FROM quiz_state s
           JOIN rounds r ON r.question_id = s.question_id
           JOIN votes v ON v.question_id = s.question_id AND v.round = r.round
          WHERE s.id = 1
          GROUP BY v.choice`,
      ),
      db.prepare(`SELECT COUNT(*) AS n FROM participants WHERE last_seen > ?`).bind(
        readAt - PARTICIPANT_WINDOW_MS,
      ),
    ]);
    const row = (state!.results as StateRow[])[0];
    if (row === undefined) {
      // The state row is seeded by the schema; a database without it gets it now.
      throw new Error('no such table: quiz_state row missing');
    }
    const counts: Record<Choice, number> = { safe: 0, danger: 0 };
    for (const r of tally!.results as { choice: Choice; n: number }[]) counts[r.choice] = r.n;
    const participants = (present!.results as { n: number }[])[0]?.n ?? 0;
    return {
      questionId: row.question_id,
      status: row.status,
      startedAt: row.started_at,
      endsAt: row.ends_at,
      revealed: row.revealed === 1,
      version: row.version,
      round: row.round,
      counts,
      participants,
      readAt,
    };
  });
}

/**
 * Isolate-wide snapshot cache. Every stream and poll in this isolate reads from it, so the number
 * of D1 reads depends on the number of isolates, not on the number of people watching. Only plain
 * data is shared between requests: each request does its own I/O.
 */
let cached: Snapshot | undefined;
let refreshStartedAt = 0;

export function rememberSnapshot(snapshot: Snapshot): void {
  if (cached === undefined || snapshot.readAt >= cached.readAt) cached = snapshot;
}

export async function getSnapshot(
  db: D1Database,
  maxAgeMs: number,
): Promise<{ snapshot: Snapshot; queried: boolean }> {
  const now = Date.now();
  if (cached !== undefined && now - cached.readAt < maxAgeMs) {
    return { snapshot: cached, queried: false };
  }
  // Another request in this isolate is already reading: serve what we have meanwhile.
  if (cached !== undefined && refreshStartedAt !== 0 && now - refreshStartedAt < 3_000) {
    return { snapshot: cached, queried: false };
  }
  refreshStartedAt = now;
  try {
    const snapshot = await readSnapshot(db);
    rememberSnapshot(snapshot);
    return { snapshot: cached ?? snapshot, queried: true };
  } catch (error) {
    if (cached !== undefined) return { snapshot: cached, queried: true };
    throw error;
  } finally {
    if (refreshStartedAt === now) refreshStartedAt = 0;
  }
}

export async function heartbeat(db: D1Database, sessionId: string, now: number): Promise<void> {
  await withSchema(db, () =>
    db
      .prepare(
        `INSERT INTO participants (session_id, last_seen) VALUES (?, ?)
           ON CONFLICT (session_id) DO UPDATE SET last_seen = excluded.last_seen`,
      )
      .bind(sessionId, now)
      .run(),
  );
}

export type VoteResult =
  | { readonly ok: true; readonly choice: Choice; readonly round: number }
  | { readonly ok: false; readonly reason: 'already_voted'; readonly choice: Choice }
  | { readonly ok: false; readonly reason: 'closed' | 'wrong_question' };

/**
 * Records a vote only if the question is the one on screen and its window is open by the server's
 * clock. The check and the insert are one statement, so a vote cannot slip in after a close.
 */
export async function castVote(
  db: D1Database,
  sessionId: string,
  questionId: QuestionId,
  choice: Choice,
): Promise<VoteResult> {
  const now = Date.now();
  return withSchema(db, async () => {
    const [insert, current] = await db.batch([
      db
        .prepare(
          `INSERT OR IGNORE INTO votes (question_id, round, session_id, choice, created_at)
           SELECT s.question_id, r.round, ?1, ?2, ?3
             FROM quiz_state s JOIN rounds r ON r.question_id = s.question_id
            WHERE s.id = 1 AND s.question_id = ?4 AND s.status = 'open' AND ?3 < s.ends_at + ?5`,
        )
        .bind(sessionId, choice, now, questionId, GRACE_MS),
      db
        .prepare(
          `SELECT s.question_id AS question_id, r.round AS round, v.choice AS choice
             FROM quiz_state s
             JOIN rounds r ON r.question_id = s.question_id
             LEFT JOIN votes v ON v.question_id = s.question_id AND v.round = r.round AND v.session_id = ?1
            WHERE s.id = 1`,
        )
        .bind(sessionId),
    ]);
    const row = (current!.results as { question_id: string; round: number; choice: Choice | null }[])[0];
    if ((insert!.meta.changes ?? 0) > 0 && row !== undefined) {
      return { ok: true, choice, round: row.round };
    }
    if (row === undefined || row.question_id !== questionId) return { ok: false, reason: 'wrong_question' };
    if (row.choice !== null) return { ok: false, reason: 'already_voted', choice: row.choice };
    return { ok: false, reason: 'closed' };
  });
}

/** This session's votes in the current round of each question, to restore a reloaded screen. */
export async function votesOf(
  db: D1Database,
  sessionId: string,
): Promise<{ questionId: QuestionId; round: number; choice: Choice }[]> {
  return withSchema(db, async () => {
    const { results } = await db
      .prepare(
        `SELECT v.question_id AS questionId, v.round AS round, v.choice AS choice
           FROM votes v JOIN rounds r ON r.question_id = v.question_id AND r.round = v.round
          WHERE v.session_id = ?`,
      )
      .bind(sessionId)
      .all<{ questionId: QuestionId; round: number; choice: Choice }>();
    return results;
  });
}

export type HostAction =
  | { readonly type: 'select'; readonly questionId: QuestionId }
  | { readonly type: 'start' }
  | { readonly type: 'close' }
  | { readonly type: 'reveal'; readonly revealed: boolean }
  | { readonly type: 'reset' };

function hostStatements(db: D1Database, action: HostAction, now: number): D1PreparedStatement[] {
  switch (action.type) {
    case 'select':
      return [
        db
          .prepare(
            `UPDATE quiz_state SET question_id = ?, status = 'idle', started_at = NULL, ends_at = NULL,
                    revealed = 0, version = version + 1 WHERE id = 1`,
          )
          .bind(action.questionId),
      ];
    case 'start':
      return [
        db
          .prepare(
            `UPDATE quiz_state SET status = 'open', started_at = ?1, ends_at = ?1 + ?2, revealed = 0,
                    version = version + 1 WHERE id = 1`,
          )
          .bind(now, DURATION_MS),
      ];
    case 'close':
      return [
        db
          .prepare(
            `UPDATE quiz_state SET status = 'closed', ends_at = MIN(COALESCE(ends_at, ?1), ?1),
                    version = version + 1 WHERE id = 1 AND status = 'open'`,
          )
          .bind(now),
      ];
    case 'reveal':
      return [
        // Revealing also ends voting, so nobody can answer after seeing the answer.
        db
          .prepare(
            `UPDATE quiz_state SET status = CASE WHEN status = 'open' THEN 'closed' ELSE status END,
                    ends_at = CASE WHEN status = 'open' THEN MIN(COALESCE(ends_at, ?1), ?1) ELSE ends_at END,
                    revealed = ?2, version = version + 1 WHERE id = 1`,
          )
          .bind(now, action.revealed ? 1 : 0),
      ];
    case 'reset':
      return [
        db.prepare(
          `UPDATE rounds SET round = round + 1
            WHERE question_id = (SELECT question_id FROM quiz_state WHERE id = 1)`,
        ),
        db.prepare(
          `UPDATE quiz_state SET status = 'idle', started_at = NULL, ends_at = NULL, revealed = 0,
                  version = version + 1 WHERE id = 1`,
        ),
      ];
  }
}

export async function applyHostAction(db: D1Database, action: HostAction): Promise<Snapshot> {
  const now = Date.now();
  await withSchema(db, () => db.batch(hostStatements(db, action, now)));
  const snapshot = await readSnapshot(db);
  rememberSnapshot(snapshot);
  return snapshot;
}
