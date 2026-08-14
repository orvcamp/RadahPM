// backend/dateFormat.js
//
// Server-side date/time formatting for anything shown to a person (PDF
// "Generated" lines, notification bodies, etc.) — always explicit about
// timezone.
//
// The bug this fixes: Railway's Node runtime defaults to UTC. Calling
// `.toLocaleString()` or `.toLocaleDateString()` with no timeZone option
// renders in whatever timezone the *server* is running in, not the
// person reading it — and the output looks exactly like a normal local
// time string, with nothing indicating it's off. A "Generated 9:22 PM"
// line on a PDF opened at 5:33 PM Eastern is that bug in action: the
// server stamped it in UTC (4 hours ahead of EDT) and nothing in the
// string said "UTC."
//
// Every business date/time this app generates is Eastern (Radah's
// projects are all US-based) — so these helpers hard-code
// America/New_York rather than leaving it to the server's ambient
// timezone. If the business ever needs true multi-timezone support (a
// project in another zone), this is the one place that would need to
// become configurable instead of a constant.

const TIME_ZONE = "America/New_York";

/**
 * Full date + time, explicitly Eastern, with an "ET" suffix so it's
 * unambiguous even if someone reads it out of context (an email, a PDF
 * footer, etc.). e.g. "8/14/2026, 5:33:12 PM ET"
 */
function formatDateTime(date) {
  const s = new Date(date).toLocaleString("en-US", {
    timeZone: TIME_ZONE,
    year: "numeric", month: "numeric", day: "numeric",
    hour: "numeric", minute: "2-digit", second: "2-digit",
  });
  return `${s} ET`;
}

/**
 * Date only, for DATE-typed values (log_date, due_date, etc.) — these
 * have no real time-of-day component, so they're a calendar day, not an
 * instant. Deliberately formatted in UTC, not Eastern: a bare date like
 * "2026-08-13" parses as UTC midnight, and midnight UTC is still the
 * *previous evening* in New York — reformatting through America/New_York
 * would silently shift every date field back by one day. UTC preserves
 * the exact calendar day as stored/entered, which is what a due date or
 * log date actually means.
 */
function formatDate(date) {
  if (!date) return null;
  return new Date(date).toLocaleDateString("en-US", { timeZone: "UTC" });
}

module.exports = { formatDateTime, formatDate, TIME_ZONE };
