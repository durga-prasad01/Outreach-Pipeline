// Sign in / create account. Email+password via /api/auth/*, or Google/GitHub via /auth/<provider>.

const $ = (id) => document.getElementById(id);
const els = {
  form: $("authForm"), title: $("authTitle"), sub: $("authSub"),
  nameField: $("nameField"), name: $("name"), email: $("email"), password: $("password"),
  error: $("formError"), submit: $("submitBtn"), switcher: $("authSwitch"), reveal: $("reveal"),
  social: $("social"), google: $("googleBtn"), github: $("githubBtn"),
  meter: $("pwMeter"), meterLabel: $("pwLabel"),
  forgot: $("forgotLink"), success: $("formSuccess"),
};
let resetAvailable = true;
let mode = location.pathname === "/signup" || location.hash === "#signup" ? "signup" : "login";

function setMode(next, { focus = true } = {}) {
  mode = next;
  const signup = mode === "signup";
  document.title = `${signup ? "Create account" : "Sign in"} · Outreach Pipeline`;
  els.title.textContent = signup ? "Create your account" : "Welcome back";
  els.sub.textContent = signup ? "Start tracking your outreach in under a minute." : "Sign in to pick up where you left off.";
  els.nameField.hidden = !signup;
  els.meter.hidden = !signup;
  els.forgot.hidden = signup || !resetAvailable;
  els.password.autocomplete = signup ? "new-password" : "current-password";
  els.password.placeholder = signup ? "At least 8 characters" : "Enter your password";
  els.submit.textContent = signup ? "Create account" : "Sign in";
  els.switcher.innerHTML = signup
    ? 'Already have an account? <a href="/login" data-mode="login">Sign in</a>'
    : 'New to Outreach Pipeline? <a href="/signup" data-mode="signup">Create an account</a>';
  for (const a of [els.google, els.github]) {
    a.querySelector("span").textContent = `${signup ? "Sign up" : "Continue"} with ${a.id === "googleBtn" ? "Google" : "GitHub"}`;
  }
  history.replaceState(null, "", signup ? "/signup" : "/login");
  showError("");
  updateMeter();
  if (focus) (signup ? els.name : els.email).focus();
}

function showError(msg) {
  els.error.textContent = msg;
  els.error.hidden = !msg;
}

function strength(pw) {
  let score = 0;
  if (pw.length >= 8) score++;
  if (pw.length >= 12) score++;
  if (/[A-Z]/.test(pw) && /[a-z]/.test(pw)) score++;
  if (/\d/.test(pw) && /[^A-Za-z0-9]/.test(pw)) score++;
  return pw.length < 8 ? Math.min(score, 1) : Math.max(score, 1);
}
function updateMeter() {
  const pw = els.password.value;
  const s = pw ? strength(pw) : 0;
  els.meter.dataset.level = String(s);
  els.meterLabel.textContent = pw ? (pw.length < 8 ? "Too short" : ["", "Weak", "Okay", "Good", "Strong"][s]) : "";
}

// Show only the providers this server has configured.
fetch("/api/auth/providers")
  .then((r) => (r.ok ? r.json() : {}))
  .then((p) => {
    els.google.hidden = !p.google;
    els.github.hidden = !p.github;
    els.social.hidden = !(p.google || p.github);
    resetAvailable = p.password_reset !== false;
    els.forgot.hidden = mode === "signup" || !resetAvailable;
  })
  .catch(() => {});

els.switcher.addEventListener("click", (e) => {
  const link = e.target.closest("[data-mode]");
  if (!link) return;
  e.preventDefault();
  setMode(link.dataset.mode);
});
els.reveal.addEventListener("click", () => {
  const show = els.password.type === "password";
  els.password.type = show ? "text" : "password";
  els.reveal.textContent = show ? "Hide" : "Show";
  els.reveal.setAttribute("aria-label", show ? "Hide password" : "Show password");
});
els.password.addEventListener("input", updateMeter);
[els.google, els.github].forEach((a) => a.addEventListener("click", () => a.classList.add("loading")));

els.form.addEventListener("submit", async (e) => {
  e.preventDefault();
  const body = { email: els.email.value.trim(), password: els.password.value };
  if (mode === "signup") body.name = els.name.value.trim();

  if (mode === "signup" && !body.name) return showError("Please enter your name."), els.name.focus();
  if (!body.email) return showError("Please enter your email."), els.email.focus();
  if (!body.password) return showError("Please enter your password."), els.password.focus();
  if (mode === "signup" && body.password.length < 8) return showError("Password must be at least 8 characters."), els.password.focus();

  els.submit.disabled = true;
  els.submit.classList.add("loading");
  els.submit.textContent = mode === "signup" ? "Creating your account…" : "Signing in…";
  try {
    const res = await fetch(`/api/auth/${mode === "signup" ? "signup" : "login"}`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(data.error || "Something went wrong. Please try again.");
    if (data.verification) sessionStorage.setItem("op_verification", JSON.stringify(data.verification));
    location.replace(mode === "signup" ? "/app?welcome=1" : "/app");
  } catch (err) {
    showError(err.message);
    els.submit.disabled = false;
    els.submit.classList.remove("loading");
    els.submit.textContent = mode === "signup" ? "Create account" : "Sign in";
  }
});

const params = new URLSearchParams(location.search);
setMode(mode, { focus: false });
if (params.get("error")) showError(params.get("error"));
if (params.has("verified")) {
  els.success.textContent = "Your email is confirmed. Sign in to continue.";
  els.success.hidden = false;
}
(mode === "signup" ? els.name : els.email).focus();
