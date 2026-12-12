# Outreach Pipeline

Claude drafts the outreach message. This app stores it, lets a human edit it,
tracks the contact through a pipeline, and stays live on the internet.
**No AI API keys anywhere in this codebase**: `db.js` and `server.js` are
plain CRUD. The only "AI" is the Claude you connect to it over MCP.

Every user has their own account. Contacts and messages are private to the
account that created them, and each account gets its **own MCP connector
link**, so what Claude adds lands on the right person's board.

## What's in here

| File | Role |
|---|---|
| `db.js` | SQLite storage: users, sessions, contacts, messages. Passwords hashed with scrypt. Zero AI. |
| `mcp.js` | The MCP server: the 6 tools Claude calls, scoped to the user who owns the connector link. |
| `mailer.js` | Sends a reviewed message through Resend, or simulates the send when no key is set. |
| `server.js` | Express app: sign-up/sign-in, REST API for the board, `/mcp/<token>` route, static files. |
| `oauth.js` | "Continue with Google / GitHub" sign-in (no extra dependencies). |
| `public/` | Home page (`home.html`), sign-in (`login.html`), and the board (`app.html`, `app.js`). No build step. |

Pages: `/` home · `/login` and `/signup` · `/app` the board (signed-in only).

## How it works

1. **Add a contact**, through Claude ("Add Rahul, VP Sales at Zenith, email rahul@zenith.com")
   or with **Add contact** on the board. Stores name, email, company, role and notes.
2. **Claude drafts a message** and saves it with `log_outreach`. The contact moves from
   **New** to **Drafted** automatically.
3. **You review and edit** the subject and body on the board, then click **Save edit**.
   Nothing is ever sent automatically.
4. **Send for real**: click **Send for real** (or ask Claude to send it) and the app emails it
   through Resend. If no email provider is configured, it logs a **simulated send** instead,
   so the demo never breaks. LinkedIn/SMS messages get **Mark as sent** instead.
5. **Track the pipeline**: new → drafted → sent → replied → won/lost. Use the dropdown on each
   card, drag cards between columns, or let Claude call `update_stage`.
6. **Follow-up reminders**: contacts in **Sent** with no reply for 5+ days get a
   "No reply in N days" badge and show under **Needs follow-up**. Ask Claude
   "who haven't I heard back from?" and it calls `list_stale_contacts`.
7. **Live board**: it polls every 5 seconds, so whatever Claude adds appears without refreshing.

## Run it locally

```bash
npm install
npm start
# -> http://localhost:3000             (home page; "Get started" to create an account)
```

Your personal MCP link is under **Connect Claude** once you're signed in.

## Deploy it (so you have a live link)

The app keeps its data in a single SQLite file, so the host **must give it a
persistent disk**. Without one, all accounts and contacts are wiped on every
deploy or restart.

### Option A: Railway (recommended)

1. Push this folder to a GitHub repo.
2. On [railway.com](https://railway.com): **New Project → Deploy from GitHub repo** → pick the repo.
3. In the service, open **Settings → Volumes → Add volume**, mount path `/data`.
4. Open **Variables** and add:
   - `DB_PATH` = `/data/data.sqlite3`
   - `NODE_ENV` = `production`
   - optional, for real email: `RESEND_API_KEY` and `EMAIL_FROM` (see below)
5. Open **Settings → Networking → Generate domain**. You get a URL like
   `https://outreach-pipeline-production.up.railway.app`.

### Option B: Render

1. Push this folder to a GitHub repo.
2. On [render.com](https://render.com): **New → Blueprint** → pick the repo. Render reads
   `render.yaml`, which sets the start command, environment variables and a 1 GB disk.
3. Persistent disks need a paid instance (Starter). On the free plan, data is lost on each deploy.

## Accounts: email verification and password reset

- **Sign-up** sends a "Confirm your email" link (valid 3 days). Until it's clicked, the board shows a
  banner with a **Resend email** button. Unverified accounts can use the board, but can't send
  real email from the app. Google/GitHub sign-ups count as verified automatically.
- **Forgot password?** on the sign-in page (`/forgot`) emails a reset link (valid 1 hour, single use).
  Choosing a new password signs the account out everywhere else and signs you in. The page answers
  the same way whether or not the email has an account, so it can't be used to find out who's registered.
- Links can be re-requested once a minute. Only a hash of each link's token is stored.
- These emails go through the same Resend setup as outreach (below). **Without `RESEND_API_KEY`,
  nobody receives them**: on your own computer the link is shown on screen for testing; in
  production it's only written to the server log, so set up Resend before real users sign up.

## Sign in with Google (optional)

The "Continue with Google" button appears only when these variables are set.

1. Open [Google Cloud Console → APIs & Services → Credentials](https://console.cloud.google.com/apis/credentials).
   Create a project if asked.
2. **OAuth consent screen**: choose *External*, fill in the app name and your email, and save.
   Leave it in *Testing* and add your own Google address under **Test users**, or click
   **Publish app** so anyone can sign in.
3. **Create credentials → OAuth client ID → Web application**.
   - Authorized JavaScript origin: `https://<your-domain>`
   - Authorized redirect URI: `https://<your-domain>/auth/google/callback`
   - For local testing, also add `http://localhost:3000/auth/google/callback`.
4. Copy the client ID and secret into the variables `GOOGLE_CLIENT_ID` and `GOOGLE_CLIENT_SECRET`, then redeploy.

**GitHub** works the same way: create an OAuth App at
[github.com/settings/developers](https://github.com/settings/developers) with callback URL
`https://<your-domain>/auth/github/callback`, then set `GITHUB_CLIENT_ID` and `GITHUB_CLIENT_SECRET`.

If someone signs in with Google using the email of an existing password account, the accounts are
linked. Because Google has verified that email, the unverified password is removed, existing
sessions end, and the Claude connector link is regenerated, so nobody can claim someone else's email.

## Real email delivery (optional)

Without these variables, every send is **simulated**: it's logged, the contact moves to
**Sent**, and nothing leaves the server. The board shows "Email: simulated mode".

| Variable | What to put |
|---|---|
| `RESEND_API_KEY` | API key from [resend.com](https://resend.com) → API Keys (starts with `re_`). |
| `EMAIL_FROM` | A sender on a domain you verified in Resend, e.g. `outreach@yourdomain.com`. If you leave it out, Resend's test sender `onboarding@resend.dev` is used, which **only delivers to the email you signed up to Resend with**. |
| `STALE_DAYS` | Optional. Days without a reply before the follow-up badge appears (default `5`). |
| `MAX_SENDS_PER_DAY` | Optional. Per-user safety cap on sends (default `100`). |

Emails go out as "*Your Name* &lt;EMAIL_FROM&gt;" with **Reply-To set to the user's account
email**, so replies land in the user's own inbox. When someone replies, move them to
**Replied** (or tell Claude).

## Connect it to Claude (the MCP link)

1. Open your live URL, **create an account**, and click **Connect Claude**.
2. Copy your personal connector URL. It looks like `https://<your-app>/mcp/<private-token>`.
3. In Claude (claude.ai or Claude Desktop): **Settings → Connectors → Add custom connector**,
   give it a name, paste the URL, and click **Add**.
4. In a new chat, try: *"Add contact Priya Sharma, Head of Eng at Acme, and
   draft a short cold outreach email about our product."*
   Claude calls `add_contact` then `log_outreach`, and the card appears on your
   board within 5 seconds.
5. Edit the drafted message in the board, then drag the card to **Sent**.

Treat the connector URL like a password: anyone who has it can read and add to
your pipeline. If it leaks, click **Generate new link** in the Connect Claude
dialog and update the connector in Claude.

Clients that can send headers can instead use `https://<your-app>/mcp` with
`Authorization: Bearer <private-token>`.

## The 6 MCP tools

- `add_contact(name, email?, company?, role?, notes?)`: start tracking someone.
- `log_outreach(contact_id, text, subject?, channel?)`: save a drafted message (returns its
  `message_id`); moves a `new` contact to `drafted`. Never sends anything.
- `send_message(message_id? | contact_id?)`: email a saved draft (or the contact's latest
  unsent draft). Real via Resend, or simulated. Moves the contact to `sent`.
- `update_stage(contact_id, stage)`: `new | drafted | sent | replied | won | lost`.
- `list_contacts(stage?)`: what's already in the pipeline, with emails and waiting times.
- `list_stale_contacts(days?)`: who hasn't replied in 5+ days, longest-waiting first.

## For the demo video

1. Sign in, open **Connect Claude**, and show the personal link being added in Claude.
2. Ask Claude for the request above and watch it call the tools.
3. Flip to the board (already open in a tab): the card is there, in **Drafted**.
4. Open the card, edit a line of the message, and click **Save changes**.
5. Click **Send for real** (or "Send (simulated)" without a Resend key). The card moves to **Sent**.
6. Ask Claude "who haven't I heard back from?" to show `list_stale_contacts` and a drafted follow-up.
   Point out this is the part Claude can't do on its own: stay live, hold the data, and let a
   human act on it.
