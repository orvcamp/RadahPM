-- ============================================================
-- RADAH PM PLATFORM — Phase 10 Migration: WEATHER AUTO-FILL
-- ============================================================
-- Additive and idempotent.
--
-- projects gets a cached lat/long, geocoded on first use from the
-- existing free-text `location` column via Open-Meteo's geocoding API
-- (see backend/weather.js) — no new UI, no manual pinning. geocode_failed
-- records a failed attempt (empty location, no match) so we don't retry
-- on every single log; a transient API error is NOT cached here (worth
-- retrying next time), only a genuine "couldn't resolve this address."
--
-- daily_logs gets weather_auto_filled: once weather is pulled in
-- automatically, those specific fields (weather, temp_high, temp_low,
-- precipitation, wind) become locked from further editing — enforced in
-- routes/dailylogs.js's PATCH handler, not here. weatherDelay and the
-- legacy free-text `temperature` field are untouched by this lock, since
-- those stay staff judgment calls either way.
-- ============================================================

ALTER TABLE projects ADD COLUMN IF NOT EXISTS latitude NUMERIC(9,6);
ALTER TABLE projects ADD COLUMN IF NOT EXISTS longitude NUMERIC(9,6);
ALTER TABLE projects ADD COLUMN IF NOT EXISTS geocoded_at TIMESTAMPTZ;
ALTER TABLE projects ADD COLUMN IF NOT EXISTS geocode_failed BOOLEAN NOT NULL DEFAULT FALSE;

ALTER TABLE daily_logs ADD COLUMN IF NOT EXISTS weather_auto_filled BOOLEAN NOT NULL DEFAULT FALSE;
