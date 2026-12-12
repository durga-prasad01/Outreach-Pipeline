// oauth.js — "Continue with Google / GitHub" sign-in (OAuth 2.0 authorization-code flow).
// No extra dependencies: plain fetch + a short-lived state cookie for CSRF protection.
//
// A provider appears on the sign-in page only when its credentials are set:
//   GOOGLE_CLIENT_ID, GOOGLE_CLIENT_SECRET
//   GITHUB_CLIENT_ID, GITHUB_CLIENT_SECRET
// Optional PUBLIC_URL (e.g. https://app.example.com) fixes the callback base URL;
// otherwise it's derived from the incoming request.
//
// Callback URLs to register with each provider:
//   <your-site>/auth/google/callback
//   <your-site>/auth/github/callback

const crypto = require("crypto");

const STATE_COOKIE = "op_oauth_state";

const PROVIDERS = {
  google: {
    label: "Google",
    clientId: () => process.env.GOOGLE_CLIENT_ID,
    clientSecret: () => process.env.GOOGLE_CLIENT_SECRET,
    authorizeUrl: "https://accounts.google.com/o/oauth2/v2/auth",
    extraParams: { scope: "openid email profile", prompt: "select_account", access_type: "online" },
    async exchange(code, redirectUri) {
      const res = await fetch("https://oauth2.googleapis.com/token", {
        method: "POST",
        headers: { "Content-Type": "application/x-www-form-urlencoded" },
        body: new URLSearchParams({
          code,
          client_id: this.clientId(),
          client_secret: this.clientSecret(),
          redirect_uri: redirectUri,
          grant_type: "authorization_code",
        }),
        signal: AbortSignal.timeout(15000),
      });
      const tok = await res.json();
      if (!res.ok || !tok.access_token) throw new Error(tok.error_description || tok.error || "Google token exchange failed");
      const infoRes = await fetch("https://openidconnect.googleapis.com/v1/userinfo", {
        headers: { Authorization: `Bearer ${tok.access_token}` },
        signal: AbortSignal.timeout(15000),
      });
      const info = await infoRes.json();
      if (!infoRes.ok || !info.sub) throw new Error("Couldn't read your Google profile");
      if (!info.email || info.email_verified === false) throw new Error("Your Google account has no verified email");
      return { providerId: String(info.sub), email: info.email, name: info.name || info.email.split("@")[0], avatar: info.picture || "" };
    },
  },

  github: {
    label: "GitHub",
    clientId: () => process.env.GITHUB_CLIENT_ID,
    clientSecret: () => process.env.GITHUB_CLIENT_SECRET,
    authorizeUrl: "https://github.com/login/oauth/authorize",
    extraParams: { scope: "read:user user:email", allow_signup: "true" },
    async exchange(code, redirectUri) {
      const res = await fetch("https://github.com/login/oauth/access_token", {
        method: "POST",
        headers: { Accept: "application/json", "Content-Type": "application/json" },
        body: JSON.stringify({ client_id: this.clientId(), client_secret: this.clientSecret(), code, redirect_uri: redirectUri }),
        signal: AbortSignal.timeout(15000),
      });
      const tok = await res.json();
      if (!tok.access_token) throw new Error(tok.error_description || "GitHub token exchange failed");
      const headers = { Authorization: `Bearer ${tok.access_token}`, Accept: "application/vnd.github+json", "User-Agent": "outreach-pipeline" };
      const [userRes, emailsRes] = await Promise.all([
        fetch("https://api.github.com/user", { headers, signal: AbortSignal.timeout(15000) }),
        fetch("https://api.github.com/user/emails", { headers, signal: AbortSignal.timeout(15000) }),
      ]);
      const user = await userRes.json();
      const emails = emailsRes.ok ? await emailsRes.json() : [];
      const primary = Array.isArray(emails) && (emails.find((e) => e.primary && e.verified) || emails.find((e) => e.verified));
      if (!user.id) throw new Error("Couldn't read your GitHub profile");
      if (!primary) throw new Error("Your GitHub account has no verified email");
      return { providerId: String(user.id), email: primary.email, name: user.name || user.login, avatar: user.avatar_url || "" };
    },
  },
};

const isEnabled = (p) => Boolean(p.clientId() && p.clientSecret());

function enabledProviders() {
  return Object.fromEntries(Object.entries(PROVIDERS).map(([key, p]) => [key, isEnabled(p)]));
}

function baseUrl(req) {
  return (process.env.PUBLIC_URL || `${req.protocol}://${req.get("host")}`).replace(/\/+$/, "");
}

function registerOAuthRoutes(app, { db, startSession, isProd, extraConfig = () => ({}) }) {
  const stateCookie = (value, maxAge) =>
    [`${STATE_COOKIE}=${value}`, "Path=/auth", "HttpOnly", "SameSite=Lax", `Max-Age=${maxAge}`, isProd ? "Secure" : null]
      .filter(Boolean)
      .join("; ");

  const fail = (res, message) => res.redirect(`/login?error=${encodeURIComponent(message)}`);

  app.get("/api/auth/providers", (req, res) => res.json({ ...enabledProviders(), ...extraConfig() }));

  app.get("/auth/:provider", (req, res) => {
    const provider = PROVIDERS[req.params.provider];
    if (!provider) return res.status(404).send("Unknown sign-in provider");
    if (!isEnabled(provider)) return fail(res, `${provider.label} sign-in isn't set up on this server yet.`);
    const state = crypto.randomBytes(24).toString("base64url");
    res.append("Set-Cookie", stateCookie(`${req.params.provider}.${state}`, 600));
    const params = new URLSearchParams({
      client_id: provider.clientId(),
      redirect_uri: `${baseUrl(req)}/auth/${req.params.provider}/callback`,
      response_type: "code",
      state,
      ...provider.extraParams,
    });
    res.redirect(`${provider.authorizeUrl}?${params}`);
  });

  app.get("/auth/:provider/callback", async (req, res) => {
    const key = req.params.provider;
    const provider = PROVIDERS[key];
    if (!provider || !isEnabled(provider)) return res.status(404).send("Unknown sign-in provider");

    const cookie = (req.headers.cookie || "").split(";").map((c) => c.trim()).find((c) => c.startsWith(`${STATE_COOKIE}=`));
    const expected = cookie ? cookie.slice(STATE_COOKIE.length + 1) : "";
    res.append("Set-Cookie", stateCookie("", 0)); // single use

    if (req.query.error) return fail(res, req.query.error === "access_denied" ? "Sign-in was cancelled." : `${provider.label} sign-in failed.`);
    const got = `${key}.${req.query.state || ""}`;
    if (!expected || expected.length !== got.length || !crypto.timingSafeEqual(Buffer.from(expected), Buffer.from(got))) {
      return fail(res, "Your sign-in session expired. Please try again.");
    }
    if (!req.query.code) return fail(res, `${provider.label} sign-in failed.`);

    try {
      const profile = await provider.exchange(String(req.query.code), `${baseUrl(req)}/auth/${key}/callback`);
      const { user, created } = db.findOrCreateOAuthUser({ provider: key, ...profile });
      startSession(res, user);
      res.redirect(created ? "/app?welcome=1" : "/app");
    } catch (err) {
      console.error(`[oauth:${key}]`, err.message);
      fail(res, err.message || `${provider.label} sign-in failed.`);
    }
  });
}

module.exports = { registerOAuthRoutes, enabledProviders };
