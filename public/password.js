// Forgot password (/forgot) and choose a new password (/reset?token=...).

const $ = (id) => document.getElementById(id);
const views = ["forgotView", "sentView", "resetView", "expiredView"];
function show(id) {
  views.forEach((v) => ($(v).hidden = v !== id));
  const first = $(id).querySelector("input");
  if (first) first.focus();
}
function setError(el, msg) { el.textContent = msg; el.hidden = !msg; }

async function post(url, body) {
  const res = await fetch(url, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.error || "Something went wrong. Please try again.");
  return data;
}

// ---------- /forgot ----------
$("forgotForm").addEventListener("submit", async (e) => {
  e.preventDefault();
  const email = $("forgotEmail").value.trim();
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) return setError($("forgotError"), "Enter a valid email address.");
  const btn = $("forgotBtn");
  btn.disabled = true; btn.textContent = "Sending…";
  try {
    const data = await post("/api/auth/forgot", { email });
    if (data.unavailable) {
      setError($("forgotError"), "Password reset by email isn't available on this site yet. Please contact the site owner to regain access.");
      return;
    }
    $("sentTo").textContent = email;
    $("devNote").hidden = !data.dev_link;
    if (data.dev_link) { $("devLink").href = data.dev_link; $("devLink").textContent = data.dev_link; }
    show("sentView");
  } catch (err) {
    setError($("forgotError"), err.message);
  } finally {
    btn.disabled = false; btn.textContent = "Send reset link";
  }
});
$("tryAgain").addEventListener("click", (e) => { e.preventDefault(); setError($("forgotError"), ""); show("forgotView"); });

// ---------- /reset ----------
const token = new URLSearchParams(location.search).get("token") || "";

function strength(pw) {
  let s = 0;
  if (pw.length >= 8) s++;
  if (pw.length >= 12) s++;
  if (/[A-Z]/.test(pw) && /[a-z]/.test(pw)) s++;
  if (/\d/.test(pw) && /[^A-Za-z0-9]/.test(pw)) s++;
  return pw.length < 8 ? Math.min(s, 1) : Math.max(s, 1);
}
$("newPassword").addEventListener("input", () => {
  const pw = $("newPassword").value;
  const s = pw ? strength(pw) : 0;
  $("pwMeter").dataset.level = String(s);
  $("pwLabel").textContent = pw ? (pw.length < 8 ? "Too short" : ["", "Weak", "Okay", "Good", "Strong"][s]) : "";
});
$("reveal").addEventListener("click", () => {
  const showPw = $("newPassword").type === "password";
  for (const id of ["newPassword", "confirmPassword"]) $(id).type = showPw ? "text" : "password";
  $("reveal").textContent = showPw ? "Hide" : "Show";
});

$("resetForm").addEventListener("submit", async (e) => {
  e.preventDefault();
  const password = $("newPassword").value;
  if (password.length < 8) return setError($("resetError"), "Password must be at least 8 characters.");
  if (password !== $("confirmPassword").value) return setError($("resetError"), "The two passwords don't match.");
  const btn = $("resetBtn");
  btn.disabled = true; btn.textContent = "Updating…";
  try {
    await post("/api/auth/reset", { token, password });
    location.replace("/app?password_reset=1");
  } catch (err) {
    setError($("resetError"), err.message);
    btn.disabled = false; btn.textContent = "Update password & sign in";
  }
});

// ---------- route ----------
if (location.pathname === "/reset") {
  document.title = "Choose a new password · Outreach Pipeline";
  history.replaceState(null, "", "/reset"); // keep the token out of the address bar & history
  fetch(`/api/auth/reset/check?token=${encodeURIComponent(token)}`)
    .then((r) => (r.ok ? r.json() : Promise.reject()))
    .then((d) => { $("resetEmail").textContent = d.email; show("resetView"); })
    .catch(() => show("expiredView"));
} else {
  document.title = "Forgot password · Outreach Pipeline";
  show("forgotView");
}
