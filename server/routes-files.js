'use strict';
// Serving stored files. Everything is view-only: shown inline in the in-page viewer, never cached,
// and only to the people allowed to see it. Share certificates are the one thing members may download.
const fs = require('node:fs');
const express = require('express');
const ExcelJS = require('exceljs');
const { PDFDocument, StandardFonts, rgb, degrees } = require('pdf-lib');
const { db } = require('./db');
const A = require('./auth');
const up = require('./uploads');

const r = express.Router();
r.use(A.requireAuth);

const isAdmin = (req) => req.user.role === 'admin';
const isActiveMember = (req) => A.isMember(req.user) && A.accessState(req.user) === 'active';
const isActiveViewer = (req) => req.user.role === 'viewer' && A.accessState(req.user) === 'active';
const isActiveObserver = (req) => req.user.role === 'observer' && A.accessState(req.user) === 'active';

function sendStored(res, row, { download = false } = {}) {
  const p = up.storedPath(row.stored_name);
  if (!fs.existsSync(p)) return res.status(404).json({ error: 'File missing on the server.' });
  const safe = (row.original_name || 'file').replace(/[^\w.\- ]+/g, '_');
  res.setHeader('Content-Type', row.mime || 'application/octet-stream');
  res.setHeader('Cache-Control', 'no-store, private');
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('Content-Disposition', `${download ? 'attachment' : 'inline'}; filename="${safe}"`);
  fs.createReadStream(p).pipe(res);
}

function canSeeDocument(req, d) {
  if (isAdmin(req) || isActiveViewer(req)) return true;      // view-only accounts see everything published
  if (isActiveObserver(req)) return d.audience_user_id == null; // observers: what is shared with everyone
  if (!isActiveMember(req)) return false;
  return d.audience_user_id == null || d.audience_user_id === req.user.id;
}

r.get('/doc/:id/raw', (req, res) => {
  const d = db.prepare('SELECT * FROM documents WHERE id = ?').get(req.params.id);
  if (!d || d.kind !== 'pdf' || !canSeeDocument(req, d)) return res.status(404).json({ error: 'Not found.' });
  if (!isAdmin(req)) A.logAccess(req.user.id, 'viewed_document', d.title);
  sendStored(res, d);
});

// Excel number formats, simplified: percentages, fixed decimals and thousands separators.
function formatNumber(v, fmt) {
  if (typeof v !== 'number' || !isFinite(v)) return null;
  const f = String(fmt || '').split(';')[0];
  if (!f || /general/i.test(f) || /[dmyhs]/i.test(f.replace(/"[^"]*"/g, ''))) return null; // general or date: let ExcelJS decide
  const dec = (f.match(/\.(0+)/) || [, ''])[1].length;
  if (f.includes('%')) return (v * 100).toFixed(dec) + '%';
  const grouped = f.includes(',');
  const s = grouped ? v.toLocaleString('en-IN', { minimumFractionDigits: dec, maximumFractionDigits: dec }) : v.toFixed(dec);
  const prefix = (f.match(/^[^#0]*?([₹$€£])/) || [, ''])[1];
  return prefix + s;
}

// Sheets are read on the server and sent as plain cell text, so the workbook itself never leaves the server.
r.get('/doc/:id/sheet', async (req, res) => {
  const d = db.prepare('SELECT * FROM documents WHERE id = ?').get(req.params.id);
  if (!d || d.kind !== 'excel' || !canSeeDocument(req, d)) return res.status(404).json({ error: 'Not found.' });
  try {
    const sheets = await readSheets(d.stored_name, d.original_name);
    if (!isAdmin(req)) A.logAccess(req.user.id, 'viewed_document', d.title);
    res.setHeader('Cache-Control', 'no-store, private');
    res.json({ title: d.title, sheets });
  } catch (e) {
    res.status(422).json({ error: 'This sheet could not be read. Try saving it again as .xlsx.' });
  }
});

// A file sent in "Ask the Founder": only the member whose conversation it is, and the admin, can open it.
function chatFile(req) {
  const m = db.prepare('SELECT * FROM messages WHERE id = ? AND file_stored IS NOT NULL').get(req.params.id);
  if (!m || !(isAdmin(req) || (A.isMember(req.user) && m.advisor_id === req.user.id))) return null;
  return m;
}
r.get('/chat/:id/raw', (req, res) => {
  const m = chatFile(req);
  if (!m || !/^(application\/pdf|image\/)/.test(m.file_mime || '')) return res.status(404).json({ error: 'Not found.' });
  sendStored(res, { stored_name: m.file_stored, original_name: m.file_name, mime: m.file_mime });
});
r.get('/chat/:id/sheet', async (req, res) => {
  const m = chatFile(req);
  if (!m || /^(application\/pdf|image\/)/.test(m.file_mime || '')) return res.status(404).json({ error: 'Not found.' });
  try {
    const sheets = await readSheets(m.file_stored, m.file_name);
    res.setHeader('Cache-Control', 'no-store, private');
    res.json({ title: m.file_name, sheets });
  } catch (e) {
    res.status(422).json({ error: 'This sheet could not be read. Try saving it again as .xlsx.' });
  }
});

// ---- Downloading a chat file: always a watermarked copy, carrying the downloader's ID and the date.
const IST = (t) => new Date(t).toLocaleString('en-IN', { timeZone: 'Asia/Kolkata', day: 'numeric', month: 'short', year: 'numeric', hour: 'numeric', minute: '2-digit' }) + ' IST';
// The standard PDF fonts only carry Latin-1 characters: anything else becomes "?".
const latin = (s) => String(s || '').replace(/[^\x20-\x7E\xA0-\xFF]/g, '?');
function stampText(user) {
  const now = Date.now();
  return {
    mark: `${user.uid} · CONFIDENTIAL · ${new Date(now).toLocaleDateString('en-IN', { timeZone: 'Asia/Kolkata' })}`,
    line: `Downloaded from VINC Global by ${latin(user.name || user.uid)} (${user.uid}) on ${IST(now)}. Confidential: do not share.`,
  };
}
async function watermarkPdf(buf, user) {
  const doc = await PDFDocument.load(buf);
  const font = await doc.embedFont(StandardFonts.HelveticaBold);
  const small = await doc.embedFont(StandardFonts.Helvetica);
  const { mark, line } = stampText(user);
  const color = rgb(0.6, 0.36, 0.04);
  for (const page of doc.getPages()) {
    const { width, height } = page.getSize();
    const size = Math.max(10, Math.min(16, width / 40));
    const step = font.widthOfTextAtSize(mark, size) + 60;
    for (let y = -height * 0.3; y < height * 1.2; y += size * 7) {
      for (let x = -width * 0.4; x < width * 1.2; x += step) page.drawText(mark, { x, y, size, font, color, opacity: 0.13, rotate: degrees(28) });
    }
    const fs8 = Math.max(6, Math.min(8, width / 75));
    const tw = small.widthOfTextAtSize(line, fs8);
    page.drawRectangle({ x: 0, y: 0, width, height: fs8 + 8, color: rgb(1, 1, 1), opacity: 0.85 });
    page.drawText(line, { x: Math.max(8, (width - tw) / 2), y: 4, size: fs8, font: small, color: rgb(0.35, 0.25, 0.15) });
  }
  doc.setProducer('VINC Global');
  doc.setSubject(line);
  return Buffer.from(await doc.save());
}
async function watermarkSheet(storedName, originalName, user, tile) {
  const wb = new ExcelJS.Workbook();
  const p = up.storedPath(storedName);
  if (/\.csv$/i.test(originalName || '')) await wb.csv.readFile(p); else await wb.xlsx.readFile(p);
  const { mark, line } = stampText(user);
  // The tiled picture behind the cells (made by the browser from the same text) shows on screen in Excel;
  // the header and footer show when it is printed.
  const img = tile ? wb.addImage({ base64: tile, extension: 'png' }) : null;
  const hf = (s) => s.replace(/&/g, '&&');
  wb.eachSheet((ws) => {
    if (img !== null) ws.addBackgroundImage(img);
    ws.headerFooter = { ...(ws.headerFooter || {}), oddHeader: `&C&8${hf(mark)}`, oddFooter: `&L&7${hf(line)}&R&7Page &P of &N`, evenHeader: `&C&8${hf(mark)}`, evenFooter: `&L&7${hf(line)}&R&7Page &P of &N` };
  });
  wb.creator = 'VINC Global';
  wb.lastModifiedBy = user.uid;
  wb.description = line;
  wb.subject = mark;
  return Buffer.from(await wb.xlsx.writeBuffer());
}
const baseName = (n) => String(n || 'file').replace(/\.[^.]+$/, '').replace(/[^\w.\- ]+/g, '_').slice(0, 120) || 'file';
r.post('/chat/:id/download', async (req, res) => {
  const m = chatFile(req);
  if (!m) return res.status(404).json({ error: 'Not found.' });
  const p = up.storedPath(m.file_stored);
  if (!fs.existsSync(p)) return res.status(404).json({ error: 'File missing on the server.' });
  const send = (buf, type, name) => {
    if (!isAdmin(req)) A.logAccess(req.user.id, 'downloaded_chat_file', m.file_name);
    res.setHeader('Content-Type', type);
    res.setHeader('Cache-Control', 'no-store, private');
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Content-Disposition', `attachment; filename="${name}"`);
    res.end(buf);
  };
  try {
    if (m.file_mime === 'application/pdf') return send(await watermarkPdf(fs.readFileSync(p), req.user), 'application/pdf', `${baseName(m.file_name)}.pdf`);
    // Pictures are stamped in the browser (it draws the image and the watermark together); this sends the original to draw.
    if (/^image\//.test(m.file_mime || '')) return send(fs.readFileSync(p), m.file_mime, `${baseName(m.file_name)}.png`);
    const tile = typeof (req.body || {}).tile === 'string' && /^data:image\/png;base64,[A-Za-z0-9+/=]+$/.test(req.body.tile) && req.body.tile.length < 400000 ? req.body.tile : null;
    return send(await watermarkSheet(m.file_stored, m.file_name, req.user, tile), 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet', `${baseName(m.file_name)}.xlsx`);
  } catch (e) {
    const locked = /encrypt/i.test(String(e && e.message));
    res.status(422).json({ error: locked ? 'This PDF is password-protected, so a watermarked copy cannot be made. View it in the portal instead.' : 'A watermarked copy of this file could not be made. View it in the portal instead.' });
  }
});

async function readSheets(storedName, originalName) {
    const wb = new ExcelJS.Workbook();
    const p = up.storedPath(storedName);
    if (/\.csv$/i.test(originalName || '')) await wb.csv.readFile(p); else await wb.xlsx.readFile(p);
    const MAX_ROWS = 3000, MAX_COLS = 80;
    const sheets = [];
    wb.eachSheet((ws) => {
      if (ws.state && ws.state !== 'visible') return;
      const rows = [];
      let cols = 0;
      const rowCount = Math.min(ws.actualRowCount ? ws.rowCount : 0, MAX_ROWS);
      for (let i = 1; i <= rowCount; i++) {
        const row = ws.getRow(i);
        const cells = [];
        const n = Math.min(row.cellCount, MAX_COLS);
        for (let c = 1; c <= n; c++) {
          const cell = row.getCell(c);
          const num = typeof cell.value === 'number' ? cell.value : (cell.type === ExcelJS.ValueType.Formula && typeof cell.result === 'number' ? cell.result : null);
          let t = num != null ? formatNumber(num, cell.numFmt) : null;
          if (t == null && num != null) t = String(Number(num.toPrecision(12)));
          if (t == null) { try { t = cell.text; } catch { t = cell.value == null ? '' : String(cell.value); } }
          cells.push({ t: t == null ? '' : String(t), b: !!(cell.font && cell.font.bold), n: num != null });
        }
        while (cells.length && cells[cells.length - 1].t === '') cells.pop();
        cols = Math.max(cols, cells.length);
        rows.push(cells);
      }
      while (rows.length && rows[rows.length - 1].length === 0) rows.pop();
      sheets.push({ name: ws.name, cols, rows, truncated: ws.rowCount > MAX_ROWS });
    });
    return sheets;
}

// Links: the address to show (embeddable form) and whether the site allows being shown inside the portal.
r.get('/doc/:id/link', async (req, res) => {
  const d = db.prepare('SELECT * FROM documents WHERE id = ?').get(req.params.id);
  if (!d || d.kind !== 'link' || !canSeeDocument(req, d)) return res.status(404).json({ error: 'Not found.' });
  const links = require('./links');
  let info = { embed_url: d.link_embed, frameable: d.link_frameable == null ? null : !!d.link_frameable, reason: d.link_reason };
  if (!d.link_checked_at || Date.now() - d.link_checked_at > 24 * 3600e3 || !d.link_embed) {
    const c = await links.check(d.url);
    info = { embed_url: c.embed_url, frameable: c.frameable, reason: c.reason };
    db.prepare('UPDATE documents SET link_embed = ?, link_frameable = ?, link_reason = ?, link_checked_at = ? WHERE id = ?')
      .run(c.embed_url, c.frameable == null ? null : (c.frameable ? 1 : 0), c.reason, Date.now(), d.id);
  }
  if (!isAdmin(req)) A.logAccess(req.user.id, 'viewed_document', d.title);
  let host = d.url; try { host = new URL(d.url).host; } catch { /* keep */ }
  res.setHeader('Cache-Control', 'no-store, private');
  res.json({ url: d.url, host, ...info, message: info.reason ? links.REASONS[info.reason] : null });
});

// An advisor's invoice: the admin and the advisor who uploaded it.
r.get('/invoice/:id/raw', (req, res) => {
  const d = db.prepare('SELECT * FROM advisor_invoices WHERE id = ?').get(req.params.id);
  if (!d || (!isAdmin(req) && d.user_id !== req.user.id)) return res.status(404).json({ error: 'Not found.' });
  sendStored(res, d);
});

r.get('/kyc/:id/raw', (req, res) => {
  const d = db.prepare('SELECT * FROM kyc_docs WHERE id = ?').get(req.params.id);
  // The admin, the member who uploaded it, and view-only accounts (directors, company secretary) for records.
  const viewerMay = isActiveViewer(req) && A.canSeeKyc(req.user);
  if (!d || (!isAdmin(req) && !viewerMay && d.user_id !== req.user.id)) return res.status(404).json({ error: 'Not found.' });
  if (viewerMay) {
    const owner = db.prepare('SELECT name, uid FROM users WHERE id = ?').get(d.user_id) || {};
    A.logAccess(req.user.id, 'viewed_kyc', `${d.doc_type} of ${owner.name || owner.uid}`);
  }
  sendStored(res, d);
});

r.get('/cert/:id/raw', (req, res) => {
  const d = db.prepare('SELECT * FROM certificates WHERE id = ?').get(req.params.id);
  if (!d) return res.status(404).json({ error: 'Not found.' });
  if (!isAdmin(req) && !(isActiveMember(req) && d.user_id === req.user.id)) return res.status(404).json({ error: 'Not found.' });
  if (!isAdmin(req)) A.logAccess(req.user.id, 'downloaded_certificate', d.title);
  sendStored(res, d, { download: req.query.download === '1' });
});

module.exports = r;
