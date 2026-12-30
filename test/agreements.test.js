'use strict';
// Onboarding agreements: upload, sign, countersign (by hand and automatically), permanent upgrade, void.
const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const zlib = require('node:zlib');
const { PDFDocument } = require('pdf-lib');

const DATA = fs.mkdtempSync(path.join(os.tmpdir(), 'vinc-global-agr-'));
process.env.DATA_DIR = DATA;
process.env.MAIL_TRANSPORT = 'json';
process.env.ADMIN_EMAIL = 'founder@example.com';
const app = require('../server/index.js');
const AGM = require('../server/agreements.js');
// The real agreements are not in this public repository. Generated stand-ins are registered as the files the
// positions were measured on, so the measured path is what these tests exercise.
const asMeasured = (kind, buf) => { AGM.KINDS[kind].layouts[require('node:crypto').createHash('sha256').update(buf).digest('hex')] = { fields: AGM.KINDS[kind].fields }; return buf; };
const mail = require('../server/mailer.js');

let server, base;
before(async () => { server = app.listen(0); await new Promise((r) => server.once('listening', r)); base = `http://127.0.0.1:${server.address().port}`; });
after(() => { server.close(); fs.rmSync(DATA, { recursive: true, force: true }); });

function client() {
  let cookie = '';
  return async (method, url, body, form) => {
    const headers = {};
    if (cookie) headers.cookie = cookie;
    let payload;
    if (form) payload = form; else if (body !== undefined) { headers['content-type'] = 'application/json'; payload = JSON.stringify(body); }
    const res = await fetch(base + url, { method, headers, body: payload });
    const set = res.headers.get('set-cookie');
    if (set) cookie = set.split(';')[0];
    const type = res.headers.get('content-type') || '';
    return { status: res.status, type, body: type.includes('json') ? await res.json() : Buffer.from(await res.arrayBuffer()) };
  };
}
const settle = async () => { await new Promise((r) => setTimeout(r, 40)); await mail.drain(); };
const mails = () => mail.sent.splice(0);

async function pdfWithPages(n) {
  const doc = await PDFDocument.create();
  for (let i = 0; i < n; i++) doc.addPage([595.2, 841.92]);
  return Buffer.from(await doc.save());
}
function pngDataUrl() {
  const crc = (buf) => { let c, t = []; for (let n = 0; n < 256; n++) { c = n; for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1; t[n] = c >>> 0; } let x = 0xffffffff; for (const b of buf) x = t[(x ^ b) & 0xff] ^ (x >>> 8); return (x ^ 0xffffffff) >>> 0; };
  const chunk = (type, data) => { const len = Buffer.alloc(4); len.writeUInt32BE(data.length); const td = Buffer.concat([Buffer.from(type), data]); const c = Buffer.alloc(4); c.writeUInt32BE(crc(td)); return Buffer.concat([len, td, c]); };
  const w = 60, h = 20, raw = Buffer.alloc((w * 4 + 1) * h);
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) { const o = y * (w * 4 + 1) + 1 + x * 4; if (Math.abs(y - 10 - Math.round(6 * Math.sin(x / 5))) < 2) { raw[o] = 16; raw[o + 1] = 34; raw[o + 2] = 92; raw[o + 3] = 255; } }
  const ihdr = Buffer.alloc(13); ihdr.writeUInt32BE(w, 0); ihdr.writeUInt32BE(h, 4); ihdr[8] = 8; ihdr[9] = 6;
  const png = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), chunk('IHDR', ihdr), chunk('IDAT', zlib.deflateSync(raw)), chunk('IEND', Buffer.alloc(0))]);
  return 'data:image/png;base64,' + png.toString('base64');
}
const upload = (c, kind, buf) => { const fd = new FormData(); fd.append('file', new Blob([buf], { type: 'application/pdf' }), `${kind}.pdf`); return c('POST', `/api/admin/agreements/templates/${kind}`, undefined, fd); };
const FIELDS = { name: 'Asha Rao', relation_type: 'W/o', relation_name: 'Vikram Rao', address1: '42, 3rd Cross, Indiranagar', address2: 'Bengaluru 560038', pan: 'BQRPR5678L', email: 'asha@example.com', phone: '+91 99000 54321' };

test('advisor signs, admin countersigns, advisor becomes permanent', async () => {
  const admin = client(), adv = client(), other = client();
  await admin('POST', '/api/auth/login', { uid: 'admin', password: 'Vinc@2026' });

  // A file that is not the measured one is accepted, but waits for its blanks to be set up
  const otherFile = await upload(admin, 'advisory', await pdfWithPages(3));
  assert.equal(otherFile.status, 200);
  assert.equal(otherFile.body.needs_setup, true);
  assert.equal(otherFile.body.ready, false);
  const tpl = await upload(admin, 'advisory', asMeasured('advisory', await pdfWithPages(6)));
  assert.equal(tpl.body.needs_setup, false);
  assert.equal(tpl.status, 200);
  assert.equal(tpl.body.layout, 'measured');

  // A temporary advisor sees their agreement ready to sign
  const gen = await admin('POST', '/api/admin/users', { role: 'advisor', name: 'Asha Rao', email: 'asha@example.com', password: 'Secret123', access: 'temporary' });
  await adv('POST', '/api/auth/login', { uid: gen.body.uid, password: 'Secret123' });
  const list = await adv('GET', '/api/member/agreements');
  assert.equal(list.body.agreements.length, 1);
  const ag = list.body.agreements[0];
  assert.equal(ag.kind, 'advisory');
  assert.equal(ag.status, 'pending');
  const detail = await adv('GET', `/api/member/agreements/${ag.id}`);
  assert.ok(detail.body.spec.fields.some((f) => f.key === 'pan'));
  assert.equal((await adv('GET', `/api/member/agreements/${ag.id}/document`)).type, 'application/pdf');

  // Someone else cannot see it
  const g2 = await admin('POST', '/api/admin/users', { role: 'advisor', name: 'Other', password: 'Secret123', access: 'temporary' });
  await other('POST', '/api/auth/login', { uid: g2.body.uid, password: 'Secret123' });
  assert.equal((await other('GET', `/api/member/agreements/${ag.id}`)).status, 404);
  mails();

  // Bad PAN, no consent, no signature are refused
  assert.match((await adv('POST', `/api/member/agreements/${ag.id}/sign`, { fields: { ...FIELDS, pan: 'XYZ' }, place: 'Bengaluru', consent: true, signature: pngDataUrl() })).body.error, /PAN/);
  assert.equal((await adv('POST', `/api/member/agreements/${ag.id}/sign`, { fields: FIELDS, place: 'Bengaluru', consent: false, signature: pngDataUrl() })).status, 400);
  assert.equal((await adv('POST', `/api/member/agreements/${ag.id}/sign`, { fields: FIELDS, place: 'Bengaluru', consent: true })).status, 400);

  // Sign
  const signed = await adv('POST', `/api/member/agreements/${ag.id}/sign`, { fields: FIELDS, place: 'Bengaluru, Karnataka', consent: true, signature: pngDataUrl(), geo: { lat: 12.97, lon: 77.59, acc: 30 } });
  assert.equal(signed.status, 200);
  assert.equal(signed.body.executed, false);
  assert.equal(signed.body.user.access_type, 'temporary');
  assert.equal((await adv('POST', `/api/member/agreements/${ag.id}/sign`, { fields: FIELDS, place: 'X', consent: true, signature: pngDataUrl() })).status, 409);
  await settle();
  assert.ok(mails().some((m) => m.to === 'founder@example.com' && /signed the Advisory Agreement/.test(m.subject)));
  assert.equal((await admin('GET', '/api/admin/stats')).body.agreements_to_sign, 1);

  // Admin sees the details captured, previews, then countersigns
  const ad = await admin('GET', `/api/admin/agreements/${ag.id}`);
  assert.equal(ad.body.agreement.member_place, 'Bengaluru, Karnataka');
  assert.equal(ad.body.agreement.member_geo.lat, 12.97);
  assert.ok(ad.body.agreement.member_ip);
  assert.equal((await admin('GET', `/api/admin/agreements/${ag.id}/pdf`)).type, 'application/pdf');
  const cs = await admin('POST', `/api/admin/agreements/${ag.id}/countersign`, { place: 'Bengaluru', signature: pngDataUrl(), save_signature: true });
  assert.equal(cs.status, 200);
  assert.equal(cs.body.agreement.status, 'executed');
  assert.equal(cs.body.upgraded, true);
  assert.equal(cs.body.user.access_type, 'permanent');
  await settle();
  const m = mails();
  const exec = m.filter((x) => /Executed|Signed: your/.test(x.subject));
  assert.equal(exec.length, 2, 'member and admin both get the executed copy');
  assert.ok(exec.every((x) => x.attachments.length === 1 && x.attachments[0].endsWith('.pdf')));
  assert.ok(m.some((x) => x.kind === 'approved' && /permanent/.test(x.subject)));

  // The executed PDF has the certificate page and can be downloaded by the member
  const pdf = await adv('GET', `/api/member/agreements/${ag.id}/document?download=1`);
  assert.equal(pdf.type, 'application/pdf');
  assert.equal((await PDFDocument.load(pdf.body)).getPageCount(), 7);

  // Voiding asks for a fresh signature
  await admin('POST', `/api/admin/agreements/${ag.id}/void`, { reason: 'PAN was mistyped' });
  const again = await adv('GET', '/api/member/agreements');
  assert.equal(again.body.agreements.length, 1);
  assert.equal(again.body.agreements[0].status, 'pending');
  assert.equal(again.body.agreements[0].last_void_reason, 'PAN was mistyped');
});

test('with automatic countersigning, an investor is permanent as soon as they sign', async () => {
  const admin = client(), inv = client();
  await admin('POST', '/api/auth/login', { uid: 'admin', password: 'Vinc@2026' });
  await upload(admin, 'term_sheet', asMeasured('term_sheet', await pdfWithPages(9)));
  const auto = await admin('PUT', '/api/admin/agreements/company', { auto: true, place: 'Bengaluru' });
  assert.equal(auto.body.auto, true);
  const gen = await admin('POST', '/api/admin/users', { role: 'investor', name: 'Neha Gupta', email: 'neha@example.com', password: 'Secret123', access: 'temporary' });
  await inv('POST', '/api/auth/login', { uid: gen.body.uid, password: 'Secret123' });
  const [ag] = (await inv('GET', '/api/member/agreements')).body.agreements;
  assert.equal(ag.kind, 'term_sheet');
  const noTicket = await inv('POST', `/api/member/agreements/${ag.id}/sign`, { fields: { ...FIELDS, name: 'Neha Gupta', residence: 'resident' }, place: 'Mumbai', consent: true, signature: pngDataUrl() });
  assert.match(noTicket.body.error, /ticket/);
  const res = await inv('POST', `/api/member/agreements/${ag.id}/sign`, { fields: { ...FIELDS, name: 'Neha Gupta', residence: 'resident', ticket: '2' }, place: 'Mumbai', consent: true, signature: pngDataUrl() });
  assert.equal(res.body.executed, true);
  assert.equal(res.body.upgraded, true);
  assert.equal(res.body.user.access_type, 'permanent');
  assert.equal(res.body.all_executed, true);
  const pdf = await inv('GET', `/api/member/agreements/${ag.id}/document`);
  assert.equal((await PDFDocument.load(pdf.body)).getPageCount(), 10);
});

test('an advisor must sign both the Advisory Agreement and the Term Sheet to become permanent', async () => {
  const admin = client(), adv = client();
  await admin('POST', '/api/auth/login', { uid: 'admin', password: 'Vinc@2026' });     // both documents uploaded, auto countersign on
  const gen = await admin('POST', '/api/admin/users', { role: 'advisor', name: 'Two Docs', email: 'two@example.com', password: 'Secret123', access: 'temporary' });
  await adv('POST', '/api/auth/login', { uid: gen.body.uid, password: 'Secret123' });
  const list = (await adv('GET', '/api/member/agreements')).body.agreements;
  assert.deepEqual(list.map((a) => a.kind).sort(), ['advisory', 'term_sheet']);
  const sign = (a, extra = {}) => adv('POST', `/api/member/agreements/${a.id}/sign`, { fields: { ...FIELDS, name: 'Two Docs', ...extra }, place: 'Pune', consent: true, signature: pngDataUrl() });
  const first = await sign(list.find((a) => a.kind === 'advisory'));
  assert.equal(first.body.executed, true);
  assert.equal(first.body.upgraded, false, 'still needs the term sheet');
  assert.equal(first.body.user.access_type, 'temporary');
  const second = await sign(list.find((a) => a.kind === 'term_sheet'), { residence: 'resident', ticket: '1' });
  assert.equal(second.body.upgraded, true);
  assert.equal(second.body.user.access_type, 'permanent');
});

test('admin uploads any agreement, its blanks are found, and it is sent to a group', async () => {
  const admin = client(), inv = client();
  await admin('POST', '/api/auth/login', { uid: 'admin', password: 'Vinc@2026' });
  // A one-page NDA with two underscore blanks
  const doc = await PDFDocument.create();
  const page = doc.addPage([595.2, 841.92]);
  const { StandardFonts } = require('pdf-lib');
  const font = await doc.embedFont(StandardFonts.Helvetica);
  page.drawText('NON-DISCLOSURE AGREEMENT', { x: 72, y: 760, size: 16, font });
  page.drawText('Name of the recipient: ______________________', { x: 72, y: 700, size: 11, font });
  page.drawText('Signature: ______________________', { x: 72, y: 640, size: 11, font });
  const fd = new FormData();
  fd.append('title', 'Non-Disclosure Agreement');
  fd.append('file', new Blob([Buffer.from(await doc.save())], { type: 'application/pdf' }), 'nda.pdf');
  const up = await admin('POST', '/api/admin/agreements/custom', undefined, fd);
  assert.equal(up.status, 200);
  assert.equal(up.body.blanks_list.length, 2);
  assert.equal(up.body.blanks_list[0].mode, 'member');
  assert.match(up.body.blanks_list[0].hint, /Name of the recipient/);
  assert.equal(up.body.blanks_list[1].mode, 'skip', 'signature lines are not guessed');

  // Admin decides what each blank is for
  const cfg = await admin('PUT', `/api/admin/agreements/custom/${up.body.id}`, { blanks: [{ id: 1, mode: 'member', label: 'Full name' }, { id: 2, mode: 'member_signature', label: 'Signature' }] });
  assert.equal(cfg.body.used_blanks, 2);
  assert.equal((await admin('PUT', `/api/admin/agreements/custom/${up.body.id}`, { blanks: [{ id: 2, mode: 'company', value: '' }] })).status, 400);

  // Send it to every investor
  const sent = await admin('POST', '/api/admin/agreements/send', { template_id: up.body.id, audience: 'investors' });
  assert.equal(sent.body.sent, 1);
  assert.equal((await admin('POST', '/api/admin/agreements/send', { template_id: up.body.id, audience: 'investors' })).body.reminded, 1);

  // The investor (already permanent) sees and signs it; everything the admin sends is required
  await inv('POST', '/api/auth/login', { uid: (await admin('GET', '/api/admin/users')).body.find((u) => u.name === 'Neha Gupta').uid, password: 'Secret123' });
  const nda = (await inv('GET', '/api/member/agreements')).body.agreements.find((a) => a.kind === 'custom');
  assert.equal(nda.title, 'Non-Disclosure Agreement');
  assert.equal(nda.mandatory, true);
  const detail = await inv('GET', `/api/member/agreements/${nda.id}`);
  assert.equal(detail.body.spec.custom, true);
  assert.deepEqual(detail.body.spec.fields.map((f) => f.key), ['b1', 'sig2']);
  assert.equal((await inv('POST', `/api/member/agreements/${nda.id}/sign`, { fields: {}, place: 'Mumbai', consent: true, signature: pngDataUrl() })).status, 400);
  const signed = await inv('POST', `/api/member/agreements/${nda.id}/sign`, { fields: { b1: 'Neha Gupta' }, place: 'Mumbai', consent: true, signature: pngDataUrl() });
  assert.equal(signed.body.executed, true);
  assert.equal(signed.body.user.access_type, 'permanent');
  const pdf = await inv('GET', `/api/member/agreements/${nda.id}/document`);
  assert.equal((await PDFDocument.load(pdf.body)).getPageCount(), 3, 'document + signature page + certificate');

  // Withdrawing it voids copies nobody has signed yet
  const listed = (await admin('GET', '/api/admin/agreements')).body.custom;
  assert.equal(listed.find((c) => c.id === up.body.id).executed, 1);
  assert.equal((await admin('DELETE', `/api/admin/agreements/custom/${up.body.id}`)).body.ok, true);
});

test('blank suggestions: the date, a two-column signature block and later notice forms', () => {
  const b = (id, page, x, line, hint) => ({ id, page, x, w: 215, line, hint });
  const s = AGM.suggestBlanks([
    { id: 1, page: 1, x: 97, w: 31, line: 219, hint: 'this' }, { id: 2, page: 1, x: 174, w: 110, line: 219, hint: 'day of' }, { id: 3, page: 1, x: 307, w: 23, line: 219, hint: ', 20' },
    b(4, 1, 303, 333, 'Name:'),
    b(5, 12, 304, 193, 'Signature:'), b(6, 12, 77, 214, 'Signature:'), b(7, 12, 304, 230, 'Name:'),
    b(8, 12, 304, 267, 'Date:'), b(9, 12, 77, 290, 'Date:'), b(10, 12, 304, 304, 'Place:'), b(11, 12, 77, 327, 'Place:'),
    b(12, 14, 82, 200, 'I,'), b(13, 14, 107, 219, 'dated'), b(14, 14, 70, 485, ''),
  ]);
  const mode = Object.fromEntries(s.map((x) => [x.id, x.mode]));
  assert.deepEqual([mode[1], mode[2], mode[3]], ['date', 'date', 'date'], 'the year goes with the day and month');
  assert.equal(mode[4], 'member');
  assert.deepEqual([mode[5], mode[6], mode[7], mode[8], mode[9], mode[10], mode[11]],
    ['member_signature', 'company_signature', 'member_name', 'member_date', 'company_date', 'member_place', 'company_place']);
  assert.deepEqual([mode[12], mode[13], mode[14]], ['skip', 'skip', 'skip'], 'a notice form after the signing page is left blank');
  // A single "Signature:" (no company column) is not guessed
  assert.equal(AGM.suggestBlanks([b(1, 3, 77, 300, 'Signature:')])[0].mode, 'skip');
});
