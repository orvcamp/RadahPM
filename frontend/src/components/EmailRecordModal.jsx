// src/components/EmailRecordModal.jsx
//
// Generic "email this record" modal — extracted from
// DailyLogsTab.jsx's EmailLogModal, which was the first version of this
// pattern. That one stays as-is (already working, deployed, tested) so
// this doesn't touch it; this component is for every feature added
// after it (RFIs, Submittals, Change Orders, and anything later) so they
// share one implementation instead of each copy-pasting the modal.
//
// The caller owns what "sending" means — it just POSTs { recipients,
// note } to whatever endpoint is passed in. The backend for each record
// type builds its own PDF and HTML body; this component only handles the
// compose UI (recipients, note, send/done state).

import { useEffect, useState } from "react";
import { api } from "../api/client";

const inputStyle = {
  width: "100%",
  border: "1.5px solid var(--line)",
  borderRadius: 6,
  padding: "0.55rem 0.8rem",
  fontSize: "0.88rem",
};
const labelStyle = { display: "block", fontSize: "0.78rem", color: "var(--steel)", marginBottom: "0.3rem", textTransform: "uppercase", letterSpacing: "0.03em" };

/**
 * @param title       Modal heading, e.g. "Email RFI"
 * @param subtitle    One line of context shown above the fields, e.g. "RFI #12 — Panel clearance question · pre-filled with the project team — edit as needed."
 * @param projectId   Used to pre-fill recipients from the project's members
 * @param endpoint    API path to POST { recipients, note } to
 * @param onClose     Called when the modal should close
 */
export default function EmailRecordModal({ title, subtitle, projectId, endpoint, onClose }) {
  const [recipients, setRecipients] = useState("");
  const [note, setNote] = useState("");
  const [loadingTeam, setLoadingTeam] = useState(true);
  const [sending, setSending] = useState(false);
  const [error, setError] = useState("");
  const [done, setDone] = useState("");

  useEffect(() => {
    let active = true;
    (async () => {
      try {
        const d = await api.get(`/projects/${projectId}/members`);
        if (!active) return;
        setRecipients((d.members || []).map((m) => m.email).filter(Boolean).join(", "));
      } catch { /* leave blank */ } finally {
        if (active) setLoadingTeam(false);
      }
    })();
    return () => { active = false; };
  }, [projectId]);

  async function send() {
    setError("");
    const list = recipients.split(/[,\n;]+/).map((e) => e.trim()).filter(Boolean);
    if (list.length === 0) return setError("Add at least one recipient email.");
    setSending(true);
    try {
      const r = await api.post(endpoint, { recipients: list, note: note.trim() || null });
      setDone(r.message || "Email sent.");
    } catch (err) { setError(err.message); } finally { setSending(false); }
  }

  return (
    <div className="modal-backdrop" onClick={onClose}>
      <div className="modal" onClick={(e) => e.stopPropagation()} style={{ maxWidth: 560 }}>
        <div className="modal-header">
          <h3 style={{ fontSize: "1.1rem", textTransform: "uppercase" }}>{title}</h3>
          <button className="modal-close" onClick={onClose}>&times;</button>
        </div>
        {error && <div className="error-msg">{error}</div>}
        {done ? (
          <>
            <div className="success-msg">{done}</div>
            <div style={{ display: "flex", justifyContent: "flex-end", marginTop: "1rem" }}>
              <button className="btn btn-gold" onClick={onClose}>Done</button>
            </div>
          </>
        ) : (
          <>
            {subtitle && (
              <p className="text-sm text-steel" style={{ marginBottom: "1rem" }}>{subtitle}</p>
            )}
            <div style={{ marginBottom: "1rem" }}>
              <label style={labelStyle}>Recipients (comma-separated)</label>
              <textarea value={recipients} onChange={(e) => setRecipients(e.target.value)} style={{ ...inputStyle, minHeight: 60, resize: "vertical" }} placeholder={loadingTeam ? "Loading team…" : "name@example.com"} />
            </div>
            <div style={{ marginBottom: "1.2rem" }}>
              <label style={labelStyle}>Note (optional)</label>
              <textarea value={note} onChange={(e) => setNote(e.target.value)} style={{ ...inputStyle, minHeight: 60, resize: "vertical" }} placeholder="Add a short message at the top of the email…" />
            </div>
            <div style={{ display: "flex", justifyContent: "flex-end", gap: "0.6rem" }}>
              <button className="btn btn-outline" onClick={onClose}>Cancel</button>
              <button className="btn btn-gold" disabled={sending} onClick={send}>{sending ? "Sending…" : "Send Email"}</button>
            </div>
          </>
        )}
      </div>
    </div>
  );
}
