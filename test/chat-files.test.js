'use strict';
// Files in "Ask the Founder": members and the founder can attach a PDF, image or spreadsheet.
const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { PDFDocument } = require('pdf-lib');

const DATA = fs.mkdtempSync(path.join(os.tmpdir(), 'vinc-global-chatfiles-'));
process.env.DATA_DIR = DATA;
process.env.MAIL_TRANSPORT = 'json';
process.env.ADMIN_EMAIL = 'founder@example.com';
const app = require('../server/index.js');
const { db } = require('../server/db.js');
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
    if (form) payload = form;
    else if (body !== undefined) { headers['content-type'] = 'application/json'; payload = JSON.stringify(body); }
    const res = await fetch(base + url, { method, headers, body: payload });
    const set = res.headers.get('set-cookie');
    if (set) cookie = set.split(';')[0];
    const type = res.headers.get('content-type') || '';
    return { status: res.status, body: type.includes('json') ? await res.json() : Buffer.from(await res.arrayBuffer()), headers: res.headers };
  };
}
const PDF = Buffer.from('%PDF-1.4\n1 0 obj<</Type/Catalog/Pages 2 0 R>>endobj 2 0 obj<</Type/Pages/Kids[]/Count 0>>endobj\ntrailer<</Root 1 0 R>>\n%%EOF');
const PNG = Buffer.from('89504e470d0a1a0a0000000d49484452000000010000000108060000001f15c4890000000d4944415478da63f8cfc0f01f0005000201a3bd6a5c0000000049454e44ae426082', 'hex');
const newsForm = (fields, file, name, type) => {
  const fd = new FormData();
  for (const [k, v] of Object.entries(fields)) fd.append(k, v);
  if (file) fd.append('file', new Blob([file], { type }), name);
  return fd;
};

async function activeMember(admin, role, name) {
  const gen = await admin('POST', '/api/admin/users', { role, name, email: `${name.replace(/\W/g, '').toLowerCase()}@example.com`, password: 'abc12345', access: 'temporary' });
  assert.equal(gen.status, 200, JSON.stringify(gen.body));
  const m = client();
  assert.equal((await m('POST', '/api/auth/login', { uid: gen.body.uid, password: 'abc12345' })).status, 200);
  return { m, user: gen.body };
}


test('members and the founder can send files in Ask the Founder, seen only by the two of them', async () => {
  const admin = client();
  await admin('POST', '/api/auth/login', { uid: 'admin', password: 'Vinc@2026' });
  const { m, user } = await activeMember(admin, 'advisor', 'Chat Sender');
  const { m: other } = await activeMember(admin, 'investor', 'Other Member');
  mail.sent.length = 0;

  // Member sends a PDF with a question; a file alone (no text) also works
  const q = await m('POST', '/api/chat', undefined, newsForm({ body: 'Is this the right deck?' }, PDF, 'deck.pdf', 'application/pdf'));
  assert.equal(q.status, 200, JSON.stringify(q.body));
  assert.equal(q.body.has_file, 1);
  assert.equal(q.body.file_name, 'deck.pdf');
  assert.equal(q.body.file_stored, undefined, 'stored names are not exposed');
  const img = await m('POST', '/api/chat', undefined, newsForm({ body: '' }, PNG, 'screen.png', 'image/png'));
  assert.equal(img.status, 200);
  assert.equal(img.body.body, '');
  // Nothing at all, a disguised file, or a type not allowed: refused
  assert.equal((await m('POST', '/api/chat', undefined, newsForm({ body: '' }))).status, 400);
  assert.equal((await m('POST', '/api/chat', undefined, newsForm({ body: 'x' }, Buffer.from('not a pdf'), 'x.pdf', 'application/pdf'))).status, 400);
  assert.equal((await m('POST', '/api/chat', undefined, newsForm({ body: 'x' }, Buffer.from('MZ'), 'x.exe', 'application/octet-stream'))).status, 400);
  // Plain text messages still work as JSON
  assert.equal((await m('POST', '/api/chat', { body: 'Text only' })).status, 200);

  // The admin email names the file
  await mail.drain();
  assert.ok(mail.sent.some((e) => /Attached: deck\.pdf/.test(JSON.stringify(e))), 'admin told about the file');

  // Founder sees the files in the thread and the list preview; replies with a spreadsheet
  const thread = await admin('GET', `/api/admin/chats/${user.id}`);
  assert.equal(thread.body.filter((x) => x.has_file).length, 2);
  const list = await admin('GET', '/api/admin/chats');
  const row = list.body.find((c) => c.id === user.id);
  assert.equal(row.last_body, 'Text only');
  const csv = Buffer.from('Quarter,Revenue\nQ1,1200\nQ2,1850\n');
  const reply = await admin('POST', `/api/admin/chats/${user.id}`, undefined, newsForm({ body: 'Here are the numbers.' }, csv, 'numbers.csv', 'text/csv'));
  assert.equal(reply.status, 200, JSON.stringify(reply.body));
  assert.equal(reply.body.sender, 'founder');

  // Opening: the member and the admin can; another member and a logged-out visitor cannot
  const pdf = await m('GET', `/api/files/chat/${q.body.id}/raw`);
  assert.equal(pdf.status, 200);
  assert.equal(pdf.headers.get('content-type'), 'application/pdf');
  assert.equal(pdf.headers.get('cache-control'), 'no-store, private');
  assert.equal((await admin('GET', `/api/files/chat/${img.body.id}/raw`)).headers.get('content-type'), 'image/png');
  assert.equal((await other('GET', `/api/files/chat/${q.body.id}/raw`)).status, 404);
  assert.equal((await client()('GET', `/api/files/chat/${q.body.id}/raw`)).status, 401);
  const sheet = await m('GET', `/api/files/chat/${reply.body.id}/sheet`);
  assert.equal(sheet.status, 200, JSON.stringify(sheet.body));
  assert.equal(sheet.body.sheets[0].rows[1][1].t, '1200');
  assert.equal((await m('GET', `/api/files/chat/${reply.body.id}/raw`)).status, 404, 'spreadsheets are shown as cells, never sent whole');
  assert.equal((await other('GET', `/api/files/chat/${reply.body.id}/sheet`)).status, 404);

  // Downloads are watermarked copies carrying the downloader's ID
  const dl = await m('POST', `/api/files/chat/${q.body.id}/download`, {});
  assert.equal(dl.status, 200);
  assert.match(dl.headers.get('content-disposition'), /^attachment; filename="deck\.pdf"/);
  const { PDFDocument } = require('pdf-lib');
  const stamped = await PDFDocument.load(dl.body);
  assert.match(stamped.getSubject(), new RegExp(`Downloaded from VINC Global by Chat Sender \\(${user.uid}\\)`));
  assert.ok(dl.body.length > PDF.length, 'the watermark is drawn into the file');
  const xl = await m('POST', `/api/files/chat/${reply.body.id}/download`, { tile: 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==' });
  assert.equal(xl.status, 200);
  assert.match(xl.headers.get('content-disposition'), /filename="numbers\.xlsx"/, 'a CSV comes back as a watermarked workbook');
  const ExcelJS = require('exceljs');
  const wb = new ExcelJS.Workbook(); await wb.xlsx.load(xl.body);
  const ws = wb.worksheets[0];
  assert.match(ws.headerFooter.oddHeader, new RegExp(`${user.uid} · CONFIDENTIAL`));
  assert.match(wb.description, /Downloaded from VINC Global/);
  assert.equal(ws.getRow(2).getCell(2).value, 1200, 'the data is intact');
  assert.equal((await m('POST', `/api/files/chat/${img.body.id}/download`, {})).headers.get('content-type'), 'image/png');
  assert.equal((await other('POST', `/api/files/chat/${q.body.id}/download`, {})).status, 404);
  assert.equal((await admin('POST', `/api/files/chat/${q.body.id}/download`, {})).status, 200);
  assert.ok(db.prepare("SELECT 1 FROM access_log WHERE user_id = ? AND action = 'downloaded_chat_file'").get(user.id), 'the download is recorded');

  // Deleting the member removes their chat files from the server
  const stored = db.prepare('SELECT file_stored FROM messages WHERE advisor_id = ? AND file_stored IS NOT NULL').all(user.id).map((r) => path.join(DATA, 'uploads', r.file_stored));
  assert.equal(stored.length, 3);
  assert.ok(stored.every((p) => fs.existsSync(p)));
  assert.equal((await admin('DELETE', `/api/admin/users/${user.id}`)).status, 200);
  await new Promise((r) => setTimeout(r, 50));
  assert.ok(stored.every((p) => !fs.existsSync(p)));
});
