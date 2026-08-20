// backend/routes/dailylogs.js
//
// Per-project daily field reports. Multiple entries per day allowed.
//
// Permissions:
//   - admin/staff : create, edit, delete any log; view all.
//   - trade_partner: create logs; edit/delete ONLY their own; view all on
//                    projects they belong to. (First trade-partner-writable module.)
//   - client      : view only.
//
// Photos reuse the Documents R2 pipeline: uploading a log photo creates a
// normal project document (in the documents table / R2 bucket) and links it
// to the log via daily_log_photos. So a log photo also appears in Documents.

const express = require("express");
const crypto = require("crypto");
const PDFDocument = require("pdfkit");
const { PassThrough } = require("stream");
const pool = require("../db/pool");
const { requireAuth, requireRole, isInternal } = require("../middleware/auth");
const { userCanAccessProject, resourceProjectId } = require("./projects");
const r2 = require("../db/r2");
const mail = require("../mail");
const sharp = require("sharp");
const { formatDateTime, formatDate } = require("../dateFormat");
const { notifyProject } = require("../notify");
const { applyWeatherIfMissing } = require("../weather");
const APP_NAME = process.env.APP_NAME || "MangoDoe";
const { requireModule } = require("../orgModules");

const router = express.Router();

// --- org-isolation guards (Phase 3 A2) ---
function guardProject(req, res, next) {
  userCanAccessProject(req.user, req.params.projectId)
    .then((ok) => (ok ? next() : res.status(403).json({ error: "You do not have access to this project." })))
    .catch(next);
}
function guardResource(table) {
  return async (req, res, next) => {
    try {
      const pid = await resourceProjectId(table, req.params.id);
      if (!pid || !(await userCanAccessProject(req.user, pid))) {
        return res.status(404).json({ error: "Not found." });
      }
      next();
    } catch (e) { next(e); }
  };
}

function requireR2(req, res, next) {
  if (!r2.isConfigured) {
    return res.status(503).json({ error: "Photo storage is not configured yet. Please contact your administrator." });
  }
  next();
}

function buildStorageKey(projectId, fileName) {
  const safeName = (fileName || "photo").replace(/[^a-zA-Z0-9._-]/g, "_").slice(0, 120);
  return `projects/${projectId}/${crypto.randomUUID()}-${safeName}`;
}

function mapLog(row, photos, manpower) {
  return {
    id: row.id,
    projectId: row.project_id,
    logDate: row.log_date,
    // site times
    timeOnSite: row.time_on_site,
    timeOffSite: row.time_off_site,
    // weather
    weather: row.weather,
    temperature: row.temperature,
    tempHigh: row.temp_high,
    tempLow: row.temp_low,
    precipitation: row.precipitation,
    wind: row.wind,
    weatherDelay: row.weather_delay === true,
    // work
    workPerformed: row.work_performed,
    plannedWork: row.planned_work,
    crewCount: row.crew_count,
    equipment: row.equipment,
    // site activity
    deliveries: row.deliveries,
    visitors: row.visitors,
    inspections: row.inspections,
    // safety
    safetyIncidents: row.safety_incidents,
    safetyObservations: row.safety_observations,
    toolboxTalk: row.toolbox_talk,
    // issues
    delays: row.delays,
    notes: row.notes,
    // meta
    createdById: row.created_by,
    createdByName: row.created_by_name || null,
    createdAt: row.created_at,
    manpower: manpower || [],
    // "photos" kept for backwards compatibility; these are attachments of any type
    photos: photos || [],
    attachments: photos || [],
    // master log (Radah-curated daily report, distinct from raw sub-submitted logs)
    isMaster: row.is_master === true,
    publishedAt: row.published_at,
    compiledFromLogIds: row.compiled_from_log_ids || [],
    weatherAutoFilled: row.weather_auto_filled === true,
  };
}

// Fields shared by create + update (body key -> column).
const LOG_FIELDS = {
  logDate: "log_date",
  timeOnSite: "time_on_site",
  timeOffSite: "time_off_site",
  weather: "weather",
  temperature: "temperature",
  tempHigh: "temp_high",
  tempLow: "temp_low",
  precipitation: "precipitation",
  wind: "wind",
  weatherDelay: "weather_delay",
  workPerformed: "work_performed",
  plannedWork: "planned_work",
  crewCount: "crew_count",
  equipment: "equipment",
  deliveries: "deliveries",
  visitors: "visitors",
  inspections: "inspections",
  safetyIncidents: "safety_incidents",
  safetyObservations: "safety_observations",
  toolboxTalk: "toolbox_talk",
  delays: "delays",
  notes: "notes",
};

const INT_FIELDS = new Set(["crewCount", "tempHigh", "tempLow"]);

function coerce(bodyKey, value) {
  if (value === "" || value === undefined) return null;
  if (bodyKey === "weatherDelay") return value === true || value === "true";
  if (INT_FIELDS.has(bodyKey)) {
    if (value === null) return null;
    const n = Number(value);
    if (!Number.isInteger(n)) throw new Error(`${bodyKey} must be a whole number.`);
    if (bodyKey === "crewCount" && n < 0) throw new Error("Crew count must be 0 or more.");
    return n;
  }
  return value === null ? null : value;
}

// Replace a log's manpower rows (simple + predictable).
async function replaceManpower(client, logId, rows) {
  await client.query("DELETE FROM daily_log_manpower WHERE daily_log_id = $1", [logId]);
  if (!Array.isArray(rows) || rows.length === 0) return;
  let order = 0;
  for (const r of rows) {
    const workers = Number(r.workers || 0);
    if (!Number.isInteger(workers) || workers < 0) throw new Error("Manpower workers must be a whole number (>= 0).");
    const hours = r.hours === "" || r.hours === undefined || r.hours === null ? null : Number(r.hours);
    if (hours !== null && (Number.isNaN(hours) || hours < 0)) throw new Error("Manpower hours must be a positive number.");
    await client.query(
      `INSERT INTO daily_log_manpower (daily_log_id, company, trade, workers, hours, notes, sort_order)
       VALUES ($1,$2,$3,$4,$5,$6,$7)`,
      [logId, r.company || null, r.trade || null, workers, hours, r.notes || null, order++]
    );
  }
}

async function manpowerFor(logIds) {
  if (!logIds.length) return {};
  const r = await pool.query(
    "SELECT * FROM daily_log_manpower WHERE daily_log_id = ANY($1::uuid[]) ORDER BY sort_order ASC",
    [logIds]
  );
  const byLog = {};
  for (const row of r.rows) {
    (byLog[row.daily_log_id] = byLog[row.daily_log_id] || []).push({
      id: row.id,
      company: row.company,
      trade: row.trade,
      workers: row.workers,
      hours: row.hours === null ? null : Number(row.hours),
      notes: row.notes,
    });
  }
  return byLog;
}

// Load a log row (raw) by id.
async function getLogRow(id) {
  const r = await pool.query("SELECT * FROM daily_logs WHERE id = $1", [id]);
  return r.rows[0] || null;
}

// Can this user edit/delete the given log row?
function canEditLog(user, logRow) {
  if (isInternal(user)) return true;
  if (user.role === "trade_partner" && logRow.created_by === user.id) return true;
  return false;
}

// ============================================================
// LIST — GET /api/projects/:projectId/daily-logs
// Any project member (admin/staff/client/trade_partner).
// Each log includes its photos with short-lived view URLs.
// ============================================================
router.get("/projects/:projectId/daily-logs", requireAuth, requireModule("dailylogs"), async (req, res) => {
  try {
    const allowed = await userCanAccessProject(req.user, req.params.projectId);
    if (!allowed) {
      return res.status(403).json({ error: "You do not have access to this project." });
    }

    // Clients only ever see the Radah-curated master log for a day, once
    // published — never the raw sub-submitted logs feeding it. Staff and
    // trade partners keep full visibility (internal collaboration needs
    // to see the raw entries to compile from them).
    const clientFilter = req.user.role === "client" ? "AND dl.is_master = TRUE AND dl.published_at IS NOT NULL" : "";
    const logsRes = await pool.query(
      `SELECT dl.*, u.full_name AS created_by_name
         FROM daily_logs dl
         LEFT JOIN users u ON u.id = dl.created_by
        WHERE dl.project_id = $1 AND dl.deleted_at IS NULL ${clientFilter}
        ORDER BY dl.log_date DESC, dl.created_at DESC`,
      [req.params.projectId]
    );

    const logIds = logsRes.rows.map((r) => r.id);

    // Attachments (any file type) for all logs in one query, then group.
    const photosRes = await pool.query(
      `SELECT p.id, p.daily_log_id, p.document_id, d.file_name, d.storage_key, d.content_type
         FROM daily_log_photos p
         JOIN documents d ON d.id = p.document_id
        WHERE p.daily_log_id = ANY($1::uuid[])`,
      [logIds]
    );

    const photosByLog = {};
    for (const p of photosRes.rows) {
      const isImage = (p.content_type || "").startsWith("image/");
      const isVideo = (p.content_type || "").startsWith("video/");
      let viewUrl = null;
      if (r2.isConfigured) {
        try {
          // Images render inline as thumbnails; videos open inline for
          // playback (still a download link, not embedded in-page —
          // browsers stream video fine from a direct URL); other files
          // get a download link.
          viewUrl = (isImage || isVideo)
            ? await r2.getViewUrl(p.storage_key, p.content_type)
            : await r2.getDownloadUrl(p.storage_key, p.file_name);
        } catch { viewUrl = null; }
      }
      (photosByLog[p.daily_log_id] = photosByLog[p.daily_log_id] || []).push({
        id: p.id,
        documentId: p.document_id,
        fileName: p.file_name,
        contentType: p.content_type || null,
        isImage,
        isVideo,
        viewUrl,
      });
    }

    const manpowerByLog = await manpowerFor(logIds);

    const logs = logsRes.rows.map((row) => {
      const log = mapLog(row, photosByLog[row.id] || [], manpowerByLog[row.id] || []);
      log.canEdit = canEditLog(req.user, row);
      return log;
    });

    res.json({
      canCreate: isInternal(req.user) || req.user.role === "trade_partner",
      currentUserId: req.user.id,
      logs,
    });
  } catch (err) {
    console.error("[radah-pm] list daily logs error:", err);
    res.status(500).json({ error: "Something went wrong." });
  }
});

// ============================================================
// CREATE — POST /api/projects/:projectId/daily-logs
// admin/staff or trade_partner (project member). Not clients.
// ============================================================
router.post("/projects/:projectId/daily-logs", requireAuth, async (req, res) => {
  const client = await pool.connect();
  try {
    if (req.user.role === "client") {
      client.release();
      return res.status(403).json({ error: "Clients can view daily logs but not create them." });
    }
    const allowed = await userCanAccessProject(req.user, req.params.projectId);
    if (!allowed) {
      client.release();
      return res.status(403).json({ error: "You do not have access to this project." });
    }
    if (!req.body || !req.body.logDate) {
      client.release();
      return res.status(400).json({ error: "A log date is required." });
    }

    const cols = ["project_id"], vals = [req.params.projectId], ph = ["$1"];
    let i = 2;
    for (const [bodyKey, col] of Object.entries(LOG_FIELDS)) {
      if (req.body[bodyKey] !== undefined) {
        cols.push(col); vals.push(coerce(bodyKey, req.body[bodyKey])); ph.push(`$${i++}`);
      }
    }
    // isMaster is intentionally NOT in LOG_FIELDS (which trade_partner can
    // also write to via this same route) — only staff/admin can flag a log
    // as the client-facing master, and only directly here for the "write
    // it from scratch" path; the usual path is POST .../daily-logs/compile.
    if (isInternal(req.user) && req.body.isMaster === true) {
      cols.push("is_master"); vals.push(true); ph.push(`$${i++}`);
    }
    cols.push("created_by"); vals.push(req.user.id); ph.push(`$${i++}`);

    await client.query("BEGIN");
    const ins = await client.query(
      `INSERT INTO daily_logs (${cols.join(", ")}) VALUES (${ph.join(", ")}) RETURNING id`,
      vals
    );
    const logId = ins.rows[0].id;
    if (req.body.manpower !== undefined) await replaceManpower(client, logId, req.body.manpower);
    await client.query("COMMIT");

    // Best-effort weather auto-fill — never blocks or fails the log
    // creation itself (see weather.js header). Runs after COMMIT/outside
    // the transaction since it makes an external HTTP call.
    console.log(`[radah-pm] weather: checking auto-fill for new log ${logId}, project ${req.params.projectId}, date ${req.body.logDate}`);
    await applyWeatherIfMissing(logId, req.params.projectId, req.body.logDate);

    const withName = await pool.query(
      `SELECT dl.*, u.full_name AS created_by_name FROM daily_logs dl
       LEFT JOIN users u ON u.id = dl.created_by WHERE dl.id = $1`,
      [logId]
    );
    const mp = await manpowerFor([logId]);
    const created = mapLog(withName.rows[0], [], mp[logId] || []);
    await notifyProject({
      projectId: req.params.projectId,
      orgId: req.user.orgId,
      actorId: req.user.id,
      actorName: req.user.fullName,
      type: "dailylog.filed",
      title: `Daily log filed for ${formatDate(created.logDate)}`,
      body: `${req.user.fullName || "Someone"} filed a daily log.`,
      tab: "dailylogs",
    });
    res.status(201).json({ log: created });
  } catch (err) {
    await client.query("ROLLBACK").catch(() => {});
    if (err && /must be/.test(err.message)) return res.status(400).json({ error: err.message });
    console.error("[radah-pm] create daily log error:", err);
    res.status(500).json({ error: "Something went wrong." });
  } finally {
    client.release();
  }
});

// Weather fields that become locked once weather_auto_filled = TRUE — the
// raw auto-fetched conditions, not staff judgment calls (weatherDelay
// stays editable either way, same for the legacy free-text `temperature`
// field, which auto-fill never touches).
const WEATHER_LOCKED_FIELDS = new Set(["weather", "tempHigh", "tempLow", "precipitation", "wind"]);

// ============================================================
// EDIT — PATCH /api/daily-logs/:id
// Internal, or the trade partner who authored it.
// ============================================================
router.patch("/daily-logs/:id", requireAuth, guardResource("daily_logs"), async (req, res) => {
  const client = await pool.connect();
  try {
    const logRow = await getLogRow(req.params.id);
    if (!logRow) { client.release(); return res.status(404).json({ error: "Daily log not found." }); }
    if (!canEditLog(req.user, logRow)) {
      client.release();
      return res.status(403).json({ error: "You can only edit your own daily logs." });
    }

    const updates = [], values = [];
    let i = 1;
    for (const [bodyKey, col] of Object.entries(LOG_FIELDS)) {
      if (req.body[bodyKey] !== undefined) {
        if (logRow.weather_auto_filled && WEATHER_LOCKED_FIELDS.has(bodyKey)) continue; // locked — auto-filled weather is authoritative, not editable
        if (bodyKey === "logDate" && !req.body.logDate) {
          client.release();
          return res.status(400).json({ error: "Log date cannot be empty." });
        }
        updates.push(`${col} = $${i}`); values.push(coerce(bodyKey, req.body[bodyKey])); i++;
      }
    }

    await client.query("BEGIN");
    if (updates.length > 0) {
      values.push(req.params.id);
      await client.query(`UPDATE daily_logs SET ${updates.join(", ")} WHERE id = $${i}`, values);
    }
    if (req.body.manpower !== undefined) await replaceManpower(client, req.params.id, req.body.manpower);
    await client.query("COMMIT");

    const withName = await pool.query(
      `SELECT dl.*, u.full_name AS created_by_name FROM daily_logs dl
       LEFT JOIN users u ON u.id = dl.created_by WHERE dl.id = $1`,
      [req.params.id]
    );
    const mp = await manpowerFor([req.params.id]);
    res.json({ log: mapLog(withName.rows[0], [], mp[req.params.id] || []) });
  } catch (err) {
    await client.query("ROLLBACK").catch(() => {});
    if (err && /must be/.test(err.message)) return res.status(400).json({ error: err.message });
    console.error("[radah-pm] update daily log error:", err);
    res.status(500).json({ error: "Something went wrong." });
  } finally {
    client.release();
  }
});

// ============================================================
// COMPILE — POST /api/projects/:projectId/daily-logs/compile
// Staff/admin only. Pulls that day's sub-submitted (non-master) logs into
// a new draft master log — copies manpower and attachments over, and
// concatenates each free-text field with per-submitter attribution so
// staff can see who said what before editing it down into one report.
// Creates the draft; does NOT publish it (published_at stays NULL) — a
// separate publish step is required before a client can see it.
// ============================================================
const COMPILE_TEXT_FIELDS = [
  "workPerformed", "plannedWork", "deliveries", "visitors", "inspections",
  "safetyIncidents", "safetyObservations", "toolboxTalk", "delays", "notes",
];

router.post("/projects/:projectId/daily-logs/compile", requireAuth, requireRole("admin", "staff"), async (req, res) => {
  const { logDate } = req.body || {};
  if (!logDate) return res.status(400).json({ error: "A log date is required." });
  const client = await pool.connect();
  try {
    const allowed = await userCanAccessProject(req.user, req.params.projectId);
    if (!allowed) { client.release(); return res.status(403).json({ error: "You do not have access to this project." }); }

    const sourcesRes = await pool.query(
      `SELECT dl.*, u.full_name AS created_by_name FROM daily_logs dl
       LEFT JOIN users u ON u.id = dl.created_by
       WHERE dl.project_id = $1 AND dl.log_date = $2 AND dl.deleted_at IS NULL AND dl.is_master = FALSE
       ORDER BY dl.created_at ASC`,
      [req.params.projectId, logDate]
    );
    const sources = sourcesRes.rows;
    if (sources.length === 0) {
      client.release();
      return res.status(400).json({ error: "No submitted logs for that date yet — nothing to compile." });
    }

    // Concatenate each text field across sources, attributed by author.
    const compiled = {};
    for (const field of COMPILE_TEXT_FIELDS) {
      const col = LOG_FIELDS[field];
      const parts = sources
        .filter((s) => s[col])
        .map((s) => `[${s.created_by_name || "Unknown"}] ${s[col]}`);
      if (parts.length) compiled[col] = parts.join("\n\n");
    }
    // Single-value fields: take the most recently submitted source's value.
    const latest = sources[sources.length - 1];
    const weatherCols = ["weather", "temperature", "temp_high", "temp_low", "precipitation", "wind", "weather_delay", "time_on_site", "time_off_site"];
    for (const col of weatherCols) {
      if (latest[col] !== null && latest[col] !== undefined) compiled[col] = latest[col];
    }
    // If the source log's weather was itself auto-filled, the master
    // inherits both the values (above) and the lock — its weather is
    // still an authoritative reading, not something staff typed in.
    if (latest.weather_auto_filled) compiled.weather_auto_filled = true;
    // Sum crew count across sources (each sub's headcount that day).
    const crewTotal = sources.reduce((sum, s) => sum + (s.crew_count || 0), 0);
    if (crewTotal > 0) compiled.crew_count = crewTotal;

    await client.query("BEGIN");
    const cols = ["project_id", "log_date", "is_master", "created_by", "compiled_from_log_ids"];
    const vals = [req.params.projectId, logDate, true, req.user.id, sources.map((s) => s.id)];
    let i = vals.length + 1;
    const ph = vals.map((_, idx) => `$${idx + 1}`);
    for (const [col, val] of Object.entries(compiled)) {
      cols.push(col); vals.push(val); ph.push(`$${i++}`);
    }
    const ins = await client.query(
      `INSERT INTO daily_logs (${cols.join(", ")}) VALUES (${ph.join(", ")}) RETURNING id`,
      vals
    );
    const masterId = ins.rows[0].id;

    // Union manpower from every source into the new master.
    const sourceIds = sources.map((s) => s.id);
    const manpowerRes = await client.query(
      "SELECT * FROM daily_log_manpower WHERE daily_log_id = ANY($1::uuid[]) ORDER BY daily_log_id, sort_order",
      [sourceIds]
    );
    let order = 0;
    for (const mp of manpowerRes.rows) {
      await client.query(
        `INSERT INTO daily_log_manpower (daily_log_id, company, trade, workers, hours, notes, sort_order)
         VALUES ($1,$2,$3,$4,$5,$6,$7)`,
        [masterId, mp.company, mp.trade, mp.workers, mp.hours, mp.notes, order++]
      );
    }

    // Union attachments — link the same underlying documents to the new
    // master log (a document can already belong to more than one log; the
    // UNIQUE constraint is per (log, document) pair, not per document).
    const photosRes = await client.query(
      "SELECT DISTINCT document_id FROM daily_log_photos WHERE daily_log_id = ANY($1::uuid[])",
      [sourceIds]
    );
    for (const p of photosRes.rows) {
      await client.query(
        `INSERT INTO daily_log_photos (daily_log_id, document_id) VALUES ($1, $2)
         ON CONFLICT (daily_log_id, document_id) DO NOTHING`,
        [masterId, p.document_id]
      );
    }

    await client.query("COMMIT");

    // If no source log had any weather at all, try a fresh auto-fill for
    // the master itself (best-effort, never throws — see weather.js).
    await applyWeatherIfMissing(masterId, req.params.projectId, logDate);

    const withName = await pool.query(
      `SELECT dl.*, u.full_name AS created_by_name FROM daily_logs dl
       LEFT JOIN users u ON u.id = dl.created_by WHERE dl.id = $1`,
      [masterId]
    );
    const mp = await manpowerFor([masterId]);
    res.status(201).json({ log: mapLog(withName.rows[0], [], mp[masterId] || []), sourceCount: sources.length });
  } catch (err) {
    await client.query("ROLLBACK").catch(() => {});
    console.error("[radah-pm] compile daily log error:", err);
    res.status(500).json({ error: "Something went wrong compiling the master log." });
  } finally {
    client.release();
  }
});

// ============================================================
// PUBLISH / UNPUBLISH — PATCH /api/daily-logs/:id/publish
// Staff/admin only, and only on master logs. This is the gate that
// controls client visibility — a master log is invisible to clients
// until published, even though it's is_master = TRUE the whole time.
// ============================================================
router.patch("/daily-logs/:id/publish", requireAuth, requireRole("admin", "staff"), guardResource("daily_logs"), async (req, res) => {
  const { published } = req.body || {};
  try {
    const logRow = await getLogRow(req.params.id);
    if (!logRow) return res.status(404).json({ error: "Daily log not found." });
    if (!logRow.is_master) return res.status(400).json({ error: "Only master logs can be published to clients." });

    await pool.query(
      "UPDATE daily_logs SET published_at = $1 WHERE id = $2",
      [published ? new Date() : null, req.params.id]
    );
    const withName = await pool.query(
      `SELECT dl.*, u.full_name AS created_by_name FROM daily_logs dl
       LEFT JOIN users u ON u.id = dl.created_by WHERE dl.id = $1`,
      [req.params.id]
    );
    const mp = await manpowerFor([req.params.id]);
    if (published) {
      await notifyProject({
        projectId: logRow.project_id,
        orgId: req.user.orgId,
        actorId: req.user.id,
        actorName: req.user.fullName,
        type: "dailylog.published",
        title: `Daily report published for ${formatDate(logRow.log_date)}`,
        body: `${req.user.fullName || "Radah"} published the daily report.`,
        tab: "dailylogs",
      });
    }
    res.json({ log: mapLog(withName.rows[0], [], mp[req.params.id] || []) });
  } catch (err) {
    console.error("[radah-pm] publish daily log error:", err);
    res.status(500).json({ error: "Something went wrong." });
  }
});


// Internal, or the trade partner who authored it. Linked photos'
// document rows remain in the project library (only the link is removed
// by the cascade on daily_log_photos).
// ============================================================
router.delete("/daily-logs/:id", requireAuth, requireRole("admin"), guardResource("daily_logs"), async (req, res) => {
  try {
    const logRow = await getLogRow(req.params.id);
    if (!logRow) return res.status(404).json({ error: "Daily log not found." });
    await pool.query(
      "UPDATE daily_logs SET deleted_at = now(), deleted_by = $1 WHERE id = $2 AND deleted_at IS NULL",
      [req.user.id, req.params.id]
    );
    res.json({ message: "Daily log moved to Deleted Items. An admin can restore it." });
  } catch (err) {
    console.error("[radah-pm] delete daily log error:", err);
    res.status(500).json({ error: "Something went wrong." });
  }
});

// ============================================================
// PHOTOS — reuse the Documents R2 flow
// ============================================================

// Step 1: presigned upload URL.
// POST /api/projects/:projectId/daily-logs/:logId/photos/upload-url
// Body: { fileName, contentType }
router.post(
  "/projects/:projectId/daily-logs/:logId/photos/upload-url",
  requireAuth,
  requireR2,
  guardProject,
  async (req, res) => {
    try {
      const logRow = await getLogRow(req.params.logId);
      if (!logRow || logRow.project_id !== req.params.projectId) {
        return res.status(404).json({ error: "Daily log not found." });
      }
      if (!canEditLog(req.user, logRow)) {
        return res.status(403).json({ error: "You can only add photos to your own daily logs." });
      }
      const { fileName, contentType } = req.body || {};
      if (!fileName) return res.status(400).json({ error: "fileName is required." });
      const storageKey = buildStorageKey(req.params.projectId, fileName);
      const uploadUrl = await r2.getUploadUrl(storageKey, contentType);
      res.json({ uploadUrl, storageKey });
    } catch (err) {
      console.error("[radah-pm] daily log photo upload-url error:", err);
      res.status(500).json({ error: "Could not prepare the upload. Please try again." });
    }
  }
);

// Step 2: confirm — create the document row and link it to the log.
// POST /api/projects/:projectId/daily-logs/:logId/photos/confirm
// Body: { storageKey, fileName, contentType, sizeBytes }
router.post(
  "/projects/:projectId/daily-logs/:logId/photos/confirm",
  requireAuth,
  requireR2,
  guardProject,
  async (req, res) => {
    const { storageKey, fileName, contentType, sizeBytes } = req.body || {};
    if (!storageKey || !fileName) {
      return res.status(400).json({ error: "storageKey and fileName are required." });
    }
    if (!storageKey.startsWith(`projects/${req.params.projectId}/`)) {
      return res.status(400).json({ error: "Invalid storage key for this project." });
    }
    const client = await pool.connect();
    try {
      const logRow = await getLogRow(req.params.logId);
      if (!logRow || logRow.project_id !== req.params.projectId) {
        return res.status(404).json({ error: "Daily log not found." });
      }
      if (!canEditLog(req.user, logRow)) {
        return res.status(403).json({ error: "You can only add photos to your own daily logs." });
      }

      await client.query("BEGIN");
      const docRes = await client.query(
        `INSERT INTO documents (project_id, storage_key, file_name, content_type, size_bytes, description, uploaded_by)
         VALUES ($1, $2, $3, $4, $5, $6, $7)
         RETURNING id, file_name`,
        [
          req.params.projectId,
          storageKey,
          fileName,
          contentType || null,
          sizeBytes || null,
          `Daily log photo (${logRow.log_date})`,
          req.user.id,
        ]
      );
      const documentId = docRes.rows[0].id;
      const linkRes = await client.query(
        `INSERT INTO daily_log_photos (daily_log_id, document_id) VALUES ($1, $2) RETURNING id`,
        [req.params.logId, documentId]
      );
      await client.query("COMMIT");

      let viewUrl = null;
      const isImage = (contentType || "").startsWith("image/");
      const isVideo = (contentType || "").startsWith("video/");
      try {
        viewUrl = (isImage || isVideo) ? await r2.getViewUrl(storageKey, contentType) : await r2.getDownloadUrl(storageKey, fileName);
      } catch { viewUrl = null; }
      res.status(201).json({
        photo: { id: linkRes.rows[0].id, documentId, fileName, contentType: contentType || null, isImage, isVideo, viewUrl },
      });
    } catch (err) {
      await client.query("ROLLBACK").catch(() => {});
      console.error("[radah-pm] daily log photo confirm error:", err);
      res.status(500).json({ error: "Could not save the photo." });
    } finally {
      client.release();
    }
  }
);

// Detach a photo from a log (keeps the document in the project library).
// DELETE /api/daily-log-photos/:id
router.delete("/daily-log-photos/:id", requireAuth, async (req, res) => {
  try {
    const linkRes = await pool.query(
      `SELECT p.id, p.daily_log_id, dl.created_by, dl.project_id
         FROM daily_log_photos p JOIN daily_logs dl ON dl.id = p.daily_log_id
        WHERE p.id = $1`,
      [req.params.id]
    );
    const link = linkRes.rows[0];
    if (!link) return res.status(404).json({ error: "Photo not found." });
    if (!(await userCanAccessProject(req.user, link.project_id))) {
      return res.status(404).json({ error: "Photo not found." });
    }
    if (!canEditLog(req.user, { created_by: link.created_by })) {
      return res.status(403).json({ error: "You can only edit your own daily logs." });
    }
    await pool.query("DELETE FROM daily_log_photos WHERE id = $1", [req.params.id]);
    res.json({ message: "Photo removed from log." });
  } catch (err) {
    console.error("[radah-pm] delete daily log photo error:", err);
    res.status(500).json({ error: "Something went wrong." });
  }
});

// ============================================================
// PDF export (pdfkit) — used to attach a copy of the log to the email,
// not just the narrative HTML body. Same navy/gold palette as the report
// PDFs in routes/reports.js, but its own lightweight helpers rather than
// reusing reports.js's — those are built around stat tables and short
// key/value pairs, while a daily log is mostly long free-text fields.
// ============================================================
function pdfLogHeader(doc, log, dateStr) {
  doc.fontSize(18).fillColor("#0B1F3A").text(`Daily Log — ${log.project_name}`, { align: "left" });
  doc.moveDown(0.2);
  doc.fontSize(11).fillColor("#333333").text(dateStr);
  if (log.created_by_name) doc.fontSize(10).fillColor("#6b7280").text(`Logged by ${log.created_by_name}`);
  doc.fontSize(9).fillColor("#6b7280").text(`Generated ${formatDateTime(new Date())}`);
  doc.moveDown(0.8);
  doc.strokeColor("#E2E1DA").moveTo(doc.x, doc.y).lineTo(doc.page.width - doc.page.margins.right, doc.y).stroke();
  doc.moveDown(0.6);
  doc.fillColor("#000000");
}

function pdfLogSection(doc, label, value) {
  if (!value) return;
  if (doc.y > doc.page.height - doc.page.margins.bottom - 60) doc.addPage();
  const leftX = doc.page.margins.left;
  const usableWidth = doc.page.width - doc.page.margins.left - doc.page.margins.right;
  doc.fontSize(10).fillColor("#0B1F3A").font("Helvetica-Bold").text(label, leftX, doc.y, { width: usableWidth });
  doc.fontSize(10).fillColor("#1a1a1a").font("Helvetica")
    .text(String(value), leftX, doc.y, { width: usableWidth });
  doc.moveDown(0.7);
}

function pdfLogTable(doc, columns, rows) {
  const startX = doc.page.margins.left;
  let y = doc.y;
  const rowHeight = 18;
  const tableWidth = columns.reduce((s, c) => s + c.width, 0);
  doc.fontSize(9).fillColor("#ffffff");
  doc.rect(startX, y, tableWidth, rowHeight).fill("#0B1F3A");
  doc.fillColor("#ffffff");
  let x = startX;
  for (const c of columns) { doc.text(c.header, x + 4, y + 5, { width: c.width - 8 }); x += c.width; }
  y += rowHeight;
  doc.fillColor("#000000");
  rows.forEach((row, i) => {
    if (y + rowHeight > doc.page.height - doc.page.margins.bottom) { doc.addPage(); y = doc.page.margins.top; }
    if (i % 2 === 1) { doc.rect(startX, y, tableWidth, rowHeight).fill("#F7F6F2"); doc.fillColor("#000000"); }
    x = startX;
    doc.fontSize(9).fillColor("#1a1a1a").font("Helvetica");
    for (const c of columns) { doc.text(row[c.key] == null ? "—" : String(row[c.key]), x + 4, y + 5, { width: c.width - 8 }); x += c.width; }
    y += rowHeight;
  });
  // Critical fix: doc.text(str, x, y, opts) above moves pdfkit's internal
  // cursor to wherever that specific call ended — the last cell of the
  // last row, near the right edge of the page. Without resetting doc.x
  // back to the left margin here, every section printed after a table
  // starts from that stray position with almost no width left before
  // wrapping, which is exactly the mid-word truncation bug this fixes.
  doc.x = startX;
  doc.y = y + 12;
}

/**
 * Builds the daily log as a PDF Buffer — used for the email attachment.
 * Async (not just Promise-wrapped) because embedding photos requires
 * fetching and resizing each one, which are real awaits, not just piping
 * pdfkit's synchronous drawing calls into a stream.
 *
 * Photos are capped at MAX_EMBEDDED_PHOTOS and resized/recompressed via
 * sharp before embedding — a raw batch of full-resolution phone photos
 * (often 2-5MB each) would blow past mail.js's combined attachment cap
 * almost immediately; resized to a reasonable display width at JPEG
 * quality 72, each photo typically lands well under 200KB. Any photo
 * beyond the cap, or any single photo that fails to fetch/decode, is
 * skipped with a note at the end — never lets one bad file break the
 * whole PDF (the HTML email body's own photo links, built separately,
 * still cover every photo regardless of what made it into the PDF).
 */
const MAX_EMBEDDED_PHOTOS = 12;

async function buildDailyLogPdfBuffer(log, dateStr, manpower, photos) {
  const doc = new PDFDocument({ margin: 40, size: "LETTER" });
  const stream = new PassThrough();
  const chunks = [];
  stream.on("data", (c) => chunks.push(c));
  const donePromise = new Promise((resolve, reject) => {
    stream.on("end", () => resolve(Buffer.concat(chunks)));
    stream.on("error", reject);
  });
  doc.pipe(stream);

  pdfLogHeader(doc, log, dateStr);

  const weatherLine = [
    log.weather, log.temperature,
    [log.temp_high, log.temp_low].filter((x) => x != null).join("/"),
    log.precipitation, log.wind,
  ].filter(Boolean).join(", ");
  if (weatherLine) pdfLogSection(doc, "Weather", weatherLine);
  if (log.weather_delay) pdfLogSection(doc, "Weather Delay", "Yes");
  const siteTimes = [log.time_on_site, log.time_off_site].filter(Boolean).join(" – ");
  if (siteTimes) pdfLogSection(doc, "Time On / Off Site", siteTimes);

  if (manpower.length > 0) {
    doc.moveDown(0.2);
    doc.fontSize(10).fillColor("#0B1F3A").font("Helvetica-Bold")
      .text("Manpower", doc.page.margins.left, doc.y, { width: doc.page.width - doc.page.margins.left - doc.page.margins.right });
    doc.moveDown(0.3);
    pdfLogTable(
      doc,
      [
        { header: "Company", key: "company", width: 170 },
        { header: "Trade", key: "trade", width: 140 },
        { header: "Workers", key: "workers", width: 80 },
        { header: "Hours", key: "hours", width: 80 },
      ],
      manpower.map((m) => ({
        company: m.company, trade: m.trade, workers: m.workers,
        hours: m.hours != null ? Number(m.hours) : null,
      }))
    );
  }
  if (log.crew_count != null) pdfLogSection(doc, "Crew Count", String(log.crew_count));

  pdfLogSection(doc, "Work Performed", log.work_performed);
  pdfLogSection(doc, "Planned Work (Look-Ahead)", log.planned_work);
  pdfLogSection(doc, "Equipment On Site", log.equipment);
  pdfLogSection(doc, "Deliveries Received", log.deliveries);
  pdfLogSection(doc, "Visitors On Site", log.visitors);
  pdfLogSection(doc, "Inspections", log.inspections);
  pdfLogSection(doc, "Safety Incidents", log.safety_incidents);
  pdfLogSection(doc, "Safety Observations", log.safety_observations);
  pdfLogSection(doc, "Toolbox Talk / JHA", log.toolbox_talk);
  pdfLogSection(doc, "Delays / Issues", log.delays);
  pdfLogSection(doc, "Notes", log.notes);

  // ---- Photos: actually embedded, not just linked ----
  const imagePhotos = photos.filter((p) => (p.content_type || "").startsWith("image/"));
  const nonImageCount = photos.length - imagePhotos.length;
  const toEmbed = imagePhotos.slice(0, MAX_EMBEDDED_PHOTOS);
  const skippedForCap = imagePhotos.length - toEmbed.length;

  if (toEmbed.length > 0 && r2.isConfigured) {
    doc.addPage();
    const leftX = doc.page.margins.left;
    const usableWidth = doc.page.width - doc.page.margins.left - doc.page.margins.right;
    const BOX_H = 320;
    let y = doc.page.margins.top;
    doc.fontSize(14).fillColor("#0B1F3A").font("Helvetica-Bold").text("Photos", leftX, y, { width: usableWidth });
    y += 26;

    let embeddedCount = 0;
    for (const photo of toEmbed) {
      try {
        const raw = await r2.getObjectBuffer(photo.storage_key);
        const resized = await sharp(raw).rotate().resize({ width: 900, withoutEnlargement: true }).jpeg({ quality: 72 }).toBuffer();
        if (y + BOX_H + 24 > doc.page.height - doc.page.margins.bottom) { doc.addPage(); y = doc.page.margins.top; }
        doc.image(resized, leftX, y, { fit: [usableWidth, BOX_H] });
        y += BOX_H + 4;
        doc.fontSize(8).fillColor("#6b7280").font("Helvetica").text(photo.file_name, leftX, y, { width: usableWidth });
        y += 18;
        embeddedCount++;
      } catch (err) {
        console.error("[radah-pm] embed photo error:", photo.file_name, err.message);
        // Skip this one photo — never let a single bad/corrupt image
        // break the whole PDF.
      }
    }
    doc.x = leftX;
    doc.y = y;

    const skippedTotal = skippedForCap + (toEmbed.length - embeddedCount) + nonImageCount;
    if (skippedTotal > 0) {
      if (doc.y > doc.page.height - doc.page.margins.bottom - 40) doc.addPage();
      pdfLogSection(doc, "Note", `${skippedTotal} additional attachment(s) not shown above — view all attachments in ${APP_NAME}.`);
    }
  } else if (photos.length > 0) {
    pdfLogSection(doc, "Photos & Attachments", `${photos.length} file(s) attached — view them in ${APP_NAME}.`);
  }

  doc.end();
  return donePromise;
}

// ============================================================
// EMAIL A DAILY LOG TO RECIPIENTS
// POST /api/projects/:projectId/daily-logs/:logId/email
// Any project member (guardProject enforces org + project access).
// Body: { recipients: string[], note?: string }
// ============================================================
router.post(
  "/projects/:projectId/daily-logs/:logId/email",
  requireAuth,
  guardProject,
  async (req, res) => {
    if (!mail.isConfigured) {
      return res.status(503).json({ error: "Email is not set up on the server yet. Please contact your administrator." });
    }
    const { recipients, note } = req.body || {};
    const list = Array.isArray(recipients)
      ? recipients.map((e) => String(e).trim()).filter((e) => e)
      : [];
    const valid = list.filter((e) => mail.isValidEmail(e));
    if (valid.length === 0) {
      return res.status(400).json({ error: "Please provide at least one valid recipient email." });
    }
    if (valid.length > 25) {
      return res.status(400).json({ error: "Too many recipients (max 25)." });
    }

    try {
      // Load the log (must belong to this project) with author + project name.
      const logRes = await pool.query(
        `SELECT dl.*, u.full_name AS created_by_name, p.name AS project_name
           FROM daily_logs dl
           LEFT JOIN users u ON u.id = dl.created_by
           JOIN projects p ON p.id = dl.project_id
          WHERE dl.id = $1 AND dl.project_id = $2`,
        [req.params.logId, req.params.projectId]
      );
      const log = logRes.rows[0];
      if (!log) return res.status(404).json({ error: "Daily log not found." });
      // Same visibility rule as the list endpoint — a client emailing a log
      // directly by ID must not be able to bypass the master/published
      // gate that hides raw sub logs and unpublished drafts from them.
      if (req.user.role === "client" && !(log.is_master && log.published_at)) {
        return res.status(404).json({ error: "Daily log not found." });
      }

      // Photos → short-lived view links (for the HTML body) and, below,
      // full bytes fetched again for embedding into the PDF attachment.
      const photoRes = await pool.query(
        `SELECT d.storage_key, d.file_name, d.content_type
           FROM daily_log_photos p JOIN documents d ON d.id = p.document_id
          WHERE p.daily_log_id = $1`,
        [req.params.logId]
      );
      const photoLinks = [];
      for (const ph of photoRes.rows) {
        if (r2.isConfigured) {
          const isViewable = (ph.content_type || "").startsWith("image/") || (ph.content_type || "").startsWith("video/");
          try {
            const url = isViewable
              ? await r2.getViewUrl(ph.storage_key, ph.content_type)
              : await r2.getDownloadUrl(ph.storage_key, ph.file_name);
            photoLinks.push({ name: ph.file_name, url });
          } catch { /* skip a broken link */ }
        }
      }

      // Manpower summary line for the email.
      const mpRes = await pool.query(
        "SELECT company, trade, workers, hours FROM daily_log_manpower WHERE daily_log_id = $1 ORDER BY sort_order ASC",
        [req.params.logId]
      );
      const manpowerSummary = mpRes.rows
        .map((m) => `${[m.company, m.trade].filter(Boolean).join(" / ")}: ${m.workers} worker(s)${m.hours != null ? `, ${Number(m.hours)} hrs` : ""}`)
        .join("\n");

      const esc = mail.escapeHtml;
      const dateStr = new Date(log.log_date).toLocaleDateString("en-US", { timeZone: "UTC", weekday: "long", year: "numeric", month: "long", day: "numeric" });
      const row = (label, val) =>
        val ? `<tr><td style="padding:6px 12px 6px 0;color:#6b7280;vertical-align:top;white-space:nowrap;">${esc(label)}</td><td style="padding:6px 0;">${esc(val).replace(/\n/g, "<br>")}</td></tr>` : "";

      const senderName = req.user.fullName || req.user.email;
      const noteHtml = note && String(note).trim()
        ? `<p style="margin:0 0 16px;padding:12px;background:#f7f6f2;border-left:3px solid #C9A227;">${esc(note).replace(/\n/g, "<br>")}</p>`
        : "";
      const photosHtml = photoLinks.length
        ? `<p style="margin:16px 0 6px;color:#6b7280;">Photos &amp; Attachments:</p><ul style="margin:0 0 16px;padding-left:18px;">${photoLinks.map((p) => `<li><a href="${p.url}">${esc(p.name)}</a></li>`).join("")}</ul><p style="font-size:12px;color:#9ca3af;">Links expire after a short time.</p>`
        : "";

      const html = `
        <div style="font-family:Arial,Helvetica,sans-serif;color:#0B1F3A;max-width:640px;margin:0 auto;">
          <h2 style="margin:0 0 4px;">Daily Log — ${esc(log.project_name)}</h2>
          <p style="margin:0 0 16px;color:#6b7280;">${esc(dateStr)}${log.created_by_name ? " · logged by " + esc(log.created_by_name) : ""}</p>
          ${noteHtml}
          <table style="border-collapse:collapse;font-size:14px;">
            ${row("Time On / Off Site", [log.time_on_site, log.time_off_site].filter(Boolean).join(" – "))}
            ${row("Weather", [log.weather, log.temperature, [log.temp_high, log.temp_low].filter((x) => x != null).join("/"), log.precipitation, log.wind].filter(Boolean).join(", "))}
            ${log.weather_delay ? `<tr><td style="padding:6px 12px 6px 0;color:#6b7280;">Weather Delay</td><td style="padding:6px 0;color:#B23B3B;"><strong>Yes</strong></td></tr>` : ""}
            ${row("Manpower", manpowerSummary)}
            ${row("Crew Count", log.crew_count != null ? String(log.crew_count) : "")}
            ${row("Work Performed", log.work_performed)}
            ${row("Planned Work (Look-Ahead)", log.planned_work)}
            ${row("Equipment On Site", log.equipment)}
            ${row("Deliveries Received", log.deliveries)}
            ${row("Visitors On Site", log.visitors)}
            ${row("Inspections", log.inspections)}
            ${row("Safety Incidents", log.safety_incidents)}
            ${row("Safety Observations", log.safety_observations)}
            ${row("Toolbox Talk / JHA", log.toolbox_talk)}
            ${row("Delays / Issues", log.delays)}
            ${row("Notes", log.notes)}
          </table>
          ${photosHtml}
          <hr style="border:none;border-top:1px solid #E2E1DA;margin:20px 0;">
          <p style="font-size:12px;color:#9ca3af;">Sent by ${esc(senderName)} via ${APP_NAME}.</p>
        </div>`;

      await mail.send({
        to: valid,
        subject: `Daily Log — ${log.project_name} — ${dateStr}`,
        html,
        replyTo: req.user.email,
        attachments: [
          {
            filename: `Daily Log - ${log.project_name} - ${String(log.log_date).slice(0, 10)}.pdf`.replace(/[/\\?%*:|"<>]/g, "-"),
            content: await buildDailyLogPdfBuffer(log, dateStr, mpRes.rows, photoRes.rows),
          },
        ],
      });

      res.json({ message: `Daily log emailed to ${valid.length} recipient${valid.length === 1 ? "" : "s"}.` });
    } catch (err) {
      if (err.code && err.code.startsWith("MAIL_")) {
        return res.status(502).json({ error: err.message });
      }
      console.error("[radah-pm] email daily log error:", err);
      res.status(500).json({ error: "Something went wrong sending the email." });
    }
  }
);

module.exports = router;
