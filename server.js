// server.js — one process serves:
//   /api/auth/*   sign up, sign in, sign out, current user
//   /api/*        REST API for the board (plain CRUD, signed-in user only)
//   /mcp/:token   the MCP server Claude connects to (one private URL per user)
//   /             the board and login page (static files in /public)
//
// No AI/model API keys are used anywhere in this file or in db.js.

const path = require("path");
const express = require("express");
const cors = require("cors");

const db = require("./db");
const { createMcpHandler } = require("./mcp");
const { deliverMessage, emailMode, sendAccountEmail } = require("./mailer");
const { registerOAuthRoutes } = require("./oauth");

const app = express();
const IS_PROD = process.env.NODE_ENV === "production";
const COOKIE = "op_session";

app.set("trust proxy", 1); // Render/Railway terminate HTTPS in front of us
app.disable("x-powered-by");
app.use(express.json({ limit: "1mb" }));
app.use((req, res, next) => {
  res.setHeader("X-Content-Type-Options", "nosniff");
  res.setHeader("Referrer-Policy", "same-origin");
  res.setHeader("X-Frame-Options", "DENY");
  next();
});

// ---------- cookies & auth helpers ----------
function readCookie(req, name) {
  const header = req.headers.cookie || "";
  for (const part of header.split(";")) {
    const i = part.indexOf("=");
    if (i > -1 && part.slice(0, i).trim() === name) return decodeURIComponent(part.slice(i + 1).trim());
  }
  return null;
}

function setSessionCookie(res, token, expires) {
  const parts = [
    `${COOKIE}=${encodeURIComponent(token)}`,
    "Path=/",
    "HttpOnly",
    "SameSite=Lax",
    expires ? `Expires=${expires.toUTCString()}` : "Max-Age=0",
  ];
  if (IS_PROD) parts.push("Secure");
  res.append("Set-Cookie", parts.join("; "));
}

function requireAuth(req, res, next) {
  const user = db.getSessionUser(readCookie(req, COOKIE));
  if (!user) return res.status(401).json({ error: "Please sign in" });
  req.user = user;
  req.data = db.forUser(user.id);
  next();
}

// Tiny in-memory rate limiter for sign-in / sign-up (per IP).
const attempts = new Map();
function rateLimit(req, res, next) {
  const now = Date.now();
  const windowMs = 15 * 60 * 1000;
  const list = (attempts.get(req.ip) || []).filter((t) => now - t < windowMs);
  if (list.length >= 20) {
    return res.status(429).json({ error: "Too many attempts. Try again in a few minutes." });
  }
  list.push(now);
  attempts.set(req.ip, list);
  next();
}

const publicBase = (req) => (process.env.PUBLIC_URL || `${req.protocol}://${req.get("host")}`).replace(/\/+$/, "");
const mcpUrlFor = (req, user) => `${publicBase(req)}/mcp/${user.mcp_token}`;
// Can account emails (verify / reset links) actually reach people? True with a
// provider, or locally (links are shown on screen). False in production without one.
const accountEmailWorks = () => emailMode() === "resend" || !IS_PROD;

const me = (req, user) => ({
  account_email: accountEmailWorks(),
  user: db.publicUser(user),
  mcp_url: mcpUrlFor(req, user),
  email_mode: emailMode(), // "resend" (real email) or "simulated"
  stale_days: db.STALE_DAYS,
});

// Emails a verification or reset link. Never throws: a mail outage must not
// break sign-up. Returns { email: "sent" | "simulated" | "throttled" | "failed", dev_link? }.
// dev_link is only ever returned off production with no email provider, so the
// flows can be tried locally; in production a reset link must reach the inbox only.
async function emailLink(req, kind, user) {
  const token = db.createAuthToken(user.id, kind);
  if (!token) return { email: "throttled" };
  const url = `${publicBase(req)}/${kind === "reset" ? "reset" : "verify"}?token=${token}`;
  try {
    const result = await sendAccountEmail(kind, user, url);
    return result === "simulated" && !IS_PROD ? { email: result, dev_link: url } : { email: result };
  } catch (err) {
    console.error(`[mailer] ${kind} email to ${user.email} failed:`, err.message);
    return { email: "failed" };
  }
}

// ---------- auth routes ----------
app.post("/api/auth/signup", rateLimit, async (req, res) => {
  let user;
  try {
    user = db.createUser(req.body || {});
  } catch (err) {
    return res.status(400).json({ error: err.message });
  }
  const { token, expires } = db.createSession(user.id);
  setSessionCookie(res, token, expires);
  const verification = await emailLink(req, "verify", user);
  res.status(201).json({ ...me(req, user), verification });
});

// Resend the verification email (signed in).
app.post("/api/auth/verify/resend", requireAuth, async (req, res) => {
  if (req.user.email_verified_at) return res.status(400).json({ error: "Your email is already verified" });
  const result = await emailLink(req, "verify", req.user);
  if (result.email === "throttled") return res.status(429).json({ error: "We just sent one. Wait a minute before asking again." });
  if (result.email === "failed") return res.status(502).json({ error: "We couldn't send the email right now. Please try again shortly." });
  res.json(result);
});

// Link from the verification email.
app.get("/verify", (req, res) => {
  const user = db.consumeAuthToken(req.query.token, "verify");
  const signedIn = db.getSessionUser(readCookie(req, COOKIE));
  if (!user) {
    return res.redirect(signedIn ? "/app?verify_error=1" : `/login?error=${encodeURIComponent("That verification link is invalid or has expired. Sign in to get a new one.")}`);
  }
  db.markEmailVerified(user.id);
  res.redirect(signedIn ? "/app?verified=1" : "/login?verified=1");
});

// Forgot password: always answers the same way so it can't reveal which emails have accounts.
app.post("/api/auth/forgot", rateLimit, async (req, res) => {
  const email = String((req.body || {}).email || "").trim();
  if (!email) return res.status(400).json({ error: "Enter your email address" });
  // Same answer for every email, so this still doesn't reveal who has an account.
  if (!accountEmailWorks()) return res.json({ ok: true, unavailable: true });
  const user = db.getUserByEmail(email);
  const result = user ? await emailLink(req, "reset", user) : {};
  res.json({ ok: true, ...(result.dev_link ? { dev_link: result.dev_link } : {}) });
});

// Is this reset link still valid? (Shows the form or an "expired" message.)
app.get("/api/auth/reset/check", (req, res) => {
  const user = db.peekAuthToken(req.query.token, "reset");
  if (!user) return res.status(400).json({ error: "This reset link is invalid or has expired." });
  res.json({ email: user.email });
});

// Set a new password from a reset link, then sign in.
app.post("/api/auth/reset", rateLimit, (req, res) => {
  const { token, password } = req.body || {};
  if (String(password || "").length < 8) return res.status(400).json({ error: "Password must be at least 8 characters" });
  const user = db.consumeAuthToken(token, "reset");
  if (!user) return res.status(400).json({ error: "This reset link is invalid or has expired. Request a new one." });
  db.setPassword(user.id, password); // also signs out every other session
  db.markEmailVerified(user.id); // they proved they can read this inbox
  const session = db.createSession(user.id);
  setSessionCookie(res, session.token, session.expires);
  res.json(me(req, db.getUser(user.id)));
});

app.post("/api/auth/login", rateLimit, (req, res) => {
  const { email, password } = req.body || {};
  const user = db.authenticate(email, password);
  if (!user) return res.status(401).json({ error: db.loginHint(email) || "Incorrect email or password" });
  const { token, expires } = db.createSession(user.id);
  setSessionCookie(res, token, expires);
  res.json(me(req, user));
});

app.post("/api/auth/logout", (req, res) => {
  db.deleteSession(readCookie(req, COOKIE));
  setSessionCookie(res, "", null);
  res.status(204).end();
});

// "Continue with Google / GitHub"
registerOAuthRoutes(app, {
  db,
  isProd: IS_PROD,
  extraConfig: () => ({ password_reset: accountEmailWorks() }),
  startSession: (res, user) => {
    const { token, expires } = db.createSession(user.id);
    setSessionCookie(res, token, expires);
  },
});

app.get("/api/auth/me", requireAuth, (req, res) => res.json(me(req, req.user)));

app.post("/api/auth/mcp-token", requireAuth, (req, res) => {
  db.rotateMcpToken(req.user.id);
  res.json(me(req, db.getUser(req.user.id)));
});

// ---------- REST API (used by the board; signed-in user's data only) ----------
app.get("/api/stages", (req, res) => res.json(db.STAGES));
app.use("/api", requireAuth);

app.get("/api/contacts", (req, res) => {
  res.json(req.data.listContacts({ stage: req.query.stage }));
});

app.get("/api/contacts/stale", (req, res) => {
  res.json(req.data.listStaleContacts({ days: Number(req.query.days) || undefined }));
});

app.get("/api/contacts/:id", (req, res) => {
  const contact = req.data.getContact(Number(req.params.id));
  if (!contact) return res.status(404).json({ error: "not found" });
  res.json(contact);
});

app.post("/api/contacts", (req, res) => {
  try {
    const { name, email, company, role, notes } = req.body;
    res.status(201).json(req.data.addContact({ name, email, company, role, notes }));
  } catch (err) {
    res.status(400).json({ error: err.message });
  }
});

app.patch("/api/contacts/:id", (req, res) => {
  try {
    const { name, email, company, role, notes } = req.body;
    res.json(req.data.updateContact({ contact_id: Number(req.params.id), name, email, company, role, notes }));
  } catch (err) {
    res.status(400).json({ error: err.message });
  }
});

app.patch("/api/contacts/:id/stage", (req, res) => {
  try {
    res.json(req.data.updateStage({ contact_id: Number(req.params.id), stage: req.body.stage }));
  } catch (err) {
    res.status(400).json({ error: err.message });
  }
});

app.post("/api/contacts/:id/messages", (req, res) => {
  try {
    const { contact } = req.data.logOutreach({
      contact_id: Number(req.params.id),
      text: req.body.text,
      subject: req.body.subject,
      channel: req.body.channel || "email",
    });
    res.status(201).json(contact);
  } catch (err) {
    res.status(400).json({ error: err.message });
  }
});

app.patch("/api/messages/:id", (req, res) => {
  try {
    const { text, subject } = req.body;
    res.json(req.data.updateMessage({ message_id: Number(req.params.id), text, subject }));
  } catch (err) {
    res.status(400).json({ error: err.message });
  }
});

// "Send for real": emails the message via Resend, or simulates it if no key is set.
app.post("/api/messages/:id/send", async (req, res) => {
  try {
    res.json(await deliverMessage(req.data, req.user, Number(req.params.id)));
  } catch (err) {
    res.status(400).json({ error: err.message });
  }
});

// For LinkedIn/SMS/etc.: the user sent it themselves, just record that.
app.post("/api/messages/:id/mark-sent", (req, res) => {
  try {
    const msg = req.data.getMessage(Number(req.params.id));
    if (db.SENT_STATUSES.includes(msg.send_status)) throw new Error("This message is already marked as sent");
    res.json(req.data.recordSend({ message_id: msg.id, status: "manual" }));
  } catch (err) {
    res.status(400).json({ error: err.message });
  }
});

app.delete("/api/contacts/:id", (req, res) => {
  req.data.deleteContact(Number(req.params.id));
  res.status(204).end();
});

// ---------- MCP endpoint (Claude connects here) ----------
// Each user has a private URL: /mcp/<token>. Clients that can send headers may
// instead use /mcp with "Authorization: Bearer <token>".
const mcpCors = cors({ origin: "*", exposedHeaders: ["Mcp-Session-Id"] });
const mcpHandler = createMcpHandler(db);
app.all("/mcp/:token", mcpCors, mcpHandler);
app.all("/mcp", mcpCors, mcpHandler);

// ---------- Pages ----------
// /          marketing home page
// /login     sign in / create account (/signup opens the second tab)
// /app       the pipeline board (redirects to /login when signed out)
const PUBLIC_DIR = path.join(__dirname, "public");
const page = (file) => (req, res) => res.sendFile(path.join(PUBLIC_DIR, file));
const signedIn = (req) => Boolean(db.getSessionUser(readCookie(req, COOKIE)));

app.get("/health", (req, res) => res.json({ ok: true }));
app.get("/", page("home.html"));
app.get(["/forgot", "/reset"], page("password.html"));
app.get(["/login", "/signup"], (req, res, next) => (signedIn(req) ? res.redirect("/app") : next()), page("login.html"));
app.get("/app", (req, res, next) => (signedIn(req) ? next() : res.redirect("/login")), page("app.html"));
app.get(["/login.html", "/index.html"], (req, res) => res.redirect(req.path === "/login.html" ? "/login" : "/app"));
app.use(express.static(PUBLIC_DIR, { index: false, extensions: [] }));

const PORT = process.env.PORT || 3000;
app.listen(PORT, () => {
  console.log(`Outreach Pipeline running on http://localhost:${PORT}`);
  console.log(`Sign in, then open "Connect Claude" to get your private MCP URL.`);
});
