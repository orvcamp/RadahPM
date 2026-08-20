// backend/weather.js
//
// Best-effort weather auto-fill for daily logs, using Open-Meteo (free,
// no API key required for either geocoding or weather). Two lookups:
//   1. Geocode a project's free-text `location` into lat/long, once,
//      cached on the projects row (geocoding-api.open-meteo.com). No new
//      UI — this runs automatically the first time a log needs weather
//      for that project.
//   2. Daily weather for a given date at those coordinates — the
//      standard forecast endpoint covers today and the recent past, the
//      archive endpoint covers older dates (needed for compiling a
//      master report for a day that already happened). Same request
//      shape, different host, picked automatically based on how many
//      days ago the date is.
//
// This is entirely best-effort: any failure (no location text, no
// geocoding match, weather API down, no coordinates yet) must never
// block daily log creation — same design rule notifyExternal.js already
// follows for notifications ("a notification failure must NEVER break
// the action that triggered it"). Every exported function that touches
// the network catches its own errors and returns null/false rather than
// throwing, so callers never need their own try/catch around this.

const pool = require("./db/pool");

const GEOCODE_URL = "https://geocoding-api.open-meteo.com/v1/search";
const FORECAST_URL = "https://api.open-meteo.com/v1/forecast";
const ARCHIVE_URL = "https://archive-api.open-meteo.com/v1/archive";
const DAILY_PARAMS = "weathercode,temperature_2m_max,temperature_2m_min,precipitation_sum,windspeed_10m_max";

// WMO weather interpretation codes -> short human-readable label.
// https://open-meteo.com/en/docs (see "WMO Weather interpretation codes")
const WMO_LABELS = {
  0: "Clear sky", 1: "Mainly clear", 2: "Partly cloudy", 3: "Overcast",
  45: "Fog", 48: "Depositing rime fog",
  51: "Light drizzle", 53: "Drizzle", 55: "Dense drizzle",
  56: "Light freezing drizzle", 57: "Freezing drizzle",
  61: "Light rain", 63: "Rain", 65: "Heavy rain",
  66: "Light freezing rain", 67: "Freezing rain",
  71: "Light snow", 73: "Snow", 75: "Heavy snow", 77: "Snow grains",
  80: "Light rain showers", 81: "Rain showers", 82: "Violent rain showers",
  85: "Light snow showers", 86: "Snow showers",
  95: "Thunderstorm", 96: "Thunderstorm with hail", 99: "Severe thunderstorm with hail",
};

async function geocodeText(text) {
  const url = `${GEOCODE_URL}?name=${encodeURIComponent(text)}&count=1&language=en&format=json`;
  const res = await fetch(url);
  if (!res.ok) throw new Error(`Geocoding request failed (${res.status})`);
  const data = await res.json();
  const hit = data.results && data.results[0];
  if (!hit) return null;
  return { latitude: hit.latitude, longitude: hit.longitude };
}

/**
 * Ensures a project has cached coordinates, geocoding projects.location
 * on first use. Returns { latitude, longitude } or null if unavailable
 * (no location text, no geocoding match, or a previously-recorded
 * failure). A transient network/API error is NOT cached as a permanent
 * failure — worth retrying on the next log.
 */
async function getProjectCoordinates(projectId) {
  const r = await pool.query(
    "SELECT location, latitude, longitude, geocode_failed FROM projects WHERE id = $1",
    [projectId]
  );
  const row = r.rows[0];
  if (!row) {
    console.log(`[radah-pm] weather: project ${projectId} not found`);
    return null;
  }
  if (row.latitude != null && row.longitude != null) {
    return { latitude: Number(row.latitude), longitude: Number(row.longitude) };
  }
  if (row.geocode_failed) {
    console.log(`[radah-pm] weather: project ${projectId} has a cached geocode failure (location: ${JSON.stringify(row.location)}) — skipping`);
    return null; // already tried and failed — don't hammer the API on every log
  }
  if (!row.location || !row.location.trim()) {
    console.log(`[radah-pm] weather: project ${projectId} has no location text to geocode`);
    await pool.query("UPDATE projects SET geocode_failed = TRUE WHERE id = $1", [projectId]);
    return null;
  }
  try {
    console.log(`[radah-pm] weather: geocoding project ${projectId} location "${row.location}"`);
    const coords = await geocodeText(row.location);
    if (!coords) {
      console.log(`[radah-pm] weather: geocoding found no match for "${row.location}" — caching failure`);
      await pool.query("UPDATE projects SET geocode_failed = TRUE WHERE id = $1", [projectId]);
      return null;
    }
    console.log(`[radah-pm] weather: geocoded "${row.location}" -> ${coords.latitude}, ${coords.longitude}`);
    await pool.query(
      "UPDATE projects SET latitude = $1, longitude = $2, geocoded_at = now(), geocode_failed = FALSE WHERE id = $3",
      [coords.latitude, coords.longitude, projectId]
    );
    return coords;
  } catch (err) {
    console.error("[radah-pm] geocode error:", err.message);
    return null;
  }
}

/**
 * Daily weather for one date at a coordinate. Uses the forecast endpoint
 * (covers today and roughly the past ~80 days) for recent dates, and the
 * historical archive endpoint for anything older — same params, just a
 * different host, since a compiled master report might cover a date from
 * weeks or months ago.
 */
async function fetchDailyWeather(latitude, longitude, dateStr) {
  const daysAgo = Math.floor((Date.now() - new Date(`${dateStr}T00:00:00Z`).getTime()) / 86400000);
  const base = daysAgo > 80 ? ARCHIVE_URL : FORECAST_URL;
  const url =
    `${base}?latitude=${latitude}&longitude=${longitude}&start_date=${dateStr}&end_date=${dateStr}` +
    `&daily=${DAILY_PARAMS}&timezone=auto&temperature_unit=fahrenheit&windspeed_unit=mph&precipitation_unit=inch`;
  console.log(`[radah-pm] weather: fetching ${base.includes("archive") ? "archive" : "forecast"} weather for ${dateStr} at ${latitude},${longitude}`);
  const res = await fetch(url);
  if (!res.ok) throw new Error(`Weather request failed (${res.status})`);
  const data = await res.json();
  const d = data.daily;
  if (!d || !d.time || d.time.length === 0) {
    console.log(`[radah-pm] weather: API returned no daily data for ${dateStr}`);
    return null;
  }
  const code = d.weathercode ? d.weathercode[0] : null;
  return {
    weather: code != null && WMO_LABELS[code] ? WMO_LABELS[code] : null,
    tempHigh: d.temperature_2m_max && d.temperature_2m_max[0] != null ? Math.round(d.temperature_2m_max[0]) : null,
    tempLow: d.temperature_2m_min && d.temperature_2m_min[0] != null ? Math.round(d.temperature_2m_min[0]) : null,
    precipitation:
      d.precipitation_sum && d.precipitation_sum[0] != null ? `${d.precipitation_sum[0]}" (auto)` : null,
    wind: d.windspeed_10m_max && d.windspeed_10m_max[0] != null ? `${Math.round(d.windspeed_10m_max[0])} mph (auto)` : null,
  };
}

/**
 * Best-effort: if a daily log's weather fields are all still empty,
 * fetches and fills them in from the project's location + the log's
 * date, and marks weather_auto_filled so the edit UI can lock those
 * specific fields (per product decision — auto-filled weather is treated
 * as an authoritative record, not just a starting suggestion). Never
 * throws. Returns true if it filled something, false otherwise (missing
 * coordinates, API failure, or the log already had weather entered).
 */
async function applyWeatherIfMissing(logId, projectId, logDate) {
  try {
    const logRes = await pool.query(
      "SELECT weather, temp_high, temp_low, precipitation, wind FROM daily_logs WHERE id = $1",
      [logId]
    );
    const log = logRes.rows[0];
    if (!log) {
      console.log(`[radah-pm] weather: log ${logId} not found`);
      return false;
    }
    const alreadyHasWeather = log.weather || log.temp_high != null || log.temp_low != null || log.precipitation || log.wind;
    if (alreadyHasWeather) {
      console.log(`[radah-pm] weather: log ${logId} already has weather entered, skipping auto-fill`);
      return false;
    }

    const coords = await getProjectCoordinates(projectId);
    if (!coords) {
      console.log(`[radah-pm] weather: no coordinates available for project ${projectId}, skipping log ${logId}`);
      return false;
    }

    const weather = await fetchDailyWeather(coords.latitude, coords.longitude, String(logDate).slice(0, 10));
    if (!weather) {
      console.log(`[radah-pm] weather: no weather data returned for log ${logId}`);
      return false;
    }

    await pool.query(
      `UPDATE daily_logs SET
         weather = COALESCE($1, weather), temp_high = COALESCE($2, temp_high),
         temp_low = COALESCE($3, temp_low), precipitation = COALESCE($4, precipitation),
         wind = COALESCE($5, wind), weather_auto_filled = TRUE
       WHERE id = $6`,
      [weather.weather, weather.tempHigh, weather.tempLow, weather.precipitation, weather.wind, logId]
    );
    console.log(`[radah-pm] weather: auto-filled log ${logId} — ${weather.weather}, ${weather.tempHigh}/${weather.tempLow}, precip ${weather.precipitation}`);
    return true;
  } catch (err) {
    console.error("[radah-pm] weather auto-fill error:", err.message);
    return false;
  }
}

module.exports = { getProjectCoordinates, fetchDailyWeather, applyWeatherIfMissing };
