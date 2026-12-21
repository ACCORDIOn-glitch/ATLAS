-- Department Attendance (Financial Technology, FUTA) — Cloudflare D1 schema
-- Apply: wrangler d1 execute department-attendance --remote --file=migrations/schema.sql

PRAGMA foreign_keys = ON;

CREATE TABLE IF NOT EXISTS governor (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  pin_hash TEXT NOT NULL,
  pin_salt TEXT NOT NULL,
  failed_attempts INTEGER NOT NULL DEFAULT 0,
  locked_until INTEGER NOT NULL DEFAULT 0,
  created_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS class_students (
  matric TEXT PRIMARY KEY,               -- normalised: uppercase, no spaces
  full_name TEXT NOT NULL,
  created_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS student_accounts (
  matric TEXT PRIMARY KEY REFERENCES class_students(matric) ON DELETE CASCADE,
  pin_hash TEXT NOT NULL,
  pin_salt TEXT NOT NULL,
  signature TEXT NOT NULL,               -- data URL PNG, size-limited server-side
  device_id TEXT NOT NULL,               -- bound device fingerprint
  status TEXT NOT NULL DEFAULT 'pending',-- pending | active
  failed_attempts INTEGER NOT NULL DEFAULT 0,
  locked_until INTEGER NOT NULL DEFAULT 0,
  created_at INTEGER NOT NULL,
  approved_at INTEGER
);

CREATE TABLE IF NOT EXISTS lecturers (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  full_name TEXT NOT NULL,
  course TEXT NOT NULL DEFAULT '',
  whatsapp TEXT NOT NULL DEFAULT '',
  code_hash TEXT NOT NULL,
  code_salt TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'pending',-- pending | approved | rejected | revoked
  failed_attempts INTEGER NOT NULL DEFAULT 0,
  locked_until INTEGER NOT NULL DEFAULT 0,
  created_at INTEGER NOT NULL,
  decided_at INTEGER
);

CREATE TABLE IF NOT EXISTS sessions (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  course TEXT NOT NULL,
  venue TEXT NOT NULL DEFAULT '',
  lecturer_name TEXT NOT NULL DEFAULT '',
  centre_lat REAL NOT NULL,
  centre_lng REAL NOT NULL,
  radius_m INTEGER NOT NULL DEFAULT 60,
  code_secret TEXT NOT NULL,             -- server-only, never sent to students/lecturers
  opens_at INTEGER NOT NULL,
  closes_at INTEGER NOT NULL,
  closed_at INTEGER,
  created_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS checkins (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  session_id INTEGER NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
  matric TEXT NOT NULL,
  full_name TEXT NOT NULL,
  signature TEXT NOT NULL DEFAULT '',
  distance_m INTEGER,
  device_id TEXT NOT NULL DEFAULT '',
  status TEXT NOT NULL DEFAULT 'present',-- present | pending | rejected
  flag_reason TEXT NOT NULL DEFAULT '',
  source TEXT NOT NULL DEFAULT 'student',-- student | governor_override
  created_at INTEGER NOT NULL,
  decided_at INTEGER,
  UNIQUE(session_id, matric)
);
CREATE INDEX IF NOT EXISTS idx_checkins_session ON checkins(session_id, status);

CREATE TABLE IF NOT EXISTS audit_log (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  actor TEXT NOT NULL,                   -- governor | student | lecturer | system
  action TEXT NOT NULL,
  detail TEXT NOT NULL DEFAULT '',
  created_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_audit_time ON audit_log(created_at DESC);

CREATE TABLE IF NOT EXISTS notifications (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  lecturer_id INTEGER NOT NULL REFERENCES lecturers(id) ON DELETE CASCADE,
  kind TEXT NOT NULL,                    -- session_open | session_close | governor_action
  message TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'queued', -- queued | sent
  created_at INTEGER NOT NULL,
  sent_at INTEGER
);
CREATE INDEX IF NOT EXISTS idx_notifications_lecturer ON notifications(lecturer_id, status);

CREATE TABLE IF NOT EXISTS rate_limits (
  bucket TEXT PRIMARY KEY,               -- e.g. code:<sessionId>:<matric>
  attempts INTEGER NOT NULL DEFAULT 0,
  window_start INTEGER NOT NULL
);
