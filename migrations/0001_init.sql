-- Quiz state: a single row holding the question on screen, the voting window and whether the
-- answer is shown. `version` goes up on every host action so clients can tell what changed.
CREATE TABLE IF NOT EXISTS quiz_state (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  question_id TEXT NOT NULL DEFAULT 'q1',
  status TEXT NOT NULL DEFAULT 'idle' CHECK (status IN ('idle', 'open', 'closed')),
  started_at INTEGER,
  ends_at INTEGER,
  revealed INTEGER NOT NULL DEFAULT 0,
  version INTEGER NOT NULL DEFAULT 0
);

-- One counter per question. "票リセット" moves a question to its next round: votes of earlier
-- rounds stay in the table but are no longer counted, and everyone may vote again.
CREATE TABLE IF NOT EXISTS rounds (
  question_id TEXT PRIMARY KEY,
  round INTEGER NOT NULL DEFAULT 1
);

-- One vote per session, question and round: the primary key is what refuses a second vote.
CREATE TABLE IF NOT EXISTS votes (
  question_id TEXT NOT NULL,
  round INTEGER NOT NULL,
  session_id TEXT NOT NULL,
  choice TEXT NOT NULL CHECK (choice IN ('safe', 'danger')),
  created_at INTEGER NOT NULL,
  PRIMARY KEY (question_id, round, session_id)
) WITHOUT ROWID;

CREATE INDEX IF NOT EXISTS votes_tally ON votes (question_id, round, choice);
CREATE INDEX IF NOT EXISTS votes_session ON votes (session_id);

-- Participants seen recently: each open participant screen refreshes its row every 20 seconds.
CREATE TABLE IF NOT EXISTS participants (
  session_id TEXT PRIMARY KEY,
  last_seen INTEGER NOT NULL
) WITHOUT ROWID;

CREATE INDEX IF NOT EXISTS participants_seen ON participants (last_seen);

INSERT OR IGNORE INTO quiz_state (id) VALUES (1);
INSERT OR IGNORE INTO rounds (question_id, round) VALUES ('q1', 1), ('q2', 1), ('q3', 1);
