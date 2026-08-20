// backend/scripts/debug-weather.js
//
// Diagnoses why weather auto-fill isn't working for a specific project.
// Prints the project's current geocoding state, attempts a fresh geocode
// if needed, and attempts a real weather fetch for a given date —
// showing exactly which step succeeds or fails, rather than guessing.
//
// Note: this runs from wherever you execute it (your own machine), not
// from Railway. It tests real network + the real production database,
// which will reveal a genuine geocoding/API problem — but if everything
// here succeeds and it's STILL not working in production, that would
// point to something specific to Railway's environment (worth flagging
// back if that's what happens).
//
// Usage:
//   node scripts/debug-weather.js <projectId> [YYYY-MM-DD]
// (date defaults to today if omitted)

require("dotenv").config();
const pool = require("../db/pool");
const { getProjectCoordinates, fetchDailyWeather } = require("../weather");

async function main() {
  const [, , projectId, dateArg] = process.argv;
  if (!projectId) {
    console.error("Usage: node scripts/debug-weather.js <projectId> [YYYY-MM-DD]");
    process.exit(1);
  }
  const dateStr = dateArg || new Date().toISOString().slice(0, 10);

  console.log(`\n=== Project lookup ===`);
  const projectRes = await pool.query(
    "SELECT id, name, location, latitude, longitude, geocoded_at, geocode_failed FROM projects WHERE id = $1",
    [projectId]
  );
  const project = projectRes.rows[0];
  if (!project) {
    console.error(`No project found with id ${projectId}`);
    process.exit(1);
  }
  console.log(`Name:            ${project.name}`);
  console.log(`Location text:   ${JSON.stringify(project.location)}`);
  console.log(`Cached lat/lng:  ${project.latitude}, ${project.longitude}`);
  console.log(`Geocoded at:     ${project.geocoded_at}`);
  console.log(`geocode_failed:  ${project.geocode_failed}`);

  if (project.geocode_failed) {
    console.log(`\n⚠️  This project has a CACHED geocode failure. Auto-fill will keep`);
    console.log(`    silently skipping it until this flag is cleared. To force a fresh`);
    console.log(`    attempt, run:`);
    console.log(`    UPDATE projects SET geocode_failed = FALSE WHERE id = '${projectId}';`);
    console.log(`    (via a one-off script, same pattern as this one) and re-run this diagnostic.`);
  }

  console.log(`\n=== Geocoding / coordinates ===`);
  const coords = await getProjectCoordinates(projectId);
  if (!coords) {
    console.log(`❌ No coordinates available (see the log lines above from getProjectCoordinates for why).`);
    console.log(`   Most likely causes: empty/unrecognizable location text, or a cached failure (see above).`);
    await pool.end();
    return;
  }
  console.log(`✓ Coordinates: ${coords.latitude}, ${coords.longitude}`);

  console.log(`\n=== Weather fetch for ${dateStr} ===`);
  try {
    const weather = await fetchDailyWeather(coords.latitude, coords.longitude, dateStr);
    if (!weather) {
      console.log(`❌ Weather API responded but returned no usable daily data for this date.`);
    } else {
      console.log(`✓ Weather: ${JSON.stringify(weather, null, 2)}`);
    }
  } catch (err) {
    console.log(`❌ Weather fetch threw an error: ${err.message}`);
  }

  await pool.end();
}

main().catch((err) => {
  console.error("FAILED:", err);
  process.exitCode = 1;
  pool.end();
});
