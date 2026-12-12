// mailer.js — delivers a reviewed message by email.
//
// With RESEND_API_KEY set, emails go out through Resend (https://resend.com).
// Without it, sends are simulated: nothing leaves the server, the message is
// marked "simulated", and the demo keeps working end to end.
//
// Environment:
//   RESEND_API_KEY   your Resend API key (re_...)
//   EMAIL_FROM       sender address on a domain you verified in Resend,
//                    e.g. "outreach@yourdomain.com". Defaults to Resend's test
//                    sender, which can only deliver to your own Resend account email.
//   MAX_SENDS_PER_DAY  per-user safety cap (default 100)

const DEFAULT_FROM = "onboarding@resend.dev";
const MAX_SENDS_PER_DAY = Number(process.env.MAX_SENDS_PER_DAY) || 100;

function emailMode() {
  return process.env.RESEND_API_KEY ? "resend" : "simulated";
}

// "Jane Doe <outreach@x.com>" — the user's name on the platform's verified address.
function fromHeader(user) {
  const configured = (process.env.EMAIL_FROM || DEFAULT_FROM).trim();
  if (configured.includes("<")) return configured;
  const name = String(user.name || "").replace(/[<>"\r\n]/g, "").trim();
  return name ? `${name} <${configured}>` : configured;
}

function defaultSubject(contact) {
  const first = String(contact.name || "").trim().split(/\s+/)[0];
  return first ? `Quick note for ${first}` : "Quick note";
}

async function sendViaResend({ from, to, replyTo, subject, text, html }) {
  const res = await fetch("https://api.resend.com/emails", {
    method: "POST",
    headers: {
      Authorization: `Bearer ${process.env.RESEND_API_KEY}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify({ from, to: [to], ...(replyTo ? { reply_to: replyTo } : {}), subject, text, ...(html ? { html } : {}) }),
    signal: AbortSignal.timeout(15000),
  });
  const body = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(body.message || body.error || `Resend returned HTTP ${res.status}`);
  return body.id;
}

// Sends one message. `data` is db.forUser(user.id); `user` is the account owner
// (their name goes in From, their email in Reply-To so replies reach them).
// Returns { contact, status, mode, to, subject }.
async function deliverMessage(data, user, messageId) {
  const msg = data.getMessage(messageId);
  const contact = msg.contact;

  if (["sent", "simulated", "manual"].includes(msg.send_status)) {
    throw new Error(`Message #${msg.id} was already sent on ${msg.sent_at} UTC`);
  }
  if (msg.channel !== "email") {
    throw new Error(`Message #${msg.id} is a ${msg.channel} message. Only email messages can be sent from the app; mark it as sent once you've posted it.`);
  }
  if (emailMode() === "resend" && !user.email_verified_at) {
    throw new Error("Verify your own email address before sending email from the app. Check your inbox, or resend the link from the banner on your board.");
  }
  if (!contact.email) {
    throw new Error(`${contact.name} has no email address yet. Add one to the contact first.`);
  }
  if (data.sendsInLastDay() >= MAX_SENDS_PER_DAY) {
    throw new Error(`Daily send limit reached (${MAX_SENDS_PER_DAY}). Try again tomorrow.`);
  }

  const subject = msg.subject || defaultSubject(contact);
  const mode = emailMode();

  if (mode === "simulated") {
    console.log(`[mailer] SIMULATED send — message #${msg.id} to ${contact.email}: "${subject}" (set RESEND_API_KEY to send for real)`);
    const updated = data.recordSend({ message_id: msg.id, status: "simulated", provider_id: `sim_${Date.now()}`, subject });
    return { contact: updated, status: "simulated", mode, to: contact.email, subject };
  }

  try {
    const id = await sendViaResend({ from: fromHeader(user), to: contact.email, replyTo: user.email, subject, text: msg.text });
    const updated = data.recordSend({ message_id: msg.id, status: "sent", provider_id: id, subject });
    return { contact: updated, status: "sent", mode, to: contact.email, subject };
  } catch (err) {
    data.recordSend({ message_id: msg.id, status: "failed", error: err.message, subject });
    throw new Error(`Email to ${contact.email} failed: ${err.message}`);
  }
}

// ---------- account emails (verification, password reset) ----------
const esc = (s) => String(s).replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]);

function systemFrom() {
  const configured = (process.env.EMAIL_FROM || DEFAULT_FROM).trim();
  const address = configured.includes("<") ? configured.slice(configured.indexOf("<") + 1, configured.indexOf(">")) : configured;
  return `Outreach Pipeline <${address}>`;
}

function layout({ heading, intro, button, url, outro }) {
  const text = `${heading}

${intro}

${button}: ${url}

${outro}

— Outreach Pipeline`;
  const html = `<!DOCTYPE html><html><body style="margin:0;background:#f6f7f9;font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,Helvetica,Arial,sans-serif;color:#0f172a">
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="background:#f6f7f9;padding:32px 12px"><tr><td align="center">
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="max-width:520px;background:#ffffff;border:1px solid #e5e7eb;border-radius:14px">
<tr><td style="padding:28px 32px 0"><table role="presentation" cellpadding="0" cellspacing="0"><tr>
<td style="width:32px;height:32px;background:#4f46e5;border-radius:8px;color:#fff;font-weight:700;text-align:center;font-size:16px">&#8599;</td>
<td style="padding-left:10px;font-weight:700;font-size:15px">Outreach Pipeline</td></tr></table></td></tr>
<tr><td style="padding:24px 32px 8px"><h1 style="margin:0 0 12px;font-size:22px;letter-spacing:-0.02em">${esc(heading)}</h1>
<p style="margin:0;font-size:15px;line-height:1.6;color:#334155">${esc(intro)}</p></td></tr>
<tr><td style="padding:20px 32px"><a href="${esc(url)}" style="display:inline-block;background:#4f46e5;color:#ffffff;text-decoration:none;font-weight:600;font-size:15px;padding:12px 22px;border-radius:10px">${esc(button)}</a></td></tr>
<tr><td style="padding:0 32px 8px"><p style="margin:0;font-size:13px;line-height:1.6;color:#64748b">${esc(outro)}</p></td></tr>
<tr><td style="padding:16px 32px 28px"><p style="margin:0;font-size:12px;line-height:1.6;color:#94a3b8">Button not working? Paste this link into your browser:<br><a href="${esc(url)}" style="color:#4f46e5;word-break:break-all">${esc(url)}</a></p></td></tr>
</table></td></tr></table></body></html>`;
  return { text, html };
}

const TEMPLATES = {
  verify: (user, url) => ({
    subject: "Confirm your email for Outreach Pipeline",
    ...layout({
      heading: `Confirm your email, ${String(user.name || "").split(" ")[0] || "there"}`,
      intro: "Thanks for signing up. Confirm this is your email address so you can send outreach from the app and recover your account if you ever forget your password.",
      button: "Confirm email address",
      url,
      outro: "This link expires in 3 days. If you didn't create an account, you can ignore this email.",
    }),
  }),
  reset: (user, url) => ({
    subject: "Reset your Outreach Pipeline password",
    ...layout({
      heading: "Reset your password",
      intro: `We received a request to reset the password for ${user.email}. Click below to choose a new one.`,
      button: "Choose a new password",
      url,
      outro: "This link expires in 1 hour and can only be used once. If you didn't ask for this, ignore this email: your password won't change.",
    }),
  }),
};

// Sends a verification or reset email. Returns "sent" or "simulated".
// In simulated mode the link is printed to the server log instead.
async function sendAccountEmail(kind, user, url) {
  const { subject, text, html } = TEMPLATES[kind](user, url);
  if (emailMode() === "simulated") {
    console.log(`[mailer] SIMULATED ${kind} email to ${user.email}: ${url}`);
    return "simulated";
  }
  await sendViaResend({ from: systemFrom(), to: user.email, subject, text, html });
  return "sent";
}

module.exports = { deliverMessage, emailMode, sendAccountEmail };
