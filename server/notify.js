'use strict';
// Every email the portal sends, in one place.
// Account emails (VINC ID, approval, KYC, investments, certificates) always go out.
// Update emails (news, documents, share price, founder replies) respect the member's "email me about updates" setting.
const { db, getSettings } = require('./db');
const mail = require('./mailer');

const first = (u) => ((u && u.name) || '').trim().split(/\s+/)[0] || 'there';
const fmtDate = (t) => new Date(t).toLocaleString('en-IN', { day: 'numeric', month: 'short', year: 'numeric', hour: 'numeric', minute: '2-digit', timeZone: 'Asia/Kolkata' }) + ' IST';
const money = (n) => { const c = getSettings().currency || '₹'; return c + Number(n).toLocaleString(c === '₹' ? 'en-IN' : 'en-US', { maximumFractionDigits: 2 }); };
const founder = () => { const n = getSettings().founder_name; return n && n !== 'the Founder' ? n : 'the founder'; };
const company = () => getSettings().company_name || 'VINC';

// Members whose access is live right now and who want update emails.
function activeRecipients(onlyUserId) {
  const rows = db.prepare(`SELECT * FROM users WHERE role IN ('advisor','investor') AND status = 'active' AND email IS NOT NULL AND email != ''
                           AND email_updates = 1 AND (access_type = 'permanent' OR access_expires_at > ?)`).all(Date.now());
  return onlyUserId ? rows.filter((u) => u.id === onlyUserId) : rows;
}
// Observers with live access who want update emails. They get the news (and nothing that is members-only).
const observerRecipients = () => db.prepare(`SELECT * FROM users WHERE role = 'observer' AND status = 'active' AND email IS NOT NULL AND email != ''
                                             AND email_updates = 1`).all();
const toAdmin = (msg) => mail.ADMIN_EMAIL && mail.send({ to: mail.ADMIN_EMAIL, ...msg, footer: 'Admin notification from VINC Global.' });

// ---------------------------------------------------------------- account emails
function invitation(u) {
  return mail.send({
    to: u.email, kind: 'invite', subject: `Your VINC ID: ${u.uid}`,
    title: 'Welcome to VINC Global',
    greeting: `Hello ${first(u)},`,
    lines: u.role === 'observer' ? [
      `You have been invited to VINC Global, the private portal of ${company()}, as an observer. You can read the documents the VINC team shares, and become a VINC advisor from the portal whenever you are ready.`,
      'Use your VINC ID below to choose a password. Your access opens as soon as you do.'] : [u.investor_type === 'steam_ie'
        ? `You have been invited to VINC Global as a STEAM-IE shareholder joining ${company()} through the share swap. This is the private portal for the people who back ${company()}.`
        : `You have been invited to VINC Global, the private portal for the ${u.role === 'investor' ? 'investors' : 'advisors'} who back ${company()}.`,
      'Use your VINC ID below to sign up and choose a password. The team will then open the doors for you.'],
    facts: [['Your VINC ID', u.uid], ['Role', require('./auth').memberLabel(u)]],
    button: { text: 'Activate my VINC ID', path: `/signup?uid=${encodeURIComponent(u.uid)}${u.role === 'observer' ? '&as=observer' : ''}` },
  });
}

function loginReady(u) {
  return mail.send({
    to: u.email, kind: 'invite', subject: `Your VINC Global login: ${u.uid}`,
    title: 'Your VINC Global login is ready',
    greeting: `Hello ${first(u)},`,
    lines: ['The VINC team has set up your account. Log in with the VINC ID below and the password the team shared with you separately, then change it under Account.'],
    facts: [['Your VINC ID', u.uid]],
    button: { text: 'Log in', path: '/login' },
  });
}

function approved(u) {
  const temp = u.access_type === 'temporary';
  const hours = temp ? Math.round((u.access_expires_at - u.approved_at) / 3600000) : null;
  return mail.send({
    to: u.email, kind: 'approved', subject: temp ? `You're in: ${hours}-hour access to VINC Global` : "You're in: permanent access to VINC Global",
    title: temp ? 'Your preview window is open' : 'Welcome to the VINC circle',
    greeting: `Hello ${first(u)},`,
    lines: temp
      ? [`The VINC team has approved a ${hours}-hour preview for you. Look around the data room, follow your investment and ask the founder anything.`,
        'When the window closes you can ask for access again from the portal.']
      : ['The VINC team has given you permanent access to VINC Global. The data room, your investment and a direct line to the founder are all waiting for you.'],
    facts: temp ? [['Access until', fmtDate(u.access_expires_at)], ['VINC ID', u.uid]] : [['Access', 'Permanent'], ['VINC ID', u.uid]],
    button: { text: 'Log in to VINC Global', path: '/login' },
  });
}

function kycReviewed(u, k) {
  const ok = k.status === 'verified';
  return mail.send({
    to: u.email, kind: 'kyc', subject: ok ? `KYC verified: ${k.doc_type}` : `KYC: please upload a new ${k.doc_type}`,
    title: ok ? 'Document verified' : 'We need a new copy',
    greeting: `Hello ${first(u)},`,
    lines: [ok ? `Your ${k.doc_type} has been verified. Thank you.` : `We could not verify your ${k.doc_type}. Please upload a new copy from the KYC page.`],
    quote: !ok && k.remark ? k.remark : null,
    button: { text: 'Open KYC documents', path: '/advisor#kyc' },
  });
}

function investmentRecorded(u, inv) {
  return mail.send({
    to: u.email, kind: 'investment', subject: 'Your investment has been recorded',
    title: 'Investment recorded',
    greeting: `Hello ${first(u)},`,
    lines: [`Thank you for investing in ${company()}. Your investment now shows in VINC Global.`],
    facts: [['Date', inv.invested_on], ['Amount', money(inv.amount)], ['Shares', Number(inv.shares).toLocaleString('en-IN')], ...(inv.round ? [['Round', inv.round]] : [])],
    button: { text: 'See my investment', path: '/advisor#portfolio' },
  });
}

function certificateIssued(u, c) {
  return mail.send({
    to: u.email, kind: 'certificate', subject: 'Your share certificate is ready',
    title: 'Share certificate issued',
    greeting: `Hello ${first(u)},`,
    lines: ['Your share certificate is ready to view and download in VINC Global.'],
    facts: [['Certificate', c.title], ...(c.certificate_no ? [['Number', c.certificate_no]] : [])],
    button: { text: 'Download my certificate', path: '/advisor#portfolio' },
  });
}

// ---------------------------------------------------------------- update emails
function newsPublished(n) {
  for (const u of [...activeRecipients(), ...observerRecipients()]) {
    mail.send({
      to: u.email, kind: 'news', subject: `VINC update: ${n.title}`,
      title: n.title, greeting: `Hello ${first(u)},`,
      lines: [...n.body.split(/\n{2,}/).slice(0, 6), ...(n.file_stored ? [`This update includes ${n.file_mime === 'application/pdf' ? 'a PDF' : /^video\//.test(n.file_mime || '') ? 'a video' : 'an image'}: open it in the portal.`] : [])],
      button: { text: 'Read in VINC Global', path: u.role === 'observer' ? '/cs#news' : '/advisor#news' },
      footer: `You get these because you are a VINC Global ${u.role === 'observer' ? 'observer' : 'member'}. Turn off update emails under Account in the portal.`,
    });
  }
}

function documentPublished(d) {
  const label = { pdf: 'document', excel: 'spreadsheet', link: 'link' }[d.kind] || 'document';
  for (const u of activeRecipients(d.audience_user_id || null)) {
    mail.send({
      to: u.email, kind: 'document', subject: `New in the data room: ${d.title}`,
      title: 'New in the data room', greeting: `Hello ${first(u)},`,
      lines: [`A new ${label} has been shared with you${d.audience_user_id ? ' personally' : ''}: "${d.title}".`, ...(d.description ? [d.description] : []),
        'It opens in view-only mode inside the portal.'],
      button: { text: 'Open the data room', path: '/advisor#vault' },
      footer: 'You get these because you are a VINC Global member. Turn off update emails under Account in the portal.',
    });
  }
}

function priceUpdated(p) {
  // Only when this is the newest actual price (back-filling history sends nothing).
  const latest = db.prepare("SELECT on_date FROM share_prices WHERE kind = 'actual' ORDER BY on_date DESC, id DESC LIMIT 1").get();
  if (!latest || latest.on_date !== p.on_date) return;
  for (const u of activeRecipients()) {
    mail.send({
      to: u.email, kind: 'price', subject: `New ${company()} share price: ${money(p.price)}`,
      title: 'The share price has been updated', greeting: `Hello ${first(u)},`,
      lines: ['The company has published a new share price. Your holding has been revalued in the portal.'],
      facts: [['Price per share', money(p.price)], ['As of', p.on_date], ...(p.note ? [['Note', p.note]] : [])],
      button: { text: 'See my investment', path: '/advisor#portfolio' },
      footer: 'You get these because you are a VINC Global member. Turn off update emails under Account in the portal.',
    });
  }
}

// At most one "the founder replied" email per member every 15 minutes.
const lastChatMail = new Map();
function founderReplied(userId, body) {
  const now = Date.now();
  if ((lastChatMail.get(userId) || 0) > now - 15 * 60000) return;
  const [u] = activeRecipients(userId);
  if (!u) return;
  lastChatMail.set(userId, now);
  mail.send({
    to: u.email, kind: 'chat', subject: `${founder() === 'the founder' ? 'The founder' : founder()} replied to you on VINC Global`,
    title: 'You have a reply', greeting: `Hello ${first(u)},`,
    lines: [`${founder() === 'the founder' ? 'The founder' : founder()} answered in Ask the Founder:`],
    quote: body.length > 600 ? body.slice(0, 600) + '…' : body,
    button: { text: 'Open the conversation', path: '/advisor' },
    footer: 'You get these because you are a VINC Global member. Turn off update emails under Account in the portal.',
  });
}

// ---------------------------------------------------------------- admin notifications
function adminSignup(u, renewal) {
  toAdmin({
    kind: 'admin', subject: renewal ? `${u.name || u.uid} asked for access again` : `New sign-up waiting for approval: ${u.name || u.uid}`,
    title: renewal ? 'Renewal request' : 'New sign-up', replyTo: u.email || undefined,
    lines: [renewal ? 'Their preview window has closed and they would like to continue.' : 'They have activated their VINC ID and are waiting for approval.'],
    facts: [['Name', u.name || '—'], ['VINC ID', u.uid], ['Email', u.email || '—'], ...(u.phone ? [['Phone', u.phone]] : []), ...(u.organisation ? [['Organisation', u.organisation]] : [])],
    button: { text: 'Review approvals', path: '/admin#approvals' },
  });
}

const lastAdminChat = new Map();
function adminNewMessage(u, body) {
  const now = Date.now();
  if ((lastAdminChat.get(u.id) || 0) > now - 10 * 60000) return;
  lastAdminChat.set(u.id, now);
  toAdmin({
    kind: 'admin', subject: `New question from ${u.name || u.uid}`, title: 'Ask the Founder', replyTo: u.email || undefined,
    lines: [`${u.name || u.uid} (${u.uid}) asked:`], quote: body.length > 600 ? body.slice(0, 600) + '…' : body,
    button: { text: 'Answer in Founder Q&A', path: `/admin#chats/${u.id}` },
  });
}

function adminKycUploaded(u, type) {
  toAdmin({ kind: 'admin', subject: `KYC to review: ${type} from ${u.name || u.uid}`, title: 'KYC document uploaded',
    facts: [['Member', `${u.name || '—'} (${u.uid})`], ['Document', type]], button: { text: 'Review KYC', path: '/admin#kyc' } });
}

function adminInvoiceUploaded(u, inv) {
  toAdmin({ kind: 'admin', subject: `Advisory invoice for ${inv.month_label} from ${u.name || u.uid}`, title: 'Advisory invoice uploaded',
    facts: [['Advisor', `${u.name || '—'} (${u.uid})`], ['Month', inv.month_label], ...(inv.invoice_no ? [['Invoice no.', inv.invoice_no]] : []), ...(inv.amount ? [['Amount', `Rs. ${Number(inv.amount).toLocaleString('en-IN')}`]] : [])],
    quote: inv.note || null,
    button: { text: 'Review invoices', path: '/admin#invoices' } });
}

function invoiceReviewed(u, inv) {
  const words = {
    approved: [`Invoice approved: ${inv.month_label}`, 'Your invoice is approved', `Your advisory invoice for ${inv.month_label} is approved. It will be paid to your account.`],
    paid: [`Invoice paid: ${inv.month_label}`, 'Your invoice is paid', `Your advisory invoice for ${inv.month_label} has been paid.`],
    rejected: [`Invoice for ${inv.month_label}: please upload it again`, 'We need a corrected invoice', `We could not accept your advisory invoice for ${inv.month_label}. Please upload a corrected one from the Invoices page.`],
  }[inv.status];
  if (!words) return false;
  return mail.send({
    to: u.email, kind: 'invoice', subject: words[0], title: words[1], greeting: `Hello ${first(u)},`,
    lines: [words[2]],
    facts: inv.status === 'paid' ? [['Paid on', inv.paid_on], ...(inv.payment_ref ? [['Reference', inv.payment_ref]] : [])] : [],
    quote: inv.admin_note || null,
    button: { text: 'Open my invoices', path: '/advisor#invoices' },
  });
}

function adminObserverUpgraded(u) {
  toAdmin({ kind: 'admin', subject: `${u.name || u.uid} upgraded to advisor`, title: 'An observer is now an advisor',
    lines: [`${u.name || u.uid} upgraded themselves from observer to advisor. They have a temporary window and their onboarding agreements to sign; signing them makes them permanent.`],
    facts: [['Name', u.name || '—'], ['VINC ID', u.uid], ...(u.email ? [['Email', u.email]] : [])],
    button: { text: 'Open members', path: '/admin#members' } });
}

function adminObserverJoined(u) {
  toAdmin({ kind: 'admin', subject: `${u.name || u.uid} activated their observer ID`, title: 'An observer is in',
    lines: [`${u.name || u.uid} activated their VINC ID from your invitation. Observers are approved automatically, so there is nothing for you to do. They can read the documents shared with everyone.`],
    facts: [['Name', u.name || '—'], ['VINC ID', u.uid], ...(u.email ? [['Email', u.email]] : [])],
    button: { text: 'Open members', path: '/admin#members' } });
}

function idRequested(r) {
  toAdmin({
    kind: 'admin', subject: `VINC ID request from ${r.name}`, title: 'Someone asked for a VINC ID', replyTo: r.email,
    facts: [['Name', r.name], ['Email', r.email], ...(r.phone ? [['Phone', r.phone]] : []), ...(r.organisation ? [['Organisation', r.organisation]] : []), ['Interested as', r.role === 'investor' ? 'Investor' : 'Advisor']],
    quote: r.message || null,
    button: { text: 'Review ID requests', path: '/admin#requests' },
  });
  mail.send({
    to: r.email, kind: 'request', subject: 'We received your VINC ID request',
    title: 'Thank you for your interest in VINC', greeting: `Hello ${first(r)},`,
    lines: ['We have received your request for a VINC ID. The team will review it and, once approved, email you your personal VINC ID with a link to sign up.'],
    footer: 'You are receiving this because you asked for a VINC ID on vinc-global.com.',
  });
}

// ---------------------------------------------------------------- agreements
/** Members sign in the member portal; view-only accounts (directors, company secretary) on their own page. */
const homeOf = (u) => (u && u.role === 'viewer' ? '/cs' : '/advisor');

function agreementReady(u, title) {
  const many = / and |one of/.test(title);      // e.g. "Advisory Agreement and one of: ..."
  return mail.send({
    to: u.email, kind: 'agreement', subject: many ? 'Your VINC agreements are ready to sign' : `Please sign your ${title}`,
    title: many ? 'Your agreements are ready to sign' : `Your ${title} is ready to sign`, greeting: `Hello ${first(u)},`,
    lines: [many ? `Please sign your ${title}, with VINC DEEPTECH PRIVATE LIMITED, in VINC Global.` : `Your ${title} with VINC DEEPTECH PRIVATE LIMITED is ready in VINC Global.`,
      'Fill in your details, sign it on screen and you become a permanent member of the VINC circle once it is countersigned.'],
    button: { text: `Review and sign`, path: `${homeOf(u)}#agreements` },
  });
}
function agreementSignedAdmin(u, ag, title) {
  toAdmin({
    kind: 'admin', subject: `${u.name || u.uid} signed the ${title}`, title: 'Ready for your countersignature',
    lines: [ag.joint ? `All ${ag.joint.total} signatories have signed the shared copy of the ${title} (${ag.joint.signers.map((s) => s.name).join(', ')}). Countersign it once to execute it for everyone.`
      : `${u.name || u.uid} (${u.uid}) has signed the ${title}. Countersign it to execute the agreement${require('./auth').isMember(u) ? ' and make them a permanent member' : ''}.`],
    facts: [['Reference', ag.ref], ['Signed at', ag.signedAt], ['Place', ag.member_place || '—']],
    button: { text: 'Countersign', path: '/admin#agreements' },
  });
}
function agreementExecuted(u, ag, title, pdfPath) {
  const attachments = [{ filename: `${ag.ref} ${title}.pdf`, path: pdfPath }];
  mail.send({
    to: u.email, kind: 'agreement', subject: `Signed: your ${title} with VINC`, attachments,
    title: 'Your agreement is signed', greeting: `Hello ${first(u)},`,
    lines: [`Your ${title} has been signed by both parties. The executed copy is attached to this email and is always available in VINC Global.`],
    facts: [['Reference', ag.ref]],
    button: { text: 'Open my agreements', path: `${homeOf(u)}#agreements` },
  });
  toAdmin({ kind: 'admin', subject: `Executed: ${title} with ${u.name || u.uid}`, title: 'Agreement executed', attachments,
    facts: [['Member', `${u.name || '—'} (${u.uid})`], ['Reference', ag.ref]], button: { text: 'Open agreements', path: '/admin#agreements' } });
}
function agreementVoided(u, title, reason) {
  return mail.send({
    to: u.email, kind: 'agreement', subject: `Please sign your ${title} again`,
    title: 'We need a fresh signature', greeting: `Hello ${first(u)},`,
    lines: [`The VINC team has asked you to sign your ${title} again.`], quote: reason || null,
    button: { text: 'Review and sign', path: `${homeOf(u)}#agreements` },
  });
}

module.exports = {
  agreementReady, agreementSignedAdmin, agreementExecuted, agreementVoided,
  invitation, loginReady, approved, kycReviewed, investmentRecorded, certificateIssued,
  newsPublished, documentPublished, priceUpdated, founderReplied,
  adminSignup, adminNewMessage, adminKycUploaded, idRequested, adminInvoiceUploaded, invoiceReviewed, adminObserverUpgraded, adminObserverJoined,
};
