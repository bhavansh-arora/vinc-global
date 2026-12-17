'use strict';
// Advisors' monthly invoices, and observers who see the data room and can upgrade themselves to advisors.
const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const DATA = fs.mkdtempSync(path.join(os.tmpdir(), 'vinc-global-test-'));
process.env.DATA_DIR = DATA;
process.env.MAIL_TRANSPORT = 'json';
process.env.ADMIN_EMAIL = 'founder@example.com';
const app = require('../server/index.js');
const { db } = require('../server/db.js');
const mail = require('../server/mailer.js');

let server, base;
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
    return { status: res.status, body: type.includes('json') ? await res.json() : Buffer.from(await res.arrayBuffer()) };
  };
}
const PDF = Buffer.from('%PDF-1.4\n1 0 obj<</Type/Catalog/Pages 2 0 R>>endobj 2 0 obj<</Type/Pages/Kids[]/Count 0>>endobj\ntrailer<</Root 1 0 R>>\n%%EOF');
const thisMonth = () => new Date(Date.now() + 5.5 * 3600e3).toISOString().slice(0, 7);
const invoiceForm = (fields) => { const fd = new FormData(); for (const [k, v] of Object.entries(fields)) fd.append(k, v); fd.append('file', new Blob([PDF], { type: 'application/pdf' }), 'invoice.pdf'); return fd; };

let admin;
before(async () => {
  server = app.listen(0); await new Promise((r) => server.once('listening', r)); base = `http://127.0.0.1:${server.address().port}`;
  admin = client();
  await admin('POST', '/api/auth/login', { uid: 'admin', password: 'Vinc@2026' });
});
after(() => { server.close(); fs.rmSync(DATA, { recursive: true, force: true }); });

async function member(role, name) {
  const g = await admin('POST', '/api/admin/users', { role, name, email: `${name.split(' ')[0].toLowerCase()}@example.com`, password: 'abc12345', access: 'temporary' });
  const c = client();
  await c('POST', '/api/auth/login', { uid: g.body.uid, password: 'abc12345' });
  return { c, user: g.body };
}

test('advisors upload one invoice a month; the admin approves, pays or returns it', async () => {
  const { c: adv, user } = await member('advisor', 'Asha Rao');
  const { c: inv } = await member('investor', 'Kiran Shah');
  const month = thisMonth();

  // Investors have no invoices page
  assert.equal((await inv('GET', '/api/member/invoices')).status, 403);
  assert.equal((await inv('POST', '/api/member/invoices', undefined, invoiceForm({ month }))).status, 403);

  // Bad input is refused
  assert.equal((await adv('POST', '/api/member/invoices', undefined, invoiceForm({ month: '2099-01' }))).status, 400, 'future month');
  assert.equal((await adv('POST', '/api/member/invoices', undefined, invoiceForm({ month: 'soon' }))).status, 400);
  assert.equal((await adv('POST', '/api/member/invoices', undefined, invoiceForm({ month, amount: '-5' }))).status, 400);

  // A good one; a second for the same month is refused
  mail.sent.length = 0;
  const up = await adv('POST', '/api/member/invoices', undefined, invoiceForm({ month, invoice_no: 'INV-11', amount: '25,000', note: 'November work' }));
  assert.equal(up.status, 200, JSON.stringify(up.body));
  assert.equal(up.body.amount, 25000);
  assert.equal(up.body.status, 'submitted');
  assert.equal((await adv('POST', '/api/member/invoices', undefined, invoiceForm({ month }))).status, 409);
  await mail.drain();
  assert.ok(mail.sent.some((m) => m.to === 'founder@example.com' && /Advisory invoice/.test(m.subject)));

  // The advisor sees and opens it; another member cannot
  const mine = (await adv('GET', '/api/member/invoices')).body.invoices;
  assert.equal(mine.length, 1);
  assert.equal((await adv('GET', `/api/files/invoice/${up.body.id}/raw`)).status, 200);
  assert.equal((await inv('GET', `/api/files/invoice/${up.body.id}/raw`)).status, 404);

  // The admin sees it waiting, with the badge count
  assert.equal((await admin('GET', '/api/admin/stats')).body.invoices_pending, 1);
  const all = (await admin('GET', '/api/admin/invoices')).body;
  assert.equal(all[0].name, 'Asha Rao');
  assert.equal((await admin('GET', `/api/files/invoice/${up.body.id}/raw`)).status, 200);

  // Return it with a note: the advisor can upload a corrected one for the same month
  assert.equal((await admin('POST', `/api/admin/invoices/${up.body.id}/review`, { status: 'rejected' })).status, 400, 'a note is needed');
  mail.sent.length = 0;
  assert.equal((await admin('POST', `/api/admin/invoices/${up.body.id}/review`, { status: 'rejected', note: 'Add your PAN' })).status, 200);
  await mail.drain();
  assert.ok(mail.sent.some((m) => m.to === 'asha@example.com' && /upload it again/.test(m.subject)));
  const again = await adv('POST', '/api/member/invoices', undefined, invoiceForm({ month, amount: '25000' }));
  assert.equal(again.status, 200, JSON.stringify(again.body));

  // Approve, then mark paid with the date and reference
  assert.equal((await admin('POST', `/api/admin/invoices/${again.body.id}/review`, { status: 'approved' })).body.status, 'approved');
  assert.equal((await adv('DELETE', `/api/member/invoices/${again.body.id}`)).status, 400, 'processed invoices stay');
  assert.equal((await admin('POST', `/api/admin/invoices/${again.body.id}/review`, { status: 'paid' })).status, 400, 'a payment date is needed');
  mail.sent.length = 0;
  const paid = await admin('POST', `/api/admin/invoices/${again.body.id}/review`, { status: 'paid', paid_on: '2026-12-05', payment_ref: 'UTR 123' });
  assert.equal(paid.body.status, 'paid');
  await mail.drain();
  assert.ok(mail.sent.some((m) => m.to === 'asha@example.com' && /Invoice paid/.test(m.subject)));
  const final = (await adv('GET', '/api/member/invoices')).body.invoices.find((i) => i.id === again.body.id);
  assert.equal(final.paid_on, '2026-12-05');
  assert.equal(final.payment_ref, 'UTR 123');

  // A submitted invoice can be removed by the advisor (and its file goes); deleting the advisor removes the rest
  const prev = (() => { const [y, m] = month.split('-').map(Number); return m === 1 ? `${y - 1}-12` : `${y}-${String(m - 1).padStart(2, '0')}`; })();
  const third = await adv('POST', '/api/member/invoices', undefined, invoiceForm({ month: prev }));
  assert.equal((await adv('DELETE', `/api/member/invoices/${third.body.id}`)).status, 200);
  assert.equal((await admin('DELETE', `/api/admin/users/${user.id}`)).status, 200);
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM advisor_invoices').get().n, 0);
});

test('observers see shared documents only, and can upgrade themselves to advisors', async () => {
  // Documents: one for everyone, one for a single member
  const { user: someone } = await member('advisor', 'Meera Iyer');
  const up = (title, audience) => { const fd = new FormData(); fd.append('kind', 'pdf'); fd.append('title', title); fd.append('category', 'reports'); if (audience) fd.append('audience_user_id', String(audience)); fd.append('file', new Blob([PDF], { type: 'application/pdf' }), 'x.pdf'); return admin('POST', '/api/admin/documents', undefined, fd); };
  const shared = await up('Pitch deck', null);
  const personal = await up('Meera side letter', someone.id);

  // The admin creates an observer; the password is shown once
  const o = await admin('POST', '/api/admin/observers', { name: 'Ravi Observer', email: 'ravi@example.com', send_invite: false });
  assert.equal(o.status, 200, JSON.stringify(o.body));
  assert.equal(o.body.uid, 'VG-OBS-01');
  assert.match(o.body.password, /^[A-Za-z0-9]{14}$/);
  const obs = client();
  const login = await obs('POST', '/api/auth/login', { uid: 'VG-OBS-01', password: o.body.password });
  assert.equal(login.body.user.role, 'observer');

  // Shared documents only, and they open
  const docs = (await obs('GET', '/api/cs/documents')).body;
  assert.deepEqual(docs.map((d) => d.title), ['Pitch deck']);
  assert.equal((await obs('GET', `/api/files/doc/${shared.body.id}/raw`)).status, 200);
  assert.equal((await obs('GET', `/api/files/doc/${personal.body.id}/raw`)).status, 404);
  // Nothing else
  for (const url of ['/api/cs/agreements', '/api/cs/kyc', '/api/member/overview', '/api/member/agreements', '/api/admin/users', '/api/chat']) {
    assert.ok([401, 403].includes((await obs('GET', url)).status), url);
  }
  // Not a member anywhere
  assert.ok(!(await admin('GET', '/api/admin/users')).body.some((u) => u.uid === 'VG-OBS-01'));
  assert.ok(!(await admin('GET', '/api/admin/agreements')).body.members.some((u) => u.uid === 'VG-OBS-01'));
  assert.equal((await admin('GET', '/api/admin/stats')).body.observers, 1);

  // Upgrade: confirmation needed; then they are an advisor with a temporary window, and the admin is told
  assert.equal((await obs('POST', '/api/cs/upgrade', {})).status, 400);
  mail.sent.length = 0;
  const upg = await obs('POST', '/api/cs/upgrade', { confirm: true });
  assert.equal(upg.status, 200, JSON.stringify(upg.body));
  assert.equal(upg.body.user.role, 'advisor');
  assert.equal(upg.body.user.access_type, 'temporary');
  assert.equal(upg.body.user.uid, 'VG-OBS-01', 'same login');
  await mail.drain();
  assert.ok(mail.sent.some((m) => m.to === 'founder@example.com' && /upgraded to advisor/.test(m.subject)));
  // The same session now opens the advisor portal, including invoices; the observer page is closed to them
  assert.equal((await obs('GET', '/api/member/overview')).status, 200);
  assert.equal((await obs('GET', '/api/member/invoices')).status, 200);
  assert.equal((await obs('GET', '/api/cs/documents')).status, 403);
  assert.equal((await obs('POST', '/api/cs/upgrade', { confirm: true })).status, 403);
  // The admin sees them among members, and in the observers card's "upgraded" list
  assert.ok((await admin('GET', '/api/admin/users')).body.some((u) => u.uid === 'VG-OBS-01' && u.role === 'advisor'));
  const card = (await admin('GET', '/api/admin/observers')).body;
  assert.equal(card.observers.length, 0);
  assert.equal(card.upgraded[0].uid, 'VG-OBS-01');

  // Revoking an observer stops access; a new password logs them out
  const o2 = await admin('POST', '/api/admin/observers', { name: 'Second Observer' });
  const c2 = client();
  await c2('POST', '/api/auth/login', { uid: o2.body.uid, password: o2.body.password });
  const np = await admin('POST', `/api/admin/observers/${o2.body.id}/password`);
  assert.equal(np.status, 200);
  assert.equal((await c2('GET', '/api/cs/documents')).status, 401);
  await admin('POST', `/api/admin/observers/${o2.body.id}/revoke`);
  assert.equal((await c2('POST', '/api/auth/login', { uid: o2.body.uid, password: np.body.password })).status, 403);
});

test('observers get the onboarding email and activate their own VINC ID', async () => {
  // With an email: invited, emailed their VINC ID and an activation link
  mail.sent.length = 0;
  const o = await admin('POST', '/api/admin/observers', { name: 'Neha Observer', email: 'neha.obs@example.com' });
  assert.equal(o.status, 200, JSON.stringify(o.body));
  assert.equal(o.body.invited, true);
  assert.equal(o.body.password, undefined, 'no password is shown when the observer chooses their own');
  assert.equal(o.body.state, 'invited');
  await mail.drain();
  const email = mail.sent.find((m) => m.to === 'neha.obs@example.com');
  assert.ok(email, 'onboarding email sent');
  assert.match(email.subject, new RegExp(o.body.uid));
  assert.match(JSON.stringify(email), new RegExp(`/signup\\?uid=${o.body.uid}&as=observer`));
  assert.match(JSON.stringify(email), /as an observer/);

  // They cannot log in before activating; activating opens their page straight away (no approval step)
  const c = client();
  assert.equal((await c('POST', '/api/auth/login', { uid: o.body.uid, password: 'whatever1' })).status, 400);
  const s = await c('POST', '/api/auth/signup', { uid: o.body.uid, name: 'Neha Observer', email: 'neha.obs@example.com', password: 'Observer123' });
  assert.equal(s.status, 200, JSON.stringify(s.body));
  assert.equal(s.body.user.role, 'observer');
  assert.equal(s.body.user.state, 'active');
  assert.equal((await c('GET', '/api/cs/documents')).status, 200);
  // Approved automatically: nothing waits in the admin's approvals, and the admin only gets an FYI
  assert.equal((await admin('GET', '/api/admin/stats')).body.pending, 0);
  await mail.drain();
  const fyi = mail.sent.find((m) => m.to === process.env.ADMIN_EMAIL && /activated their observer ID/.test(m.subject));
  assert.ok(fyi, 'admin told the observer is in');
  assert.ok(!mail.sent.some((m) => /waiting for approval/.test(m.subject)), 'no approval request for observers');
  // Logging out and back in with their own password works
  assert.equal((await client()('POST', '/api/auth/login', { uid: o.body.uid, password: 'Observer123' })).status, 200);
  // Observers read the news, members-only posts included
  mail.sent.length = 0;
  await admin('POST', '/api/admin/news', { title: 'Observer-visible update', body: 'Members news.', visibility: 'members' });
  await mail.drain();
  const newsMail = mail.sent.find((m) => m.to === 'neha.obs@example.com' && /Observer-visible update/.test(m.subject));
  assert.ok(newsMail, 'observers get the news by email');
  assert.match(JSON.stringify(newsMail), /\/cs#news/);
  // ...and can turn it off
  assert.equal((await c('PATCH', '/api/cs/prefs', { email_updates: false })).body.email_updates, false);
  mail.sent.length = 0;
  await admin('POST', '/api/admin/news', { title: 'Quiet update', body: 'No email.', visibility: 'members' });
  await mail.drain();
  assert.ok(!mail.sent.some((m) => m.to === 'neha.obs@example.com'), 'no news email once turned off');
  const news = await c('GET', '/api/cs/news');
  assert.equal(news.status, 200);
  assert.ok(news.body.some((n) => n.title === 'Observer-visible update'));
  assert.equal((await c('POST', '/api/auth/signup', { uid: o.body.uid, name: 'X', email: 'x@example.com', password: 'Observer123' })).status, 409);

  // Without an email: a generated password as before
  const p = await admin('POST', '/api/admin/observers', { name: 'No Email' });
  assert.match(p.body.password, /^[A-Za-z0-9]{14}$/);
  assert.equal(p.body.state, 'active');

  // An observer added earlier without an email: add one and send the onboarding email
  assert.equal((await admin('POST', `/api/admin/observers/${p.body.id}/invite`, {})).status, 400, 'needs an email');
  mail.sent.length = 0;
  const inv = await admin('POST', `/api/admin/observers/${p.body.id}/invite`, { email: 'late@example.com' });
  assert.equal(inv.status, 200, JSON.stringify(inv.body));
  assert.equal(inv.body.state, 'invited');
  await mail.drain();
  assert.ok(mail.sent.some((m) => m.to === 'late@example.com'));
  assert.equal((await client()('POST', '/api/auth/login', { uid: p.body.uid, password: p.body.password })).status, 400, 'the old password no longer works');
  // Restoring a revoked observer who never activated puts them back to invited
  await admin('POST', `/api/admin/observers/${p.body.id}/revoke`);
  assert.equal((await admin('POST', `/api/admin/observers/${p.body.id}/restore`)).body.state, 'invited');
});
