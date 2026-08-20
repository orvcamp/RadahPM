// backend/pdfHelpers.js
//
// Shared PDF building blocks for "email this record" features (RFIs,
// Submittals, Change Orders). dailylogs.js, billing.js, and reports.js
// each already have their own near-identical header/section/table
// helpers — duplicated on purpose per this codebase's convention of
// keeping each route file self-contained. This module exists instead of
// a fourth (fifth, sixth...) duplicate copy specifically because three
// new features are being added in the same pass; extracting a shared
// version here avoids tripling the same boilerplate three times over
// while still leaving the existing, already-deployed files untouched.
//
// Same navy/gold visual language as every other PDF export in the app.

const PDFDocument = require("pdfkit");
const { PassThrough } = require("stream");
const { formatDateTime } = require("./dateFormat");

function pdfHeader(doc, title, projectName, metaLines) {
  doc.fontSize(18).fillColor("#0B1F3A").text(`${title} — ${projectName}`, { align: "left" });
  doc.moveDown(0.2);
  for (const line of metaLines.filter(Boolean)) {
    doc.fontSize(10).fillColor("#6b7280").text(line);
  }
  doc.fontSize(9).fillColor("#6b7280").text(`Generated ${formatDateTime(new Date())}`);
  doc.moveDown(0.8);
  doc.strokeColor("#E2E1DA").moveTo(doc.x, doc.y).lineTo(doc.page.width - doc.page.margins.right, doc.y).stroke();
  doc.moveDown(0.6);
  doc.fillColor("#000000");
}

function pdfSection(doc, label, value) {
  if (value === null || value === undefined || value === "") return;
  if (doc.y > doc.page.height - doc.page.margins.bottom - 60) doc.addPage();
  const leftX = doc.page.margins.left;
  const usableWidth = doc.page.width - doc.page.margins.left - doc.page.margins.right;
  doc.fontSize(10).fillColor("#0B1F3A").font("Helvetica-Bold").text(label, leftX, doc.y, { width: usableWidth });
  doc.fontSize(10).fillColor("#1a1a1a").font("Helvetica").text(String(value), leftX, doc.y, { width: usableWidth });
  doc.moveDown(0.7);
}

// Compact label: value on one line, for short facts (status, due date,
// dollar amounts) rather than pdfSection's stacked label-then-paragraph
// layout — closer to reports.js's pdfKeyValueRow in spirit.
function pdfFact(doc, label, value) {
  if (value === null || value === undefined || value === "") return;
  if (doc.y > doc.page.height - doc.page.margins.bottom - 30) doc.addPage();
  const leftX = doc.page.margins.left;
  const usableWidth = doc.page.width - doc.page.margins.left - doc.page.margins.right;
  doc.fontSize(10).fillColor("#6b7280").font("Helvetica-Bold").text(`${label}: `, leftX, doc.y, { continued: true, width: usableWidth });
  doc.fillColor("#1a1a1a").font("Helvetica").text(String(value));
  doc.x = leftX; // .text with continued:true leaves x mid-line; reset explicitly
  doc.moveDown(0.3);
}

/**
 * Renders a PDF via a synchronous drawing callback, returning a Buffer.
 * Same PassThrough-stream-to-Buffer pattern used everywhere else in this
 * codebase. buildFn receives the doc and draws into it; this function
 * handles the plumbing.
 */
function renderPdfBuffer(buildFn) {
  return new Promise((resolve, reject) => {
    const doc = new PDFDocument({ margin: 40, size: "LETTER" });
    const stream = new PassThrough();
    const chunks = [];
    stream.on("data", (c) => chunks.push(c));
    stream.on("end", () => resolve(Buffer.concat(chunks)));
    stream.on("error", reject);
    doc.pipe(stream);
    try {
      buildFn(doc);
      doc.end();
    } catch (err) {
      reject(err);
    }
  });
}

module.exports = { pdfHeader, pdfSection, pdfFact, renderPdfBuffer };
