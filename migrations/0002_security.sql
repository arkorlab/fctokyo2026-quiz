-- Server-side secrets and sessions, so nothing is derived from ADMIN_PASSWORD.

-- A random signing key for participant cookies, generated once on first use (unless the
-- SESSION_SECRET variable is set).
CREATE TABLE IF NOT EXISTS settings (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL
) WITHOUT ROWID;

-- Host sessions. The cookie holds a random id; only its SHA-256 is stored. `pw_tag` ties the
-- session to the password it was opened with, so changing ADMIN_PASSWORD ends every session.
CREATE TABLE IF NOT EXISTS admin_sessions (
  id_hash TEXT PRIMARY KEY,
  pw_tag TEXT NOT NULL,
  expires_at INTEGER NOT NULL
) WITHOUT ROWID;

-- Failed host sign-ins per client address, for a rate limit shared by every isolate.
CREATE TABLE IF NOT EXISTS login_failures (
  ip TEXT PRIMARY KEY,
  count INTEGER NOT NULL,
  window_start INTEGER NOT NULL
) WITHOUT ROWID;
