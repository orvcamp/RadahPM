// src/lib/dateFormat.js
//
// For calendar-only DATE values from the backend (a daily log's date, a
// due date, a start/end date, etc.) — NOT for real timestamps like
// createdAt, which are genuine instants and are already correctly
// rendered in the browser's local timezone by plain toLocaleDateString().
//
// The bug this fixes: a bare date like "2026-08-17" parses as UTC
// midnight. Formatting that in a browser running US Eastern time (UTC-4
// or UTC-5) rolls it back to the *previous evening*, so
// `new Date("2026-08-17").toLocaleDateString()` displays "8/16/2026" for
// anyone east of UTC... this is the same root cause fixed on the backend
// in backend/dateFormat.js (see that file's comments for the fuller
// explanation) — this is the frontend counterpart, needed because the
// browser's local timezone has exactly the same negative-offset problem
// the server's timezone did.
//
// Use this for any field backed by a Postgres DATE column: logDate,
// dueDate, startDate, endDate, scheduledDate, targetEndDate,
// expenseDate, periodStart/periodEnd, installDate, warrantyExpiresAt,
// nextDueDate, etc. Do NOT use this for TIMESTAMPTZ fields (createdAt,
// completedAt, publishedAt) — those are real instants and should keep
// rendering in the browser's own local timezone as-is.

/**
 * Formats a calendar-only date value, safe against the UTC-midnight /
 * negative-offset day-shift. Accepts the same `options` shape as
 * toLocaleDateString (weekday, year, month, day, etc.) minus timeZone,
 * which is always pinned to UTC here.
 */
export function formatDate(value, options) {
  if (!value) return null;
  return new Date(value).toLocaleDateString("en-US", { ...options, timeZone: "UTC" });
}
