'use strict';
const crypto = require('node:crypto');
const express = require('express');
const bcrypt = require('bcryptjs');
const { db, getSettings, tx } = require('./db');
const A = require('./auth');
const up = require('./uploads');
const { passwordProblem, str } = require('./routes-auth');
const notify = require('./notify');
const mail = require('./mailer');

const r = express.Router();
r.use(A.requireAdmin);

const CATEGORIES = ['board_resolutions', 'registration', 'financials', 'reports', 'legal', 'general'];
const HOUR = 3600 * 1000;

const userRow = (id) => db.prepare('SELECT * FROM users WHERE id = ?').get(id);
const memberOr404 = (req, res) => {
  const u = userRow(Number(req.params.id));
  if (!u || !A.isMember(u)) { res.status(404).json({ error: 'Member not found.' }); return null; }
  return u;
};

/** The admin picks advisor, investor or STEAM-IE shareholder (an investor who joins through the share swap). */
function memberType(v, fallback = { role: 'advisor', investor_type: null }) {
  if (v === 'steam_ie') return { role: 'investor', investor_type: 'steam_ie' };
  if (v === 'investor') return { role: 'investor', investor_type: null };
  if (v === 'advisor') return { role: 'advisor', investor_type: null };
  return fallback;
}

function newUid(role, investorType) {
  const alphabet = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
  const prefix = investorType === 'steam_ie' ? 'VG-SIE-' : role === 'investor' ? 'VG-INV-' : 'VG-ADV-';
  for (;;) {
    const bytes = crypto.randomBytes(6);
    let s = '';
    for (const b of bytes) s += alphabet[b % alphabet.length];
    const uid = prefix + s;
    if (!db.prepare('SELECT 1 FROM users WHERE uid = ?').get(uid)) return uid;
  }
}

function grant(u, type, hours) {
  const now = Date.now();
  const h = Number(hours) > 0 ? Math.min(Number(hours), 24 * 365) : A.tempHours();
  const expires = type === 'temporary' ? now + h * HOUR : null;
  db.prepare(`UPDATE users SET status = 'active', access_type = ?, access_expires_at = ?, approved_at = ?, renewal_requested = 0 WHERE id = ?`)
    .run(type, expires, now, u.id);
  A.logAccess(u.id, type === 'temporary' ? 'approved_temporary' : 'approved_permanent', type === 'temporary' ? `${h} hours` : null);
}

// ---------- overview ----------
r.get('/stats', (_req, res) => {
  const now = Date.now();
  const one = (sql, ...p) => db.prepare(sql).get(...p).n;
  res.json({
    members: one("SELECT COUNT(*) AS n FROM users WHERE role IN ('advisor','investor')"),
    advisors: one("SELECT COUNT(*) AS n FROM users WHERE role = 'advisor'"),
    investors: one("SELECT COUNT(*) AS n FROM users WHERE role = 'investor'"),
    steam_ie: one("SELECT COUNT(*) AS n FROM users WHERE role = 'investor' AND investor_type = 'steam_ie'"),
    pending: one("SELECT COUNT(*) AS n FROM users WHERE status = 'pending'"),
    invited: one("SELECT COUNT(*) AS n FROM users WHERE status = 'invited'"),
    active_temp: one("SELECT COUNT(*) AS n FROM users WHERE status = 'active' AND access_type = 'temporary' AND access_expires_at > ?", now),
    active_perm: one("SELECT COUNT(*) AS n FROM users WHERE status = 'active' AND access_type = 'permanent' AND role IN ('advisor','investor')"),
    kyc_pending: one("SELECT COUNT(*) AS n FROM kyc_docs WHERE status = 'submitted'"),
    invoices_pending: one("SELECT COUNT(*) AS n FROM advisor_invoices WHERE status = 'submitted'"),
    observers: one("SELECT COUNT(*) AS n FROM users WHERE role = 'observer'"),
    requests: one("SELECT COUNT(*) AS n FROM id_requests WHERE status = 'new'"),
    agreements_to_sign: one("SELECT COUNT(*) AS n FROM agreements WHERE status = 'member_signed'"),
    unread: one("SELECT COUNT(*) AS n FROM messages WHERE sender = 'advisor' AND read_at IS NULL"),
    documents: one('SELECT COUNT(*) AS n FROM documents'),
    news: one('SELECT COUNT(*) AS n FROM news'),
    invested: db.prepare('SELECT COALESCE(SUM(amount),0) AS n FROM investments').get().n,
    recent: db.prepare(`SELECT l.action, l.detail, l.at, u.uid, u.name FROM access_log l JOIN users u ON u.id = l.user_id
                        WHERE u.role IN ('advisor','investor') ORDER BY l.at DESC LIMIT 15`).all(),
  });
});

// ---------- members ----------
r.get('/users', (_req, res) => {
  const rows = db.prepare(`SELECT u.*,
      (SELECT COUNT(*) FROM kyc_docs k WHERE k.user_id = u.id) AS kyc_count,
      (SELECT COUNT(*) FROM kyc_docs k WHERE k.user_id = u.id AND k.status = 'submitted') AS kyc_pending,
      (SELECT COALESCE(SUM(amount),0) FROM investments i WHERE i.user_id = u.id) AS invested
    FROM users u WHERE u.role IN ('advisor','investor') ORDER BY u.created_at DESC`).all();
  res.json(rows.map((u) => ({ ...A.publicUser(u), notes: u.notes, kyc_count: u.kyc_count, kyc_pending: u.kyc_pending, invested: u.invested })));
});

r.post('/users', (req, res) => {
  const { role, investor_type } = memberType(req.body.role);
  let uid = str(req.body.uid, 40).toUpperCase();
  if (uid) {
    if (!/^[A-Z0-9][A-Z0-9-]{3,39}$/.test(uid)) return res.status(400).json({ error: 'Custom IDs use letters, numbers and dashes (4–40 characters).' });
    if (uid === 'ADMIN' || db.prepare('SELECT 1 FROM users WHERE uid = ?').get(uid)) return res.status(409).json({ error: 'That ID is already taken.' });
  } else uid = newUid(role, investor_type);
  const name = str(req.body.name, 120) || null;
  const email = str(req.body.email, 160) || null;
  const password = req.body.password ? String(req.body.password) : '';
  const access = ['temporary', 'permanent'].includes(req.body.access) ? req.body.access : null;
  if (password) {
    const p = passwordProblem(password);
    if (p) return res.status(400).json({ error: p });
  }
  if (access && !password) return res.status(400).json({ error: 'Set a starting password to pre-approve access, or leave access empty so the member signs up.' });
  const now = Date.now();
  const info = db.prepare(`INSERT INTO users (uid, role, investor_type, name, email, notes, password_hash, status, signup_at, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
    .run(uid, role, investor_type, name, email, str(req.body.notes, 500) || null, password ? bcrypt.hashSync(password, 10) : null, password ? 'pending' : 'invited', password ? now : null, now);
  const u = userRow(info.lastInsertRowid);
  A.logAccess(u.id, 'id_generated', A.memberLabel(u));
  if (access) grant(u, access, req.body.hours);
  const fresh = userRow(u.id);
  const emailed = fresh.email ? (password ? notify.loginReady(fresh) : notify.invitation(fresh)) : false;
  res.json({ ...A.publicUser(fresh), emailed, email_configured: mail.status().configured });
});

r.get('/users/:id', (req, res) => {
  const u = memberOr404(req, res); if (!u) return;
  res.json({
    user: { ...A.publicUser(u), notes: u.notes },
    kyc: db.prepare('SELECT id, doc_type, original_name, mime, size, status, remark, uploaded_at, reviewed_at FROM kyc_docs WHERE user_id = ? ORDER BY uploaded_at DESC').all(u.id),
    investments: db.prepare('SELECT * FROM investments WHERE user_id = ? ORDER BY invested_on').all(u.id),
    certificates: db.prepare('SELECT id, title, certificate_no, original_name, mime, size, created_at FROM certificates WHERE user_id = ? ORDER BY created_at DESC').all(u.id),
    log: db.prepare('SELECT action, detail, at FROM access_log WHERE user_id = ? ORDER BY at DESC LIMIT 40').all(u.id),
  });
});

r.patch('/users/:id', (req, res) => {
  const u = memberOr404(req, res); if (!u) return;
  const f = (k, max) => (req.body[k] === undefined ? u[k] : str(req.body[k], max) || null);
  const t = memberType(req.body.role, { role: u.role, investor_type: u.investor_type || null });
  db.prepare('UPDATE users SET name = ?, email = ?, phone = ?, organisation = ?, notes = ?, role = ?, investor_type = ? WHERE id = ?')
    .run(f('name', 120), f('email', 160), f('phone', 40), f('organisation', 160), f('notes', 500), t.role, t.investor_type, u.id);
  const fresh = userRow(u.id);
  if (A.memberLabel(fresh) !== A.memberLabel(u)) {
    A.logAccess(u.id, 'member_type_changed', `${A.memberLabel(u)} → ${A.memberLabel(fresh)}`);
    // Standard documents this member no longer needs (and has not signed yet) are withdrawn.
    const AGM = require('./agreements');
    const keep = new Set(AGM.kindsFor(fresh));
    for (const a of db.prepare("SELECT * FROM agreements WHERE user_id = ? AND kind != 'custom' AND status = 'pending'").all(u.id)) {
      if (keep.has(a.kind)) continue;
      db.prepare("UPDATE agreements SET status = 'void', void_reason = ?, updated_at = ? WHERE id = ?").run(`Not needed for ${A.memberLabel(fresh)}s`, Date.now(), a.id);
      AGM.logEvent(a.id, 'Admin', 'Withdrawn', `Member is now a ${A.memberLabel(fresh)}`, req.ip);
    }
  }
  res.json(A.publicUser(fresh));
});

// Email the VINC ID again (or the "login ready" note when a password was set for them).
r.post('/users/:id/invite', (req, res) => {
  const u = memberOr404(req, res); if (!u) return;
  if (!mail.isEmail(u.email || '')) return res.status(400).json({ error: 'Add an email address for this member first.' });
  const ok = u.status === 'invited' ? notify.invitation(u) : notify.loginReady(u);
  res.json({ ok, configured: mail.status().configured });
});

r.post('/users/:id/approve', (req, res) => {
  const u = memberOr404(req, res); if (!u) return;
  if (!u.password_hash) return res.status(400).json({ error: 'This member has not signed up yet.' });
  const type = req.body.type === 'permanent' ? 'permanent' : 'temporary';
  grant(u, type, req.body.hours);
  const fresh = userRow(u.id);
  notify.approved(fresh);
  // Ask them to sign their onboarding agreement, if it is ready and not yet signed.
  const AGM = require('./agreements');
  AGM.ensureRole(fresh, 'Admin');
  const toSign = db.prepare("SELECT * FROM agreements WHERE user_id = ? AND status = 'pending' AND mandatory = 1").all(fresh.id);
  if (toSign.length) notify.agreementReady(fresh, AGM.describe(toSign));
  res.json(A.publicUser(fresh));
});

r.post('/users/:id/reject', (req, res) => {
  const u = memberOr404(req, res); if (!u) return;
  db.prepare("UPDATE users SET status = 'rejected', renewal_requested = 0 WHERE id = ?").run(u.id);
  db.prepare('DELETE FROM sessions WHERE user_id = ?').run(u.id);
  A.logAccess(u.id, 'rejected');
  res.json(A.publicUser(userRow(u.id)));
});

r.post('/users/:id/revoke', (req, res) => {
  const u = memberOr404(req, res); if (!u) return;
  db.prepare("UPDATE users SET status = 'revoked', access_expires_at = NULL WHERE id = ?").run(u.id);
  db.prepare('DELETE FROM sessions WHERE user_id = ?').run(u.id);
  A.logAccess(u.id, 'revoked');
  res.json(A.publicUser(userRow(u.id)));
});

// Back to "invited": clears the password so the member signs up again with the same ID.
r.post('/users/:id/reset', (req, res) => {
  const u = memberOr404(req, res); if (!u) return;
  db.prepare("UPDATE users SET status = 'invited', password_hash = NULL, access_type = NULL, access_expires_at = NULL, renewal_requested = 0 WHERE id = ?").run(u.id);
  db.prepare('DELETE FROM sessions WHERE user_id = ?').run(u.id);
  A.logAccess(u.id, 'reset');
  res.json(A.publicUser(userRow(u.id)));
});

r.delete('/users/:id', (req, res) => {
  const u = memberOr404(req, res); if (!u) return;
  const files = [
    ...db.prepare('SELECT stored_name FROM kyc_docs WHERE user_id = ?').all(u.id),
    ...db.prepare('SELECT stored_name FROM certificates WHERE user_id = ?').all(u.id),
    ...db.prepare('SELECT stored_name FROM documents WHERE audience_user_id = ? AND stored_name IS NOT NULL').all(u.id),
    ...db.prepare('SELECT member_sig AS stored_name FROM agreements WHERE user_id = ? AND member_sig IS NOT NULL').all(u.id),
    ...db.prepare('SELECT executed_name AS stored_name FROM agreements WHERE user_id = ? AND executed_name IS NOT NULL').all(u.id),
    ...db.prepare('SELECT stored_name FROM advisor_invoices WHERE user_id = ?').all(u.id),
    ...db.prepare('SELECT file_stored AS stored_name FROM messages WHERE advisor_id = ? AND file_stored IS NOT NULL').all(u.id),
  ];
  db.prepare('DELETE FROM users WHERE id = ?').run(u.id);
  files.forEach((f) => up.removeStored(f.stored_name));
  res.json({ ok: true });
});

// ---------- view-only accounts (e.g. the Company Secretary) ----------
function newPassword() {
  // 14 characters from an alphabet without look-alikes, always with letters and digits.
  const al = 'abcdefghjkmnpqrstuvwxyzABCDEFGHJKLMNPQRSTUVWXYZ', dg = '23456789', all = al + dg;
  for (;;) {
    let p = '';
    for (const b of crypto.randomBytes(14)) p += all[b % all.length];
    if (/[A-Za-z]/.test(p) && /[0-9]/.test(p)) return p;
  }
}
const viewerRow = (id) => { const u = userRow(Number(id)); return u && u.role === 'viewer' ? u : null; };
const viewerOut = (u) => ({ id: u.id, uid: u.uid, name: u.name, email: u.email, organisation: u.organisation, kyc_access: u.kyc_access === 1, status: u.status, state: A.accessState(u), created_at: u.created_at, last_login_at: u.last_login_at,
  views: db.prepare("SELECT COUNT(*) AS n FROM access_log WHERE user_id = ? AND action IN ('viewed_document','viewed_agreement','viewed_kyc')").get(u.id).n });

r.get('/viewers', (_req, res) => res.json(db.prepare("SELECT * FROM users WHERE role = 'viewer' ORDER BY created_at DESC").all().map(viewerOut)));

r.post('/viewers', (req, res) => {
  req.body = req.body || {};
  const name = str(req.body.name, 120);
  if (!name) return res.status(400).json({ error: 'Enter the person’s name.' });
  let uid = str(req.body.uid, 40).toUpperCase();
  if (uid) {
    if (!/^[A-Z0-9][A-Z0-9-]{3,39}$/.test(uid)) return res.status(400).json({ error: 'IDs use letters, numbers and dashes (4–40 characters).' });
    if (uid === 'ADMIN' || db.prepare('SELECT 1 FROM users WHERE uid = ?').get(uid)) return res.status(409).json({ error: 'That ID is already taken.' });
  } else {
    const org = str(req.body.organisation, 80).toLowerCase();
    const prefix = org.startsWith('director') ? 'VG-DIR-' : org.startsWith('company sec') || !org ? 'VG-CS-' : org.startsWith('employee') ? 'VG-EMP-' : 'VG-VW-';
    for (let n = 1; ; n++) { uid = `${prefix}${String(n).padStart(2, '0')}`; if (!db.prepare('SELECT 1 FROM users WHERE uid = ?').get(uid)) break; }
  }
  let password = req.body.password ? String(req.body.password) : '';
  if (password) { const p = passwordProblem(password); if (p) return res.status(400).json({ error: p }); } else password = newPassword();
  const now = Date.now();
  const designation = str(req.body.organisation, 80) || 'Company Secretary';
  const kyc = req.body.kyc_access === undefined ? A.kycDefault(designation) : (req.body.kyc_access === true || req.body.kyc_access === '1' || req.body.kyc_access === 'on' ? 1 : 0);
  const id = db.prepare("INSERT INTO users (uid, role, name, email, organisation, kyc_access, password_hash, status, access_type, approved_at, signup_at, created_at) VALUES (?, 'viewer', ?, ?, ?, ?, ?, 'active', 'permanent', ?, ?, ?)")
    .run(uid, name, str(req.body.email, 160) || null, designation, kyc, bcrypt.hashSync(password, 10), now, now, now).lastInsertRowid;
  A.logAccess(id, 'id_generated', 'view-only account');
  // The password is shown to the admin once and never stored in readable form.
  res.json({ ...viewerOut(userRow(id)), password });
});

r.post('/viewers/:id/password', (req, res) => {
  const u = viewerRow(req.params.id); if (!u) return res.status(404).json({ error: 'Not found.' });
  const b = req.body || {};      // the reset is usually sent with no body
  let password = b.password ? String(b.password) : '';
  if (password) { const p = passwordProblem(password); if (p) return res.status(400).json({ error: p }); } else password = newPassword();
  db.prepare('UPDATE users SET password_hash = ? WHERE id = ?').run(bcrypt.hashSync(password, 10), u.id);
  db.prepare('DELETE FROM sessions WHERE user_id = ?').run(u.id);
  A.logAccess(u.id, 'password_changed', 'reset by admin');
  res.json({ ...viewerOut(userRow(u.id)), password });
});

r.post('/viewers/:id/revoke', (req, res) => setViewerAccess(req, res, true));
r.post('/viewers/:id/restore', (req, res) => setViewerAccess(req, res, false));
function setViewerAccess(req, res, revoke) {
  const u = viewerRow(req.params.id); if (!u) return res.status(404).json({ error: 'Not found.' });
  db.prepare('UPDATE users SET status = ? WHERE id = ?').run(revoke ? 'revoked' : 'active', u.id);
  if (revoke) db.prepare('DELETE FROM sessions WHERE user_id = ?').run(u.id);
  A.logAccess(u.id, revoke ? 'revoked' : 'approved_permanent', 'view-only account');
  res.json(viewerOut(userRow(u.id)));
}

// Turn members' KYC documents on or off for one view-only account.
r.patch('/viewers/:id', (req, res) => {
  const u = viewerRow(req.params.id); if (!u) return res.status(404).json({ error: 'Not found.' });
  const b = req.body || {};
  if (b.kyc_access !== undefined) {
    db.prepare('UPDATE users SET kyc_access = ? WHERE id = ?').run(b.kyc_access ? 1 : 0, u.id);
    A.logAccess(u.id, b.kyc_access ? 'kyc_access_on' : 'kyc_access_off', 'set by admin');
  }
  res.json(viewerOut(userRow(u.id)));
});

r.get('/viewers/:id/log', (req, res) => {
  const u = viewerRow(req.params.id); if (!u) return res.status(404).json({ error: 'Not found.' });
  res.json(db.prepare('SELECT action, detail, at FROM access_log WHERE user_id = ? ORDER BY at DESC LIMIT 100').all(u.id));
});

r.delete('/viewers/:id', (req, res) => {
  const u = viewerRow(req.params.id); if (!u) return res.status(404).json({ error: 'Not found.' });
  db.prepare('DELETE FROM users WHERE id = ?').run(u.id);
  res.json({ ok: true });
});

// ---------- advisors' monthly invoices ----------
r.get('/invoices', (_req, res) => {
  const { monthLabel } = require('./routes-member');
  const rows = db.prepare(`SELECT i.id, i.month, i.invoice_no, i.amount, i.note, i.original_name, i.mime, i.size, i.status, i.admin_note, i.paid_on, i.payment_ref, i.uploaded_at, i.reviewed_at,
                                  u.id AS user_id, u.name, u.uid, u.email
                           FROM advisor_invoices i JOIN users u ON u.id = i.user_id ORDER BY (i.status = 'submitted') DESC, i.month DESC, i.uploaded_at DESC`).all();
  res.json(rows.map((r2) => ({ ...r2, month_label: monthLabel(r2.month) })));
});

r.post('/invoices/:id/review', (req, res) => {
  const inv = db.prepare('SELECT * FROM advisor_invoices WHERE id = ?').get(req.params.id);
  if (!inv) return res.status(404).json({ error: 'Not found.' });
  const b = req.body || {};
  const status = ['submitted', 'approved', 'paid', 'rejected'].includes(b.status) ? b.status : null;
  if (!status) return res.status(400).json({ error: 'Choose what to do with this invoice.' });
  const note = str(b.note, 300) || null;
  if (status === 'rejected' && !note) return res.status(400).json({ error: 'Say why the invoice is not accepted, so the advisor can fix it.' });
  let paidOn = null, ref = null;
  if (status === 'paid') {
    paidOn = str(b.paid_on, 10);
    if (!/^\d{4}-\d{2}-\d{2}$/.test(paidOn)) return res.status(400).json({ error: 'Enter the payment date.' });
    ref = str(b.payment_ref, 60) || null;
  }
  db.prepare('UPDATE advisor_invoices SET status = ?, admin_note = ?, paid_on = ?, payment_ref = ?, reviewed_at = ? WHERE id = ?')
    .run(status, note, paidOn, ref, Date.now(), inv.id);
  const fresh = db.prepare('SELECT * FROM advisor_invoices WHERE id = ?').get(inv.id);
  const { monthLabel } = require('./routes-member');
  A.logAccess(inv.user_id, `invoice_${status}`, monthLabel(inv.month));
  if (status !== 'submitted') notify.invoiceReviewed(userRow(inv.user_id), { ...fresh, month_label: monthLabel(fresh.month) });
  res.json({ ...fresh, month_label: monthLabel(fresh.month) });
});

// ---------- observers: see the data room only, and can upgrade themselves to advisors ----------
const observerRow = (id) => { const u = userRow(Number(id)); return u && u.role === 'observer' ? u : null; };
const observerOut = (u) => ({ id: u.id, uid: u.uid, name: u.name, email: u.email, status: u.status, state: A.accessState(u), created_at: u.created_at, last_login_at: u.last_login_at,
  views: db.prepare("SELECT COUNT(*) AS n FROM access_log WHERE user_id = ? AND action = 'viewed_document'").get(u.id).n });
r.get('/observers', (_req, res) => {
  const upgraded = db.prepare(`SELECT u.id, u.uid, u.name, l.at FROM access_log l JOIN users u ON u.id = l.user_id
                               WHERE l.action = 'upgraded_to_advisor' ORDER BY l.at DESC LIMIT 20`).all();
  res.json({ observers: db.prepare("SELECT * FROM users WHERE role = 'observer' ORDER BY created_at DESC").all().map(observerOut), upgraded });
});
r.post('/observers', (req, res) => {
  const b = req.body || {};
  const name = str(b.name, 120);
  if (!name) return res.status(400).json({ error: 'Enter the person’s name.' });
  let uid = str(b.uid, 40).toUpperCase();
  if (uid) {
    if (!/^[A-Z0-9][A-Z0-9-]{3,39}$/.test(uid)) return res.status(400).json({ error: 'IDs use letters, numbers and dashes (4–40 characters).' });
    if (uid === 'ADMIN' || db.prepare('SELECT 1 FROM users WHERE uid = ?').get(uid)) return res.status(409).json({ error: 'That ID is already taken.' });
  } else {
    for (let n = 1; ; n++) { uid = `VG-OBS-${String(n).padStart(2, '0')}`; if (!db.prepare('SELECT 1 FROM users WHERE uid = ?').get(uid)) break; }
  }
  const email = str(b.email, 160) || null;
  if (email && !mail.isEmail(email)) return res.status(400).json({ error: 'Enter a valid email address.' });
  if (email && db.prepare('SELECT 1 FROM users WHERE lower(email) = lower(?)').get(email)) return res.status(409).json({ error: 'Someone on the portal already uses that email.' });
  const now = Date.now();
  // With an email: the onboarding email, like members get (VINC ID and a link to choose a password).
  // Without one, or if the admin prefers: a generated password, shown once, to share privately.
  const invite = !!email && b.send_invite !== false && b.send_invite !== '0';
  const password = invite ? null : newPassword();
  const id = db.prepare("INSERT INTO users (uid, role, name, email, phone, organisation, password_hash, status, access_type, approved_at, signup_at, created_at) VALUES (?, 'observer', ?, ?, ?, ?, ?, ?, 'permanent', ?, ?, ?)")
    .run(uid, name, email, str(b.phone, 40) || null, str(b.organisation, 160) || null, password ? bcrypt.hashSync(password, 10) : null, invite ? 'invited' : 'active', invite ? null : now, invite ? null : now, now).lastInsertRowid;
  A.logAccess(id, 'id_generated', 'observer');
  const fresh = userRow(id);
  if (invite) return res.json({ ...observerOut(fresh), invited: true, emailed: notify.invitation(fresh), email_configured: mail.status().configured });
  res.json({ ...observerOut(fresh), password });
});

// Send (or send again) the onboarding email: their VINC ID and a link to choose a password. Any password they
// had stops working; an email address can be added here if the observer has none yet.
r.post('/observers/:id/invite', (req, res) => {
  const u = observerRow(req.params.id); if (!u) return res.status(404).json({ error: 'Not found.' });
  const b = req.body || {};
  let email = u.email;
  if (b.email !== undefined && str(b.email, 160)) {
    email = str(b.email, 160);
    if (!mail.isEmail(email)) return res.status(400).json({ error: 'Enter a valid email address.' });
    if (db.prepare('SELECT 1 FROM users WHERE lower(email) = lower(?) AND id != ?').get(email, u.id)) return res.status(409).json({ error: 'Someone on the portal already uses that email.' });
  }
  if (!email) return res.status(400).json({ error: 'Add an email address for this observer first.' });
  db.prepare("UPDATE users SET email = ?, password_hash = NULL, status = 'invited' WHERE id = ?").run(email, u.id);
  db.prepare('DELETE FROM sessions WHERE user_id = ?').run(u.id);
  A.logAccess(u.id, 'invited', 'observer onboarding email');
  const fresh = userRow(u.id);
  res.json({ ...observerOut(fresh), emailed: notify.invitation(fresh), email_configured: mail.status().configured });
});
r.post('/observers/:id/password', (req, res) => {
  const u = observerRow(req.params.id); if (!u) return res.status(404).json({ error: 'Not found.' });
  const password = newPassword();
  db.prepare('UPDATE users SET password_hash = ? WHERE id = ?').run(bcrypt.hashSync(password, 10), u.id);
  db.prepare('DELETE FROM sessions WHERE user_id = ?').run(u.id);
  A.logAccess(u.id, 'password_changed', 'reset by admin');
  res.json({ ...observerOut(userRow(u.id)), password });
});
r.post('/observers/:id/revoke', (req, res) => setObserverAccess(req, res, true));
r.post('/observers/:id/restore', (req, res) => setObserverAccess(req, res, false));
function setObserverAccess(req, res, revoke) {
  const u = observerRow(req.params.id); if (!u) return res.status(404).json({ error: 'Not found.' });
  // Restoring someone who never chose a password puts them back to "invited".
  db.prepare('UPDATE users SET status = ? WHERE id = ?').run(revoke ? 'revoked' : (u.password_hash ? 'active' : 'invited'), u.id);
  if (revoke) db.prepare('DELETE FROM sessions WHERE user_id = ?').run(u.id);
  A.logAccess(u.id, revoke ? 'revoked' : 'approved_permanent', 'observer');
  res.json(observerOut(userRow(u.id)));
}
r.delete('/observers/:id', (req, res) => {
  const u = observerRow(req.params.id); if (!u) return res.status(404).json({ error: 'Not found.' });
  db.prepare('DELETE FROM users WHERE id = ?').run(u.id);
  res.json({ ok: true });
});

// ---------- news ----------
const NEWS_COLS = () => require('./routes-auth').NEWS_COLS;
const yes = (v) => v === true || v === 1 || ['1', 'true', 'on', 'yes'].includes(String(v).toLowerCase());
r.get('/news', (_req, res) => res.json(db.prepare(`SELECT ${NEWS_COLS()} FROM news ORDER BY pinned DESC, created_at DESC`).all()));
// A post can carry one PDF, image or video (field "file"), sent as multipart; plain JSON posts still work.
r.post('/news', up.single('news'), (req, res) => {
  const title = str(req.body.title, 200), body = str(req.body.body, 8000);
  const f = req.file;
  if (!title || (!body && !f)) {
    if (f) up.removeStored(f.filename);
    return res.status(400).json({ error: 'Add a headline and the news text (or attach a PDF, image or video).' });
  }
  const vis = req.body.visibility === 'public' ? 'public' : 'members';
  const info = db.prepare('INSERT INTO news (title, body, tag, visibility, pinned, created_at, file_stored, file_name, file_mime, file_size) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)')
    .run(title, body, str(req.body.tag, 40) || null, vis, yes(req.body.pinned) ? 1 : 0, Date.now(),
      f ? f.filename : null, f ? f.originalname.slice(0, 200) : null, f ? f.vgMime : null, f ? f.size : null);
  const row = db.prepare('SELECT * FROM news WHERE id = ?').get(info.lastInsertRowid);
  if (req.body.notify === undefined || yes(req.body.notify)) notify.newsPublished(row);
  res.json(db.prepare(`SELECT ${NEWS_COLS()} FROM news WHERE id = ?`).get(row.id));
});
r.put('/news/:id', up.single('news'), (req, res) => {
  const f = req.file;
  const drop = () => { if (f) up.removeStored(f.filename); };
  const n = db.prepare('SELECT * FROM news WHERE id = ?').get(req.params.id);
  if (!n) { drop(); return res.status(404).json({ error: 'This post no longer exists.' }); }
  const b = req.body || {};
  const title = str(b.title, 200), body = str(b.body, 8000);
  const removeFile = yes(b.remove_file);
  const keepsFile = !!f || (!!n.file_stored && !removeFile);
  if (!title || (!body && !keepsFile)) { drop(); return res.status(400).json({ error: 'Add a headline and the news text (or attach a PDF, image or video).' }); }
  const vis = b.visibility === 'public' ? 'public' : b.visibility === 'members' ? 'members' : n.visibility;
  const pinned = b.pinned === undefined ? n.pinned : (yes(b.pinned) ? 1 : 0);
  let file = { stored: n.file_stored, name: n.file_name, mime: n.file_mime, size: n.file_size };
  if (f) file = { stored: f.filename, name: f.originalname.slice(0, 200), mime: f.vgMime, size: f.size };
  else if (removeFile) file = { stored: null, name: null, mime: null, size: null };
  db.prepare('UPDATE news SET title = ?, body = ?, tag = ?, visibility = ?, pinned = ?, file_stored = ?, file_name = ?, file_mime = ?, file_size = ?, edited_at = ? WHERE id = ?')
    .run(title, body, str(b.tag, 40) || null, vis, pinned, file.stored, file.name, file.mime, file.size, Date.now(), n.id);
  if (n.file_stored && n.file_stored !== file.stored) up.removeStored(n.file_stored);
  res.json(db.prepare(`SELECT ${NEWS_COLS()} FROM news WHERE id = ?`).get(n.id));
});
r.patch('/news/:id', (req, res) => {
  const n = db.prepare('SELECT * FROM news WHERE id = ?').get(req.params.id);
  if (!n) return res.status(404).json({ error: 'Not found.' });
  db.prepare('UPDATE news SET pinned = ?, visibility = ? WHERE id = ?')
    .run(req.body.pinned === undefined ? n.pinned : (req.body.pinned ? 1 : 0), ['public', 'members'].includes(req.body.visibility) ? req.body.visibility : n.visibility, n.id);
  res.json(db.prepare(`SELECT ${NEWS_COLS()} FROM news WHERE id = ?`).get(n.id));
});
r.delete('/news/:id', (req, res) => {
  const n = db.prepare('SELECT file_stored FROM news WHERE id = ?').get(req.params.id);
  db.prepare('DELETE FROM news WHERE id = ?').run(req.params.id);
  if (n && n.file_stored) up.removeStored(n.file_stored);
  res.json({ ok: true });
});

// ---------- documents (PDF, Excel or link; all view only) ----------
r.get('/documents', (_req, res) => {
  res.json(db.prepare(`SELECT d.id, d.title, d.description, d.category, d.kind, d.original_name, d.size, d.url, d.created_at, d.audience_user_id, d.link_frameable, d.link_reason,
                              u.uid AS audience_uid, u.name AS audience_name
                       FROM documents d LEFT JOIN users u ON u.id = d.audience_user_id ORDER BY d.created_at DESC`).all());
});

r.post('/documents', up.single((req) => (req.body.kind === 'excel' ? 'excel' : 'pdf')), async (req, res) => {
  const kind = ['pdf', 'excel', 'link'].includes(req.body.kind) ? req.body.kind : null;
  const cleanup = () => req.file && up.removeStored(req.file.filename);
  const title = str(req.body.title, 200);
  if (!kind) { cleanup(); return res.status(400).json({ error: 'Choose PDF, Excel or link.' }); }
  if (!title) { cleanup(); return res.status(400).json({ error: 'Give the document a title.' }); }
  const category = CATEGORIES.includes(req.body.category) ? req.body.category : 'general';
  let audience = req.body.audience_user_id ? Number(req.body.audience_user_id) : null;
  if (audience && !db.prepare("SELECT 1 FROM users WHERE id = ? AND role IN ('advisor','investor')").get(audience)) audience = null;
  let url = null;
  if (kind === 'link') {
    cleanup();
    try {
      const u = new URL(str(req.body.url, 2000));
      if (!['https:', 'http:'].includes(u.protocol)) throw new Error();
      url = u.toString();
    } catch { return res.status(400).json({ error: 'Enter a full web address starting with https://' }); }
  } else if (!req.file) return res.status(400).json({ error: 'Choose a file to upload.' });
  const info = db.prepare(`INSERT INTO documents (title, description, category, kind, stored_name, original_name, mime, size, url, audience_user_id, created_at)
                           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
    .run(title, str(req.body.description, 1000) || null, category, kind,
      req.file ? req.file.filename : null, req.file ? req.file.originalname.slice(0, 200) : null,
      req.file ? req.file.vgMime : null, req.file ? req.file.size : null, url, audience, Date.now());
  notify.documentPublished(db.prepare('SELECT * FROM documents WHERE id = ?').get(info.lastInsertRowid));
  let link = null;
  if (kind === 'link') {
    // Find out now whether the site can be shown inside the portal, so the admin knows straight away.
    link = await require('./links').check(url);
    db.prepare('UPDATE documents SET link_embed = ?, link_frameable = ?, link_reason = ?, link_checked_at = ? WHERE id = ?')
      .run(link.embed_url, link.frameable == null ? null : (link.frameable ? 1 : 0), link.reason, Date.now(), info.lastInsertRowid);
    link.message = link.reason ? require('./links').REASONS[link.reason] : null;
  }
  res.json({ id: Number(info.lastInsertRowid), link });
});

r.delete('/documents/:id', (req, res) => {
  const d = db.prepare('SELECT * FROM documents WHERE id = ?').get(req.params.id);
  if (!d) return res.status(404).json({ error: 'Not found.' });
  db.prepare('DELETE FROM documents WHERE id = ?').run(d.id);
  up.removeStored(d.stored_name);
  res.json({ ok: true });
});

// ---------- KYC ----------
r.get('/kyc', (_req, res) => {
  res.json(db.prepare(`SELECT k.id, k.doc_type, k.original_name, k.mime, k.size, k.status, k.remark, k.uploaded_at, k.reviewed_at, u.id AS user_id, u.uid, u.name
                       FROM kyc_docs k JOIN users u ON u.id = k.user_id ORDER BY (k.status = 'submitted') DESC, k.uploaded_at DESC`).all());
});
r.post('/kyc/:id/review', (req, res) => {
  const k = db.prepare('SELECT * FROM kyc_docs WHERE id = ?').get(req.params.id);
  if (!k) return res.status(404).json({ error: 'Not found.' });
  const status = ['verified', 'rejected', 'submitted'].includes(req.body.status) ? req.body.status : null;
  if (!status) return res.status(400).json({ error: 'Choose verified or rejected.' });
  db.prepare('UPDATE kyc_docs SET status = ?, remark = ?, reviewed_at = ? WHERE id = ?').run(status, str(req.body.remark, 300) || null, Date.now(), k.id);
  A.logAccess(k.user_id, 'kyc_' + status, k.doc_type);
  if (status !== 'submitted') notify.kycReviewed(userRow(k.user_id), { ...k, status, remark: str(req.body.remark, 300) || null });
  res.json({ ok: true });
});

// ---------- investments & certificates ----------
r.get('/investments', (_req, res) => {
  res.json({
    investments: db.prepare(`SELECT i.*, u.uid, u.name FROM investments i JOIN users u ON u.id = i.user_id ORDER BY i.invested_on DESC, i.id DESC`).all(),
    certificates: db.prepare(`SELECT c.id, c.title, c.certificate_no, c.original_name, c.mime, c.size, c.created_at, c.user_id, u.uid, u.name
                              FROM certificates c JOIN users u ON u.id = c.user_id ORDER BY c.created_at DESC`).all(),
  });
});
r.post('/investments', (req, res) => {
  const userId = Number(req.body.user_id);
  if (!db.prepare("SELECT 1 FROM users WHERE id = ? AND role IN ('advisor','investor')").get(userId)) return res.status(400).json({ error: 'Choose a member.' });
  const amount = Number(req.body.amount), shares = Number(req.body.shares);
  const on = str(req.body.invested_on, 10);
  if (!/^\d{4}-\d{2}-\d{2}$/.test(on)) return res.status(400).json({ error: 'Choose the investment date.' });
  if (!(amount > 0) || !(shares > 0)) return res.status(400).json({ error: 'Amount and shares must be more than zero.' });
  db.prepare('INSERT INTO investments (user_id, invested_on, amount, shares, round, note, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)')
    .run(userId, on, amount, shares, str(req.body.round, 80) || null, str(req.body.note, 300) || null, Date.now());
  A.logAccess(userId, 'investment_recorded', `${amount}`);
  notify.investmentRecorded(userRow(userId), { invested_on: on, amount, shares, round: str(req.body.round, 80) || null });
  res.json({ ok: true });
});
r.delete('/investments/:id', (req, res) => { db.prepare('DELETE FROM investments WHERE id = ?').run(req.params.id); res.json({ ok: true }); });

r.post('/certificates', up.single('certificate'), (req, res) => {
  const userId = Number(req.body.user_id);
  const cleanup = () => req.file && up.removeStored(req.file.filename);
  if (!db.prepare("SELECT 1 FROM users WHERE id = ? AND role IN ('advisor','investor')").get(userId)) { cleanup(); return res.status(400).json({ error: 'Choose a member.' }); }
  if (!req.file) return res.status(400).json({ error: 'Choose the certificate file (PDF or image).' });
  db.prepare('INSERT INTO certificates (user_id, title, certificate_no, stored_name, original_name, mime, size, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)')
    .run(userId, str(req.body.title, 200) || 'Share certificate', str(req.body.certificate_no, 60) || null, req.file.filename, req.file.originalname.slice(0, 200), req.file.vgMime, req.file.size, Date.now());
  A.logAccess(userId, 'certificate_issued', str(req.body.certificate_no, 60) || null);
  notify.certificateIssued(userRow(userId), { title: str(req.body.title, 200) || 'Share certificate', certificate_no: str(req.body.certificate_no, 60) || null });
  res.json({ ok: true });
});
r.delete('/certificates/:id', (req, res) => {
  const c = db.prepare('SELECT * FROM certificates WHERE id = ?').get(req.params.id);
  if (!c) return res.status(404).json({ error: 'Not found.' });
  db.prepare('DELETE FROM certificates WHERE id = ?').run(c.id);
  up.removeStored(c.stored_name);
  res.json({ ok: true });
});

// ---------- share price ----------
r.get('/prices', (_req, res) => res.json(db.prepare('SELECT * FROM share_prices ORDER BY on_date, id').all()));
r.post('/prices', (req, res) => {
  const on = str(req.body.on_date, 10), price = Number(req.body.price);
  const kind = req.body.kind === 'projected' ? 'projected' : 'actual';
  if (!/^\d{4}-\d{2}-\d{2}$/.test(on)) return res.status(400).json({ error: 'Choose a date.' });
  if (!(price > 0)) return res.status(400).json({ error: 'Price must be more than zero.' });
  db.prepare('INSERT INTO share_prices (on_date, price, kind, note, created_at) VALUES (?, ?, ?, ?, ?)').run(on, price, kind, str(req.body.note, 200) || null, Date.now());
  if (kind === 'actual') notify.priceUpdated({ on_date: on, price, note: str(req.body.note, 200) || null });
  res.json({ ok: true });
});
r.delete('/prices/:id', (req, res) => { db.prepare('DELETE FROM share_prices WHERE id = ?').run(req.params.id); res.json({ ok: true }); });

// ---------- settings ----------
const EDITABLE = ['company_name', 'founder_name', 'currency', 'temp_access_hours', 'contact_email'];
// ---------- VINC ID requests from the public site ----------
r.get('/requests', (_req, res) => {
  res.json(db.prepare(`SELECT r.id, r.name, r.email, r.phone, r.organisation, r.role, r.message, r.status, r.created_at, r.handled_at, r.user_id, u.uid
                       FROM id_requests r LEFT JOIN users u ON u.id = r.user_id ORDER BY (r.status = 'new') DESC, r.created_at DESC LIMIT 300`).all());
});
r.post('/requests/:id/approve', (req, res) => {
  const q = db.prepare('SELECT * FROM id_requests WHERE id = ?').get(req.params.id);
  if (!q) return res.status(404).json({ error: 'Not found.' });
  if (q.status !== 'new') return res.status(400).json({ error: 'This request has already been handled.' });
  if (db.prepare("SELECT 1 FROM users WHERE lower(email) = lower(?) AND role IN ('advisor','investor')").get(q.email)) return res.status(409).json({ error: 'A member with this email already exists.' });
  const { role, investor_type } = memberType(req.body.role, memberType(q.role));
  const now = Date.now();
  const user = tx(() => {
    const info = db.prepare("INSERT INTO users (uid, role, investor_type, name, email, phone, organisation, notes, status, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'invited', ?)")
      .run(newUid(role, investor_type), role, investor_type, q.name, q.email, q.phone, q.organisation, q.message ? `Request: ${q.message}`.slice(0, 500) : null, now);
    db.prepare("UPDATE id_requests SET status = 'approved', user_id = ?, handled_at = ? WHERE id = ?").run(info.lastInsertRowid, now, q.id);
    return userRow(info.lastInsertRowid);
  });
  A.logAccess(user.id, 'id_generated', `${A.memberLabel(user)} (from website request)`);
  const emailed = notify.invitation(user);
  res.json({ ...A.publicUser(user), emailed, email_configured: mail.status().configured });
});
r.post('/requests/:id/dismiss', (req, res) => {
  db.prepare("UPDATE id_requests SET status = 'dismissed', handled_at = ? WHERE id = ? AND status = 'new'").run(Date.now(), req.params.id);
  res.json({ ok: true });
});

// ---------- email ----------
r.get('/email', (_req, res) => {
  res.json({ ...mail.status(), log: db.prepare('SELECT to_addr, subject, kind, status, error, at FROM email_log ORDER BY id DESC LIMIT 40').all() });
});
r.post('/email/test', async (req, res) => {
  const to = str(req.body.to, 160) || mail.ADMIN_EMAIL;
  if (!mail.isEmail(to)) return res.status(400).json({ error: 'Enter an email address to send the test to.' });
  const check = await mail.verify();
  if (!check.ok) return res.status(502).json({ error: 'Could not connect to the mail server: ' + check.error });
  mail.send({ to, kind: 'test', subject: 'VINC Global test email', title: 'Email is working',
    lines: ['This is a test from VINC Global. If you can read this, members will receive their VINC IDs, approvals and updates by email.'] });
  res.json({ ok: true, to });
});

r.get('/settings', (_req, res) => res.json(getSettings()));
r.put('/settings', (req, res) => {
  const set = db.prepare('INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value');
  tx(() => {
    for (const k of EDITABLE) {
      if (req.body[k] === undefined) continue;
      let v = str(String(req.body[k]), 120);
      if (k === 'temp_access_hours') { const h = Math.round(Number(v)); if (!(h >= 1 && h <= 24 * 30)) continue; v = String(h); }
      if (v) set.run(k, v);
    }
  });
  res.json(getSettings());
});

module.exports = { router: r, CATEGORIES };
