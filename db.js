// db.js — single SQLite file, zero external services, zero AI.
// Schema:
//   users(id, name, email, password_hash, mcp_token, created_at)
//   sessions(token_hash, user_id, expires_at)
//   contacts(id, user_id, name, email, company, role, notes, stage, stage_updated_at, created_at)
//   messages(id, contact_id, subject, text, channel, send_status, sent_at, provider_id, send_error, created_at)
//
// send_status: draft | sent (real email) | simulated (no provider configured)
//              | manual (marked sent by hand, e.g. LinkedIn) | failed
//
// Every contact belongs to one user. All contact/message functions live on
// db.forUser(userId), so one account can never read or change another's data.
//
// stage is one of: new, drafted, sent, replied, won, lost

const path = require("path");
const crypto = require("crypto");
const Database = require("better-sqlite3");

const DB_PATH = process.env.DB_PATH || path.join(__dirname, "data.sqlite3");
const db = new Database(DB_PATH);
db.pragma("journal_mode = WAL");
db.pragma("foreign_keys = ON"); // deleting a contact also deletes its messages

db.exec(`
CREATE TABLE IF NOT EXISTS users (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  name TEXT NOT NULL,
  email TEXT NOT NULL UNIQUE COLLATE NOCASE,
  password_hash TEXT NOT NULL,
  mcp_token TEXT NOT NULL UNIQUE,
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE TABLE IF NOT EXISTS sessions (
  token_hash TEXT PRIMARY KEY,
  user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  expires_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS contacts (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id INTEGER REFERENCES users(id) ON DELETE CASCADE,
  name TEXT NOT NULL,
  company TEXT,
  role TEXT,
  notes TEXT,
  stage TEXT NOT NULL DEFAULT 'new',
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE TABLE IF NOT EXISTS messages (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  contact_id INTEGER NOT NULL REFERENCES contacts(id) ON DELETE CASCADE,
  text TEXT NOT NULL,
  channel TEXT NOT NULL DEFAULT 'email',
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);
`);

// Add columns that older databases don't have yet.
function addColumn(table, column, definition) {
  if (!db.prepare(`PRAGMA table_info(${table})`).all().some((c) => c.name === column)) {
    db.exec(`ALTER TABLE ${table} ADD COLUMN ${column} ${definition}`);
    return true;
  }
  return false;
}
addColumn("contacts", "user_id", "INTEGER REFERENCES users(id) ON DELETE CASCADE");
addColumn("contacts", "email", "TEXT NOT NULL DEFAULT ''");
if (addColumn("contacts", "stage_updated_at", "TEXT")) {
  db.exec("UPDATE contacts SET stage_updated_at = created_at WHERE stage_updated_at IS NULL");
}
addColumn("messages", "subject", "TEXT NOT NULL DEFAULT ''");
addColumn("messages", "send_status", "TEXT NOT NULL DEFAULT 'draft'");
addColumn("messages", "sent_at", "TEXT");
addColumn("messages", "provider_id", "TEXT");
addColumn("messages", "send_error", "TEXT");
addColumn("users", "google_id", "TEXT");
addColumn("users", "github_id", "TEXT");
addColumn("users", "avatar_url", "TEXT NOT NULL DEFAULT ''");
addColumn("users", "email_verified_at", "TEXT");
db.exec(`
CREATE TABLE IF NOT EXISTS auth_tokens (
  token_hash TEXT PRIMARY KEY,
  user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  purpose TEXT NOT NULL,              -- 'verify' | 'reset'
  created_at INTEGER NOT NULL,        -- ms since epoch
  expires_at INTEGER NOT NULL,
  used_at INTEGER
)`);
db.exec("CREATE UNIQUE INDEX IF NOT EXISTS idx_users_google ON users(google_id) WHERE google_id IS NOT NULL");
db.exec("CREATE UNIQUE INDEX IF NOT EXISTS idx_users_github ON users(github_id) WHERE github_id IS NOT NULL");
db.exec("CREATE INDEX IF NOT EXISTS idx_contacts_user ON contacts(user_id)");
db.exec("CREATE INDEX IF NOT EXISTS idx_messages_contact ON messages(contact_id)");

const STAGES = ["new", "drafted", "sent", "replied", "won", "lost"];
const SESSION_DAYS = 30;
const STALE_DAYS = Number(process.env.STALE_DAYS) || 5; // "no reply in a while" threshold
const SENT_STATUSES = ["sent", "simulated", "manual"];
const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

// SQLite datetime('now') is UTC without a zone marker.
const parseUtc = (s) => (s ? new Date(s.includes("T") ? s : s.replace(" ", "T") + "Z").getTime() : null);

function cleanEmail(email) {
  const e = String(email ?? "").trim().toLowerCase();
  if (e && !EMAIL_RE.test(e)) throw new Error(`"${email}" is not a valid email address`);
  return e;
}

// ---------- passwords & tokens ----------
const randomToken = (bytes = 32) => crypto.randomBytes(bytes).toString("base64url");
const sha256 = (s) => crypto.createHash("sha256").update(s).digest("hex");

function hashPassword(password) {
  const salt = crypto.randomBytes(16);
  const hash = crypto.scryptSync(password, salt, 64);
  return `scrypt$${salt.toString("hex")}$${hash.toString("hex")}`;
}

function verifyPassword(password, stored) {
  const [scheme, saltHex, hashHex] = String(stored).split("$");
  if (scheme !== "scrypt" || !saltHex || !hashHex) return false;
  const expected = Buffer.from(hashHex, "hex");
  const actual = crypto.scryptSync(password, Buffer.from(saltHex, "hex"), expected.length);
  return crypto.timingSafeEqual(actual, expected);
}

// ---------- users ----------
function publicUser(u) {
  return u && {
    id: u.id,
    name: u.name,
    email: u.email,
    avatar_url: u.avatar_url || "",
    has_password: Boolean(u.password_hash),
    email_verified: Boolean(u.email_verified_at),
    providers: ["google", "github"].filter((p) => u[`${p}_id`]),
    created_at: u.created_at,
  };
}

function createUser({ name, email, password }) {
  name = String(name || "").trim();
  email = String(email || "").trim().toLowerCase();
  if (!name) throw new Error("Name is required");
  if (!EMAIL_RE.test(email)) throw new Error("Enter a valid email address");
  if (String(password || "").length < 8) throw new Error("Password must be at least 8 characters");
  if (db.prepare("SELECT 1 FROM users WHERE email = ?").get(email)) {
    throw new Error("An account with this email already exists");
  }
  const info = db
    .prepare("INSERT INTO users (name, email, password_hash, mcp_token) VALUES (?, ?, ?, ?)")
    .run(name, email, hashPassword(password), randomToken(24));
  return getUser(info.lastInsertRowid);
}

function getUser(id) {
  return db.prepare("SELECT * FROM users WHERE id = ?").get(id) || null;
}

// Returns the user, or null if the email/password pair is wrong.
function authenticate(email, password) {
  const user = db.prepare("SELECT * FROM users WHERE email = ?").get(String(email || "").trim().toLowerCase());
  if (!user) {
    verifyPassword(String(password || ""), hashPassword("timing-equalizer")); // same cost either way
    return null;
  }
  return verifyPassword(String(password || ""), user.password_hash) ? user : null;
}

// If a password sign-in fails for an account that only uses Google/GitHub, say so.
function loginHint(email) {
  const u = db.prepare("SELECT * FROM users WHERE email = ?").get(String(email || "").trim().toLowerCase());
  if (!u || u.password_hash) return null;
  if (u.google_id) return "This account uses Google sign-in. Click \"Continue with Google\".";
  if (u.github_id) return "This account uses GitHub sign-in. Click \"Continue with GitHub\".";
  return null;
}

// Sign in with Google/GitHub: match by provider id, then by (verified) email so an
// existing password account gets linked instead of duplicated; otherwise create one.
const OAUTH_COLUMNS = { google: "google_id", github: "github_id" };
function findOrCreateOAuthUser({ provider, providerId, email, name, avatar = "" }) {
  const col = OAUTH_COLUMNS[provider];
  if (!col) throw new Error(`Unknown provider ${provider}`);
  email = String(email || "").trim().toLowerCase();

  let user = db.prepare(`SELECT * FROM users WHERE ${col} = ?`).get(String(providerId));
  if (user) {
    if (avatar && avatar !== user.avatar_url) db.prepare("UPDATE users SET avatar_url = ? WHERE id = ?").run(avatar, user.id);
    return { user: getUser(user.id), created: false };
  }
  user = db.prepare("SELECT * FROM users WHERE email = ?").get(email);
  if (user) {
    // The provider has verified this email; a password set at sign-up never was.
    // If the account has a password, someone else may have registered it first, so
    // the verified owner takes over: drop the password, end its sessions, and issue
    // a new MCP link. (An account already linked to another provider was verified.)
    const unverified = Boolean(user.password_hash) && !user.email_verified_at && !Object.values(OAUTH_COLUMNS).some((c) => user[c]);
    db.transaction(() => {
      db.prepare(
        `UPDATE users SET ${col} = ?, avatar_url = CASE WHEN avatar_url = '' THEN ? ELSE avatar_url END, email_verified_at = COALESCE(email_verified_at, datetime('now')) WHERE id = ?`
      ).run(String(providerId), avatar, user.id);
      if (unverified) {
        db.prepare("UPDATE users SET password_hash = '', mcp_token = ?, name = ? WHERE id = ?").run(
          randomToken(24), String(name || user.name).trim(), user.id
        );
        db.prepare("DELETE FROM sessions WHERE user_id = ?").run(user.id);
      }
    })();
    return { user: getUser(user.id), created: false };
  }
  const info = db
    .prepare(`INSERT INTO users (name, email, password_hash, mcp_token, avatar_url, ${col}, email_verified_at) VALUES (?, ?, '', ?, ?, ?, datetime('now'))`)
    .run(String(name || email.split("@")[0]).trim(), email, randomToken(24), avatar, String(providerId));
  return { user: getUser(info.lastInsertRowid), created: true };
}

// ---------- email verification & password reset tokens ----------
// Raw tokens go out in emailed links; only their SHA-256 hash is stored.
// Each token is single-use and expires. Issuing a new one cancels older ones.
const TOKEN_TTL = { verify: 3 * 24 * 60 * 60 * 1000, reset: 60 * 60 * 1000 };
const RESEND_COOLDOWN_MS = 60 * 1000;

function getUserByEmail(email) {
  return db.prepare("SELECT * FROM users WHERE email = ?").get(String(email || "").trim().toLowerCase()) || null;
}

// Returns the raw token, or null if one was issued less than a minute ago (anti-spam).
function createAuthToken(userId, purpose) {
  if (!TOKEN_TTL[purpose]) throw new Error(`Unknown token purpose ${purpose}`);
  const now = Date.now();
  const recent = db
    .prepare("SELECT created_at FROM auth_tokens WHERE user_id = ? AND purpose = ? ORDER BY created_at DESC LIMIT 1")
    .get(userId, purpose);
  if (recent && now - recent.created_at < RESEND_COOLDOWN_MS) return null;
  const token = randomToken(32);
  db.transaction(() => {
    db.prepare("DELETE FROM auth_tokens WHERE user_id = ? AND purpose = ?").run(userId, purpose);
    db.prepare("INSERT INTO auth_tokens (token_hash, user_id, purpose, created_at, expires_at) VALUES (?, ?, ?, ?, ?)").run(
      sha256(token), userId, purpose, now, now + TOKEN_TTL[purpose]
    );
  })();
  db.prepare("DELETE FROM auth_tokens WHERE expires_at < ?").run(now - 24 * 60 * 60 * 1000); // housekeeping
  return token;
}

function findAuthToken(token, purpose) {
  if (!token) return null;
  const row = db.prepare("SELECT * FROM auth_tokens WHERE token_hash = ? AND purpose = ?").get(sha256(String(token)), purpose);
  if (!row || row.used_at || row.expires_at < Date.now()) return null;
  return row;
}

// Checks a token without using it up (e.g. to show the reset form).
function peekAuthToken(token, purpose) {
  const row = findAuthToken(token, purpose);
  return row ? getUser(row.user_id) : null;
}

// Uses up a token; returns its user, or null if invalid/expired/already used.
function consumeAuthToken(token, purpose) {
  const row = findAuthToken(token, purpose);
  if (!row) return null;
  const info = db.prepare("UPDATE auth_tokens SET used_at = ? WHERE token_hash = ? AND used_at IS NULL").run(Date.now(), row.token_hash);
  return info.changes ? getUser(row.user_id) : null;
}

function markEmailVerified(userId) {
  db.prepare("UPDATE users SET email_verified_at = COALESCE(email_verified_at, datetime('now')) WHERE id = ?").run(userId);
  db.prepare("DELETE FROM auth_tokens WHERE user_id = ? AND purpose = 'verify'").run(userId);
}

// Sets a new password and signs the account out everywhere.
function setPassword(userId, password) {
  if (String(password || "").length < 8) throw new Error("Password must be at least 8 characters");
  db.transaction(() => {
    db.prepare("UPDATE users SET password_hash = ? WHERE id = ?").run(hashPassword(password), userId);
    db.prepare("DELETE FROM sessions WHERE user_id = ?").run(userId);
    db.prepare("DELETE FROM auth_tokens WHERE user_id = ? AND purpose = 'reset'").run(userId);
  })();
}

function getUserByMcpToken(token) {
  if (!token) return null;
  return db.prepare("SELECT * FROM users WHERE mcp_token = ?").get(String(token)) || null;
}

function rotateMcpToken(userId) {
  db.prepare("UPDATE users SET mcp_token = ? WHERE id = ?").run(randomToken(24), userId);
  return getUser(userId).mcp_token;
}

// ---------- sessions (only a hash of the cookie value is stored) ----------
function createSession(userId) {
  const token = randomToken();
  const expires = Date.now() + SESSION_DAYS * 24 * 60 * 60 * 1000;
  db.prepare("INSERT INTO sessions (token_hash, user_id, expires_at) VALUES (?, ?, ?)").run(sha256(token), userId, expires);
  db.prepare("DELETE FROM sessions WHERE expires_at < ?").run(Date.now()); // housekeeping
  return { token, expires: new Date(expires) };
}

function getSessionUser(token) {
  if (!token) return null;
  const row = db.prepare("SELECT user_id, expires_at FROM sessions WHERE token_hash = ?").get(sha256(token));
  if (!row || row.expires_at < Date.now()) return null;
  return getUser(row.user_id);
}

function deleteSession(token) {
  if (token) db.prepare("DELETE FROM sessions WHERE token_hash = ?").run(sha256(token));
}

// ---------- contacts & messages, scoped to one user ----------
function forUser(userId) {
  if (!userId) throw new Error("forUser requires a user id");

  const loadMessages = db.prepare("SELECT * FROM messages WHERE contact_id = ? ORDER BY created_at ASC, id ASC");
  const ownContact = db.prepare("SELECT * FROM contacts WHERE id = ? AND user_id = ?");

  // Adds follow-up info: how long a "sent" contact has been waiting for a reply.
  function decorate(c) {
    const messages = loadMessages.all(c.id);
    const sentTimes = messages.filter((m) => m.sent_at).map((m) => m.sent_at).sort();
    const lastSent = sentTimes[sentTimes.length - 1] || null;
    const waitingSince = c.stage === "sent" ? lastSent || c.stage_updated_at || c.created_at : null;
    const days = waitingSince ? Math.floor((Date.now() - parseUtc(waitingSince)) / 86400000) : null;
    return {
      ...c,
      messages,
      last_sent_at: lastSent,
      waiting_since: waitingSince,
      days_waiting: days,
      stale: days != null && days >= STALE_DAYS,
    };
  }

  function requireContact(id) {
    const contact = ownContact.get(id, userId);
    if (!contact) throw new Error(`No contact with id ${id}`);
    return contact;
  }

  function getContact(id) {
    const contact = ownContact.get(id, userId);
    return contact ? decorate(contact) : null;
  }

  function addContact({ name, email = "", company = "", role = "", notes = "" }) {
    if (!String(name || "").trim()) throw new Error("name is required");
    const info = db
      .prepare(
        "INSERT INTO contacts (user_id, name, email, company, role, notes, stage_updated_at) VALUES (?, ?, ?, ?, ?, ?, datetime('now'))"
      )
      .run(userId, String(name).trim(), cleanEmail(email), company || "", role || "", notes || "");
    return getContact(info.lastInsertRowid);
  }

  function listContacts({ stage } = {}) {
    const rows = stage
      ? db.prepare("SELECT * FROM contacts WHERE user_id = ? AND stage = ? ORDER BY created_at DESC, id DESC").all(userId, stage)
      : db.prepare("SELECT * FROM contacts WHERE user_id = ? ORDER BY created_at DESC, id DESC").all(userId);
    return rows.map(decorate);
  }

  // Contacts in "sent" with no reply for `days` or more, longest-waiting first.
  function listStaleContacts({ days = STALE_DAYS } = {}) {
    return listContacts({ stage: "sent" })
      .filter((c) => c.days_waiting != null && c.days_waiting >= days)
      .sort((a, b) => b.days_waiting - a.days_waiting);
  }

  function setStage(contact_id, stage) {
    db.prepare("UPDATE contacts SET stage = ?, stage_updated_at = datetime('now') WHERE id = ?").run(stage, contact_id);
  }

  function logOutreach({ contact_id, text, subject = "", channel = "email" }) {
    const contact = requireContact(contact_id);
    if (!String(text || "").trim()) throw new Error("text is required");
    const info = db
      .prepare("INSERT INTO messages (contact_id, subject, text, channel) VALUES (?, ?, ?, ?)")
      .run(contact_id, String(subject || "").trim(), text, String(channel || "email").toLowerCase());
    // Logging a drafted message moves a brand-new contact into "drafted"
    if (contact.stage === "new") setStage(contact_id, "drafted");
    return { contact: getContact(contact_id), message_id: Number(info.lastInsertRowid) };
  }

  function updateStage({ contact_id, stage }) {
    if (!STAGES.includes(stage)) throw new Error(`stage must be one of: ${STAGES.join(", ")}`);
    const contact = requireContact(contact_id);
    if (contact.stage !== stage) setStage(contact_id, stage);
    return getContact(contact_id);
  }

  function updateContact({ contact_id, name, email, company, role, notes }) {
    const existing = requireContact(contact_id);
    if (name !== undefined && !String(name).trim()) throw new Error("name cannot be empty");
    db.prepare("UPDATE contacts SET name = ?, email = ?, company = ?, role = ?, notes = ? WHERE id = ?").run(
      name ?? existing.name,
      email === undefined ? existing.email : cleanEmail(email),
      company ?? existing.company,
      role ?? existing.role,
      notes ?? existing.notes,
      contact_id
    );
    return getContact(contact_id);
  }

  // A message plus its contact, only if it belongs to this user.
  function getMessage(message_id) {
    const msg = db
      .prepare("SELECT m.* FROM messages m JOIN contacts c ON c.id = m.contact_id WHERE m.id = ? AND c.user_id = ?")
      .get(message_id, userId);
    if (!msg) throw new Error(`No message with id ${message_id}`);
    return { ...msg, contact: ownContact.get(msg.contact_id, userId) };
  }

  // Latest message for a contact that hasn't gone out yet.
  function latestUnsentMessage(contact_id) {
    requireContact(contact_id);
    const msg = db
      .prepare("SELECT id FROM messages WHERE contact_id = ? AND send_status IN ('draft', 'failed') ORDER BY created_at DESC, id DESC LIMIT 1")
      .get(contact_id);
    if (!msg) throw new Error(`Contact ${contact_id} has no unsent draft. Save one with log_outreach first.`);
    return getMessage(msg.id);
  }

  function updateMessage({ message_id, text, subject }) {
    const msg = getMessage(message_id);
    if (SENT_STATUSES.includes(msg.send_status)) throw new Error("This message was already sent and can't be edited");
    if (text !== undefined && !String(text).trim()) throw new Error("Message text cannot be empty");
    db.prepare("UPDATE messages SET text = ?, subject = ? WHERE id = ?").run(
      text ?? msg.text,
      subject === undefined ? msg.subject : String(subject).trim(),
      message_id
    );
    return getMessage(message_id);
  }

  // Record the outcome of a send attempt. A successful send moves the contact to "sent".
  function recordSend({ message_id, status, provider_id = null, error = null, subject }) {
    const msg = getMessage(message_id);
    const ok = SENT_STATUSES.includes(status);
    db.prepare(
      "UPDATE messages SET send_status = ?, sent_at = CASE WHEN ? THEN datetime('now') ELSE sent_at END, provider_id = ?, send_error = ?, subject = COALESCE(?, subject) WHERE id = ?"
    ).run(status, ok ? 1 : 0, provider_id, error, subject ?? null, message_id);
    if (ok && ["new", "drafted"].includes(msg.contact.stage)) setStage(msg.contact_id, "sent");
    return getContact(msg.contact_id);
  }

  function sendsInLastDay() {
    return db
      .prepare(
        "SELECT COUNT(*) AS n FROM messages m JOIN contacts c ON c.id = m.contact_id WHERE c.user_id = ? AND m.send_status IN ('sent', 'simulated') AND m.sent_at >= datetime('now', '-1 day')"
      )
      .get(userId).n;
  }

  function deleteContact(id) {
    db.prepare("DELETE FROM contacts WHERE id = ? AND user_id = ?").run(id, userId);
  }

  return {
    STAGES,
    STALE_DAYS,
    addContact,
    getContact,
    listContacts,
    listStaleContacts,
    logOutreach,
    updateStage,
    updateContact,
    getMessage,
    latestUnsentMessage,
    updateMessage,
    recordSend,
    sendsInLastDay,
    deleteContact,
  };
}

module.exports = {
  STAGES,
  STALE_DAYS,
  SENT_STATUSES,
  publicUser,
  createUser,
  getUser,
  authenticate,
  loginHint,
  getUserByEmail,
  createAuthToken,
  peekAuthToken,
  consumeAuthToken,
  markEmailVerified,
  setPassword,
  findOrCreateOAuthUser,
  getUserByMcpToken,
  rotateMcpToken,
  createSession,
  getSessionUser,
  deleteSession,
  forUser,
};
