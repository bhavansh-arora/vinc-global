'use strict';
// SQLite database (Node's built-in node:sqlite, so there is nothing native to compile on the host).
const fs = require('node:fs');
const path = require('node:path');
const { DatabaseSync } = require('node:sqlite');
const bcrypt = require('bcryptjs');

const DATA_DIR = process.env.DATA_DIR || path.join(__dirname, '..', 'data');
const UPLOAD_DIR = path.join(DATA_DIR, 'uploads');
fs.mkdirSync(UPLOAD_DIR, { recursive: true });

const db = new DatabaseSync(process.env.DB_FILE || path.join(DATA_DIR, 'vinc-global.db'));
db.exec('PRAGMA journal_mode = WAL; PRAGMA foreign_keys = ON; PRAGMA busy_timeout = 5000;');

db.exec(`
CREATE TABLE IF NOT EXISTS users (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  uid TEXT NOT NULL UNIQUE COLLATE NOCASE,
  role TEXT NOT NULL CHECK (role IN ('admin','advisor','investor','viewer','observer')),
  name TEXT,
  email TEXT,
  phone TEXT,
  organisation TEXT,
  password_hash TEXT,
  -- invited: id generated, not signed up yet | pending: waiting for approval | active | rejected | revoked
  status TEXT NOT NULL DEFAULT 'invited',
  access_type TEXT CHECK (access_type IN ('temporary','permanent') OR access_type IS NULL),
  access_expires_at INTEGER,
  renewal_requested INTEGER NOT NULL DEFAULT 0,
  signup_at INTEGER,
  approved_at INTEGER,
  last_login_at INTEGER,
  notes TEXT,
  created_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS sessions (
  token TEXT PRIMARY KEY,
  user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  expires_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS access_log (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  action TEXT NOT NULL,
  detail TEXT,
  at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS news (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  title TEXT NOT NULL,
  body TEXT NOT NULL,
  tag TEXT,
  visibility TEXT NOT NULL DEFAULT 'members' CHECK (visibility IN ('public','members')),
  pinned INTEGER NOT NULL DEFAULT 0,
  created_at INTEGER NOT NULL
);
-- Resources the admin publishes: an uploaded PDF, an uploaded Excel sheet, or a link. All are view only.
CREATE TABLE IF NOT EXISTS documents (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  title TEXT NOT NULL,
  description TEXT,
  category TEXT NOT NULL DEFAULT 'general',
  kind TEXT NOT NULL CHECK (kind IN ('pdf','excel','link')),
  stored_name TEXT,
  original_name TEXT,
  mime TEXT,
  size INTEGER,
  url TEXT,
  audience_user_id INTEGER REFERENCES users(id) ON DELETE CASCADE,
  created_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS kyc_docs (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  doc_type TEXT NOT NULL,
  stored_name TEXT NOT NULL,
  original_name TEXT,
  mime TEXT,
  size INTEGER,
  status TEXT NOT NULL DEFAULT 'submitted' CHECK (status IN ('submitted','verified','rejected')),
  remark TEXT,
  uploaded_at INTEGER NOT NULL,
  reviewed_at INTEGER
);
CREATE TABLE IF NOT EXISTS investments (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  invested_on TEXT NOT NULL,
  amount REAL NOT NULL,
  shares REAL NOT NULL,
  round TEXT,
  note TEXT,
  created_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS certificates (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  title TEXT NOT NULL,
  certificate_no TEXT,
  stored_name TEXT NOT NULL,
  original_name TEXT,
  mime TEXT,
  size INTEGER,
  created_at INTEGER NOT NULL
);
-- Share price points set by the admin. kind = actual (the price on that date) or projected (a target).
CREATE TABLE IF NOT EXISTS share_prices (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  on_date TEXT NOT NULL,
  price REAL NOT NULL,
  kind TEXT NOT NULL CHECK (kind IN ('actual','projected')),
  note TEXT,
  created_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS messages (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  advisor_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  sender TEXT NOT NULL CHECK (sender IN ('advisor','founder')),
  body TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  read_at INTEGER
);
CREATE INDEX IF NOT EXISTS idx_messages_advisor ON messages(advisor_id, id);
CREATE TABLE IF NOT EXISTS settings (
  key TEXT PRIMARY KEY,
  value TEXT
);
`);

db.exec(`
CREATE TABLE IF NOT EXISTS email_log (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  to_addr TEXT NOT NULL,
  subject TEXT NOT NULL,
  kind TEXT,
  status TEXT NOT NULL,           -- sent | failed | skipped (email not set up)
  error TEXT,
  at INTEGER NOT NULL
);
-- "Request a VINC ID" form on the public site.
CREATE TABLE IF NOT EXISTS id_requests (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  name TEXT NOT NULL,
  email TEXT NOT NULL,
  phone TEXT,
  organisation TEXT,
  role TEXT NOT NULL DEFAULT 'advisor',
  message TEXT,
  status TEXT NOT NULL DEFAULT 'new' CHECK (status IN ('new','approved','dismissed')),
  user_id INTEGER REFERENCES users(id) ON DELETE SET NULL,
  ip TEXT,
  created_at INTEGER NOT NULL,
  handled_at INTEGER
);
`);

db.exec(`
-- Onboarding agreements (see server/agreements.js).
CREATE TABLE IF NOT EXISTS agreement_templates (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  kind TEXT NOT NULL CHECK (kind IN ('advisory','term_sheet','member_loan','shareholder_loan','convertible_note','custom')),
  title TEXT,
  stored_name TEXT NOT NULL,
  original_name TEXT,
  sha256 TEXT,
  pages INTEGER,
  fields TEXT,
  required INTEGER NOT NULL DEFAULT 0,
  active INTEGER NOT NULL DEFAULT 1,
  uploaded_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS agreements (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  ref TEXT NOT NULL UNIQUE,
  user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  kind TEXT NOT NULL CHECK (kind IN ('advisory','term_sheet','member_loan','shareholder_loan','convertible_note','custom')),
  template_id INTEGER REFERENCES agreement_templates(id),
  mandatory INTEGER NOT NULL DEFAULT 1,
  status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending','member_signed','executed','void')),
  fields TEXT,
  member_sig TEXT, member_signed_at INTEGER, member_place TEXT, member_geo TEXT, member_ip TEXT, member_ua TEXT,
  company_sig TEXT, company_signed_at INTEGER, company_place TEXT, company_signer TEXT, company_method TEXT, company_ip TEXT,
  executed_name TEXT, executed_sha256 TEXT,
  void_reason TEXT,
  created_at INTEGER NOT NULL,
  updated_at INTEGER
);
CREATE TABLE IF NOT EXISTS agreement_events (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  agreement_id INTEGER NOT NULL REFERENCES agreements(id) ON DELETE CASCADE,
  at INTEGER NOT NULL,
  actor TEXT NOT NULL,
  action TEXT NOT NULL,
  detail TEXT,
  ip TEXT
);
`);

// Columns added after the first release: add them to existing databases.
function addColumn(table, column, ddl) {
  const cols = db.prepare(`PRAGMA table_info(${table})`).all().map((c) => c.name);
  if (!cols.includes(column)) db.exec(`ALTER TABLE ${table} ADD COLUMN ${ddl}`);
}

// The first agreements release only allowed the two built-in documents. Rebuild those tables once so they
// also accept custom agreements (SQLite cannot change a CHECK in place). Data is copied across unchanged.
// Older databases only allowed some document kinds; rebuild those tables to allow every kind.
const KIND_CHECK = "CHECK (kind IN ('advisory','term_sheet','member_loan','shareholder_loan','convertible_note','custom'))";
function relaxKindCheck(table) {
  const row = db.prepare("SELECT sql FROM sqlite_master WHERE type = 'table' AND name = ?").get(table);
  const OLD = /CHECK \(kind IN \('advisory','term_sheet'(,'shareholder_loan','convertible_note')?(,'custom')?\)\)/;
  if (!row || !OLD.test(row.sql)) return;
  const cols = db.prepare(`PRAGMA table_info(${table})`).all().map((c) => c.name).join(', ');
  const sql = row.sql.replace(OLD, KIND_CHECK).replace(/^CREATE TABLE (IF NOT EXISTS )?"?\w+"?/, `CREATE TABLE ${table}__new`);
  db.exec('PRAGMA foreign_keys = OFF');
  db.exec('BEGIN');
  try {
    db.exec(sql);
    db.exec(`INSERT INTO ${table}__new (${cols}) SELECT ${cols} FROM ${table}`);
    db.exec(`DROP TABLE ${table}`);
    db.exec(`ALTER TABLE ${table}__new RENAME TO ${table}`);
    db.exec('COMMIT');
    console.log(`[db] upgraded table ${table} for all agreement kinds`);
  } catch (e) { db.exec('ROLLBACK'); throw e; } finally { db.exec('PRAGMA foreign_keys = ON'); }
}
relaxKindCheck('agreement_templates');
relaxKindCheck('agreements');
addColumn('agreement_templates', 'title', 'title TEXT');
addColumn('agreement_templates', 'fields', 'fields TEXT');
addColumn('agreement_templates', 'required', 'required INTEGER NOT NULL DEFAULT 0');
addColumn('agreements', 'mandatory', 'mandatory INTEGER NOT NULL DEFAULT 1');
// A template is ready to sign once its blanks are set up (measured standard documents always are).
addColumn('agreement_templates', 'ready', 'ready INTEGER NOT NULL DEFAULT 1');
// Values the company fills in when it countersigns (e.g. the Member Loan Agreement's resolution date).
addColumn('agreements', 'company_fields', 'company_fields TEXT');
// Joint signing: copies of one agreement that several people sign share a joint reference.
addColumn('agreements', 'joint_ref', 'joint_ref TEXT');
db.exec('CREATE INDEX IF NOT EXISTS idx_agreements_joint ON agreements(joint_ref)');
// Every agreement the admin sends must be signed (there are no optional ones).
db.exec("UPDATE agreement_templates SET required = 1 WHERE kind = 'custom' AND required = 0");
db.exec("UPDATE agreements SET mandatory = 1 WHERE mandatory = 0 AND status != 'void'");
db.exec('CREATE INDEX IF NOT EXISTS idx_agreements_user ON agreements(user_id, kind)');
addColumn('users', 'email_updates', 'email_updates INTEGER NOT NULL DEFAULT 1');
// Links: can the site be shown inside the portal? (see server/links.js)
addColumn('documents', 'link_embed', 'link_embed TEXT');
addColumn('documents', 'link_frameable', 'link_frameable INTEGER');
addColumn('documents', 'link_reason', 'link_reason TEXT');
addColumn('documents', 'link_checked_at', 'link_checked_at INTEGER');
// News can carry one PDF or image.
addColumn('news', 'file_stored', 'file_stored TEXT');
addColumn('news', 'file_name', 'file_name TEXT');
addColumn('news', 'file_mime', 'file_mime TEXT');
addColumn('news', 'file_size', 'file_size INTEGER');
addColumn('news', 'edited_at', 'edited_at INTEGER');
addColumn('messages', 'file_stored', 'file_stored TEXT');
addColumn('messages', 'file_name', 'file_name TEXT');
addColumn('messages', 'file_mime', 'file_mime TEXT');
addColumn('messages', 'file_size', 'file_size INTEGER');
// Investors who join through the STEAM-IE share swap ('steam_ie'); NULL for everyone else.
addColumn('users', 'investor_type', 'investor_type TEXT');

// Which view-only accounts may see members' KYC documents: the Company Secretary by default, others when the
// admin turns it on.
addColumn('users', 'kyc_access', 'kyc_access INTEGER');
db.exec("UPDATE users SET kyc_access = CASE WHEN lower(COALESCE(organisation, '')) LIKE 'company sec%' THEN 1 ELSE 0 END WHERE role = 'viewer' AND kyc_access IS NULL");

// Older databases allowed fewer roles: view-only accounts (directors, company secretary) and observers were added
// later. The users table is rebuilt once, keeping every row and every link to it.
(function allowAllRoles() {
  const row = db.prepare("SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'users'").get();
  const OLD = /CHECK \(role IN \('admin','advisor','investor'(,'viewer')?\)\)/;
  if (!row || !OLD.test(row.sql)) return;
  const cols = db.prepare('PRAGMA table_info(users)').all().map((c) => c.name).join(', ');
  const sql = row.sql.replace(OLD, "CHECK (role IN ('admin','advisor','investor','viewer','observer'))").replace(/^CREATE TABLE (IF NOT EXISTS )?"?users"?/, 'CREATE TABLE users__new');
  db.exec('PRAGMA foreign_keys = OFF');
  db.exec('BEGIN');
  try {
    db.exec(sql);
    db.exec(`INSERT INTO users__new (${cols}) SELECT ${cols} FROM users`);
    db.exec('DROP TABLE users');
    db.exec('ALTER TABLE users__new RENAME TO users');
    db.exec('COMMIT');
    console.log('[db] upgraded table users for view-only accounts and observers');
  } catch (e) { db.exec('ROLLBACK'); throw e; } finally { db.exec('PRAGMA foreign_keys = ON'); }
})();

// Advisors' monthly advisory invoices.
db.exec(`CREATE TABLE IF NOT EXISTS advisor_invoices (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  month TEXT NOT NULL,
  invoice_no TEXT,
  amount REAL,
  note TEXT,
  stored_name TEXT NOT NULL,
  original_name TEXT,
  mime TEXT,
  size INTEGER,
  status TEXT NOT NULL DEFAULT 'submitted' CHECK (status IN ('submitted','approved','paid','rejected')),
  admin_note TEXT,
  paid_on TEXT,
  payment_ref TEXT,
  uploaded_at INTEGER NOT NULL,
  reviewed_at INTEGER
)`);
db.exec('CREATE INDEX IF NOT EXISTS idx_invoices_user ON advisor_invoices(user_id, month)');

const DEFAULT_SETTINGS = {
  company_name: 'VINC',
  founder_name: 'the Founder',
  currency: '₹',
  temp_access_hours: '72',
  contact_email: 'info@vinc-global.com',
};

function seed() {
  const admin = db.prepare("SELECT id FROM users WHERE role = 'admin' LIMIT 1").get();
  if (!admin) {
    const pwd = process.env.ADMIN_PASSWORD || 'Vinc@2026';
    db.prepare(`INSERT INTO users (uid, role, name, password_hash, status, access_type, created_at, signup_at, approved_at)
                VALUES ('admin', 'admin', 'Administrator', ?, 'active', 'permanent', ?, ?, ?)`)
      .run(bcrypt.hashSync(pwd, 10), Date.now(), Date.now(), Date.now());
    console.log('[seed] admin account created (uid: admin)');
  }
  const ins = db.prepare('INSERT OR IGNORE INTO settings (key, value) VALUES (?, ?)');
  for (const [k, v] of Object.entries(DEFAULT_SETTINGS)) ins.run(k, v);
}
seed();

// The New Year 2027 message to all stakeholders: added once to a running site (one that already has members),
// pinned and public, so it shows on the landing page and to every member. The admin can edit or delete it like
// any post; it is never added again. Fresh installs and installs after January 2027 skip it.
const NEW_YEAR_2027 = {
  title: 'Happy New Year 2027 from VINC',
  tag: 'New Year',
  body: `Dear advisors, investors and friends of VINC,

As 2027 begins, thank you. Your trust, your advice and your backing have carried VINC this far, and we are grateful to have you with us.

So far we have launched three products:
• VINC Learning Centre (vinc-lab.com): a Bengaluru studio where students build, with hands-on robotics, electronics, coding and AI.
• VINC Lab · Kaushal Bodh LMS (lms.vinc-lab.com): NCERT's Kaushal Bodh skill programme for CBSE Grades 6 to 8, ready for schools to run under their own name.
• VINC Code (code.vinc-lab.com): children in Classes 3 to 8 learn to code by helping Vinc the robot find its missing parts.

Lots of new and exciting updates are on the way this year. We will share each one here in News first, so do keep an eye on this page.

Wishing you and your families a happy, healthy and successful 2027.

Rachit Arora
Founder & CEO, VINC Deeptech`,
};
function seedNewYear() {
  if (db.prepare("SELECT 1 FROM settings WHERE key = 'seeded_news_new_year_2027'").get()) return;
  if (Date.now() >= Date.UTC(2027, 1, 1)) return;
  if (!db.prepare("SELECT 1 FROM users WHERE role != 'admin' LIMIT 1").get()) return;
  tx(() => {
    db.prepare("INSERT INTO news (title, body, tag, visibility, pinned, created_at) VALUES (?, ?, ?, 'public', 1, ?)")
      .run(NEW_YEAR_2027.title, NEW_YEAR_2027.body, NEW_YEAR_2027.tag, Date.now());
    db.prepare("INSERT INTO settings (key, value) VALUES ('seeded_news_new_year_2027', ?)").run(String(Date.now()));
  });
  console.log('[seed] New Year 2027 message posted to News');
}

function getSettings() {
  const out = { ...DEFAULT_SETTINGS };
  for (const r of db.prepare('SELECT key, value FROM settings').all()) out[r.key] = r.value;
  return out;
}

function tx(fn) {
  db.exec('BEGIN');
  try { const r = fn(); db.exec('COMMIT'); return r; } catch (e) { db.exec('ROLLBACK'); throw e; }
}

seedNewYear();

module.exports = { db, DATA_DIR, UPLOAD_DIR, getSettings, tx, NEW_YEAR_2027, seedNewYear };
