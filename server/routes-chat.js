'use strict';
// "Ask the Founder": one conversation per advisor or investor, kept forever, answered by the admin.
const express = require('express');
const { db } = require('./db');
const A = require('./auth');
const notify = require('./notify');
const up = require('./uploads');

const member = express.Router();
const admin = express.Router();
member.use(A.requireMember);
admin.use(A.requireAdmin);

const MAX = 4000;
const cleanBody = (b) => (typeof b === 'string' ? b.replace(/\r\n/g, '\n').trim().slice(0, MAX) : '');

const COLS = "id, sender, body, created_at, read_at, file_name, file_mime, file_size, CASE WHEN file_stored IS NULL THEN 0 ELSE 1 END AS has_file";
function thread(advisorId, after) {
  return db.prepare(`SELECT ${COLS} FROM messages WHERE advisor_id = ? AND id > ? ORDER BY id LIMIT 500`)
    .all(advisorId, Number(after) || 0);
}
// A message is text, one attached file (PDF, image or spreadsheet, field "file"), or both.
function addMessage(req, res, advisorId, sender) {
  const f = req.file;
  const body = cleanBody((req.body || {}).body);
  if (!body && !f) { res.status(400).json({ error: 'Type a message or attach a file first.' }); return null; }
  const info = db.prepare('INSERT INTO messages (advisor_id, sender, body, created_at, file_stored, file_name, file_mime, file_size) VALUES (?, ?, ?, ?, ?, ?, ?, ?)')
    .run(advisorId, sender, body, Date.now(), f ? f.filename : null, f ? f.originalname.slice(0, 200) : null, f ? f.vgMime : null, f ? f.size : null);
  return db.prepare(`SELECT ${COLS} FROM messages WHERE id = ?`).get(info.lastInsertRowid);
}
// What an email or a preview says about a message: its text, and the file it carries.
const summary = (m) => [m.body, m.has_file ? `Attached: ${m.file_name}` : ''].filter(Boolean).join('\n\n');

// ----- advisor side -----
member.get('/', (req, res) => {
  const msgs = thread(req.user.id, req.query.after);
  if (req.query.read === '1') {
    db.prepare("UPDATE messages SET read_at = ? WHERE advisor_id = ? AND sender = 'founder' AND read_at IS NULL").run(Date.now(), req.user.id);
  }
  res.json(msgs);
});
member.get('/unread', (req, res) => {
  res.json({ unread: db.prepare("SELECT COUNT(*) AS n FROM messages WHERE advisor_id = ? AND sender = 'founder' AND read_at IS NULL").get(req.user.id).n });
});
member.post('/', up.single('chat'), (req, res) => {
  const m = addMessage(req, res, req.user.id, 'advisor');
  if (!m) return;
  notify.adminNewMessage(req.user, summary(m));
  res.json(m);
});

// ----- founder (admin) side -----
// Every member the founder can talk to: anyone who has signed up (or already has messages),
// with the latest message, unread count and whether the last word was theirs (needs a reply).
admin.get('/', (_req, res) => {
  const rows = db.prepare(`
    SELECT u.*,
           (SELECT CASE WHEN body = '' AND file_name IS NOT NULL THEN '📎 ' || file_name ELSE body END FROM messages m WHERE m.advisor_id = u.id ORDER BY id DESC LIMIT 1) AS last_body,
           (SELECT sender FROM messages m WHERE m.advisor_id = u.id ORDER BY id DESC LIMIT 1) AS last_sender,
           (SELECT MAX(created_at) FROM messages m WHERE m.advisor_id = u.id) AS last_at,
           (SELECT COUNT(*) FROM messages m WHERE m.advisor_id = u.id) AS total,
           (SELECT COUNT(*) FROM messages m WHERE m.advisor_id = u.id AND m.sender = 'advisor' AND m.read_at IS NULL) AS unread
    FROM users u
    WHERE u.role IN ('advisor','investor') AND (u.status != 'invited' OR EXISTS (SELECT 1 FROM messages m WHERE m.advisor_id = u.id))
    ORDER BY (last_at IS NULL), last_at DESC, u.name COLLATE NOCASE`).all();
  res.json(rows.map((u) => ({
    id: u.id, uid: u.uid, name: u.name, role: u.role, investor_type: u.investor_type || null, member_label: A.memberLabel(u), organisation: u.organisation, email: u.email,
    state: A.accessState(u), access_type: u.access_type, access_expires_at: u.access_expires_at,
    last_body: u.last_body, last_sender: u.last_sender, last_at: u.last_at, total: u.total, unread: u.unread,
    needs_reply: u.last_sender === 'advisor',
  })));
});
admin.get('/unread', (_req, res) => {
  res.json({ unread: db.prepare("SELECT COUNT(*) AS n FROM messages WHERE sender = 'advisor' AND read_at IS NULL").get().n });
});
admin.get('/:advisorId', (req, res) => {
  const id = Number(req.params.advisorId);
  const msgs = thread(id, req.query.after);
  db.prepare("UPDATE messages SET read_at = ? WHERE advisor_id = ? AND sender = 'advisor' AND read_at IS NULL").run(Date.now(), id);
  res.json(msgs);
});
admin.post('/:advisorId', up.single('chat'), (req, res) => {
  const id = Number(req.params.advisorId);
  const u = db.prepare("SELECT id FROM users WHERE id = ? AND role IN ('advisor','investor')").get(id);
  if (!u) { if (req.file) up.removeStored(req.file.filename); return res.status(404).json({ error: 'Member not found.' }); }
  const m = addMessage(req, res, id, 'founder');
  if (!m) return;
  notify.founderReplied(id, summary(m));
  res.json(m);
});

module.exports = { member, admin };
