'use strict';
// View-only accounts (for example the Company Secretary): every document the admin published in the data room,
// every agreement anyone has signed, and members' KYC documents. Nothing can be changed, downloaded or sent from here; each view is
// recorded in the access log.
const fs = require('node:fs');
const express = require('express');
const { db } = require('./db');
const A = require('./auth');
const AG = require('./agreements');

const r = express.Router();
r.use(A.requireViewOnly);
// Directors, the company secretary and staff only (observers see the documents page alone).
const viewersOnly = (req, res, next) => (req.user.role === 'viewer' ? next() : res.status(403).json({ error: 'Not part of your access.' }));

r.get('/documents', (req, res) => {
  const observer = req.user.role === 'observer';
  res.json(db.prepare(`SELECT d.id, d.title, d.description, d.category, d.kind, d.original_name, d.size, d.url, d.created_at, d.link_frameable, d.link_reason,
                              u.name AS audience_name, u.uid AS audience_uid
                       FROM documents d LEFT JOIN users u ON u.id = d.audience_user_id
                       ${observer ? 'WHERE d.audience_user_id IS NULL' : ''} ORDER BY d.created_at DESC`).all());
});

// News from the VINC team, as members see it. Observers only (the Company Secretary's access is unchanged).
r.get('/news', (req, res) => {
  if (req.user.role !== 'observer') return res.status(403).json({ error: 'Not part of your access.' });
  res.json(db.prepare(`SELECT ${require('./routes-auth').NEWS_COLS} FROM news ORDER BY pinned DESC, created_at DESC LIMIT 30`).all());
});

// "Email me the news": observers can turn the news emails off (and on again).
r.patch('/prefs', (req, res) => {
  if (req.user.role !== 'observer') return res.status(403).json({ error: 'Not part of your access.' });
  db.prepare('UPDATE users SET email_updates = ? WHERE id = ?').run((req.body || {}).email_updates ? 1 : 0, req.user.id);
  res.json(A.publicUser(db.prepare('SELECT * FROM users WHERE id = ?').get(req.user.id)));
});

// An observer becomes an advisor: the full advisor portal with a temporary window, and the onboarding agreements
// to sign (which make them permanent, as for any advisor).
r.post('/upgrade', (req, res) => {
  const u = req.user;
  if (u.role !== 'observer') return res.status(403).json({ error: 'Only observers can upgrade themselves.' });
  if (!(req.body && req.body.confirm === true)) return res.status(400).json({ error: 'Please confirm the upgrade.' });
  const now = Date.now();
  db.prepare("UPDATE users SET role = 'advisor', investor_type = NULL, status = 'active', access_type = 'temporary', access_expires_at = ?, approved_at = ?, renewal_requested = 0 WHERE id = ?")
    .run(now + A.tempHours() * 3600e3, now, u.id);
  A.logAccess(u.id, 'upgraded_to_advisor', 'by themselves, from observer');
  const fresh = db.prepare('SELECT * FROM users WHERE id = ?').get(u.id);
  const created = AG.ensureRole(fresh, 'System');
  const notify = require('./notify');
  if (created.length) notify.agreementReady(fresh, AG.describe(created));
  notify.adminObserverUpgraded(fresh);
  res.json({ ok: true, user: A.publicUser(fresh), redirect: '/advisor' });
});

// Members' KYC documents, newest first, with who they belong to and where the review stands.
r.get('/kyc', viewersOnly, (req, res) => {
  if (!A.canSeeKyc(req.user)) return res.status(403).json({ error: 'KYC documents are not part of your access.' });
  res.json(db.prepare(`SELECT k.id, k.doc_type, k.original_name, k.mime, k.size, k.status, k.remark, k.uploaded_at, k.reviewed_at,
                              u.name AS member_name, u.uid AS member_uid, u.role AS member_role, u.investor_type AS member_type
                       FROM kyc_docs k JOIN users u ON u.id = k.user_id
                       WHERE u.role IN ('advisor','investor') ORDER BY k.uploaded_at DESC`).all()
    .map((k) => ({ ...k, member_label: A.memberLabel({ role: k.member_role, investor_type: k.member_type }) })));
});

// Signed means signed by the member (waiting for VINC) or by both parties (executed).
r.get('/agreements', viewersOnly, (_req, res) => {
  const rows = db.prepare(`SELECT a.*, u.name AS member_name, u.uid AS member_uid, u.role AS member_role, u.investor_type AS member_type
                           FROM agreements a JOIN users u ON u.id = a.user_id
                           WHERE a.status IN ('member_signed','executed') ORDER BY COALESCE(a.company_signed_at, a.member_signed_at) DESC`).all();
  res.json(rows.map((a) => ({
    id: a.id, ref: a.joint_ref || a.ref, title: AG.titleOf(a), status: a.status, kind: a.kind, joint: AG.jointInfo(a),
    member: { name: a.member_name, uid: a.member_uid, label: A.memberLabel({ role: a.member_role, investor_type: a.member_type }) },
    member_signed_at: a.member_signed_at, member_place: a.member_place,
    company_signed_at: a.company_signed_at, company_place: a.company_place, company_signer: a.company_signer,
  })));
});

r.get('/agreements/:id/pdf', viewersOnly, async (req, res) => {
  const a = db.prepare('SELECT * FROM agreements WHERE id = ?').get(req.params.id);
  if (!a || !['member_signed', 'executed'].includes(a.status)) return res.status(404).json({ error: 'Not found.' });
  A.logAccess(req.user.id, 'viewed_agreement', `${AG.titleOf(a)} ${a.ref}`);
  res.setHeader('Content-Type', 'application/pdf');
  res.setHeader('Cache-Control', 'no-store, private');
  res.setHeader('Content-Disposition', 'inline; filename="agreement.pdf"');
  if (a.status === 'executed') {
    const p = AG.filePath(a.executed_name);
    if (!fs.existsSync(p)) return res.status(404).json({ error: 'File missing on the server.' });
    return fs.createReadStream(p).pipe(res);
  }
  try { res.end(await AG.buildPdf(a, { withCompany: false, certificate: false })); }
  catch { res.status(500).json({ error: 'Could not open this agreement.' }); }
});

module.exports = r;
