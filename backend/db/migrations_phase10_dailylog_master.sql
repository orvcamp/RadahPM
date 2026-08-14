-- ============================================================
-- RADAH PM PLATFORM — Phase 10 Migration: MASTER DAILY LOGS
-- ============================================================
-- Additive and idempotent. A "master" daily log is just a normal
-- daily_logs row (same table, same fields) with is_master = TRUE — not a
-- new entity. This keeps every existing daily-log feature (manpower,
-- photos/attachments, PDF export, edit history) working on master logs
-- for free, since they're the same row shape.
--
-- Visibility change (enforced in routes/dailylogs.js, not here): clients
-- will only see logs where is_master = TRUE AND published_at IS NOT NULL.
-- Staff and trade partners keep seeing everything, since internal
-- collaboration needs the raw sub-submitted logs visible.
--
-- published_at NULL = draft (staff-only, even though is_master = TRUE) —
-- lets staff compile-and-review before a client ever sees it.
--
-- compiled_from_log_ids is a plain UUID[] (not a join table) — this is
-- traceability for staff review ("which sub logs fed this"), not a
-- constraint that needs referential integrity; a source log being later
-- deleted shouldn't block or cascade against the master that was compiled
-- from it.
-- ============================================================

ALTER TABLE daily_logs ADD COLUMN IF NOT EXISTS is_master BOOLEAN NOT NULL DEFAULT FALSE;
ALTER TABLE daily_logs ADD COLUMN IF NOT EXISTS published_at TIMESTAMPTZ;
ALTER TABLE daily_logs ADD COLUMN IF NOT EXISTS compiled_from_log_ids UUID[];

CREATE INDEX IF NOT EXISTS idx_daily_logs_master ON daily_logs(project_id, log_date, is_master);
