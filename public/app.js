// Outreach Pipeline — board UI. Plain JS, no build step, no AI calls.
// Talks only to the REST API in server.js. Claude writes into the same
// database over MCP; the board polls so new cards appear on their own.

const STAGES = ["new", "drafted", "sent", "replied", "won", "lost"];
const STAGE_META = {
  new:     { label: "New",     color: "var(--new)",     hint: "Added, nothing drafted yet" },
  drafted: { label: "Drafted", color: "var(--drafted)", hint: "Message ready for review" },
  sent:    { label: "Sent",    color: "var(--sent)",    hint: "Waiting on a reply" },
  replied: { label: "Replied", color: "var(--replied)", hint: "Conversation in progress" },
  won:     { label: "Won",     color: "var(--won)",     hint: "Closed successfully" },
  lost:    { label: "Lost",    color: "var(--lost)",    hint: "Not moving forward" },
};
const POLL_MS = 5000;
const AVATAR_COLORS = ["#4f46e5", "#0891b2", "#059669", "#d97706", "#db2777", "#7c3aed", "#2563eb", "#dc2626", "#0d9488", "#9333ea"];

const ICONS = {
  check: '<svg viewBox="0 0 24 24"><path d="M5 12l5 5 9-11"/></svg>',
  alert: '<svg viewBox="0 0 24 24"><circle cx="12" cy="12" r="9"/><path d="M12 8v5M12 16h.01"/></svg>',
  close: '<svg viewBox="0 0 24 24"><path d="M6 6l12 12M18 6L6 18"/></svg>',
  copy: '<svg viewBox="0 0 24 24"><rect x="9" y="9" width="11" height="11" rx="2"/><path d="M5 15V5a2 2 0 0 1 2-2h8"/></svg>',
  msg: '<svg viewBox="0 0 24 24"><path d="M21 12a8 8 0 0 1-11.6 7.1L4 20l1-4.6A8 8 0 1 1 21 12z"/></svg>',
  trash: '<svg viewBox="0 0 24 24"><path d="M4 7h16M10 11v6M14 11v6M6 7l1 13h10l1-13M9 7V4h6v3"/></svg>',
  plus: '<svg viewBox="0 0 24 24"><path d="M12 5v14M5 12h14"/></svg>',
  spark: '<svg viewBox="0 0 24 24"><path d="M12 3l1.8 5.2L19 10l-5.2 1.8L12 17l-1.8-5.2L5 10l5.2-1.8z"/><path d="M19 16l.8 2.2L22 19l-2.2.8L19 22l-.8-2.2L16 19l2.2-.8z"/></svg>',
  link: '<svg viewBox="0 0 24 24"><path d="M10 14a4 4 0 0 0 5.66 0l3-3a4 4 0 0 0-5.66-5.66l-1 1"/><path d="M14 10a4 4 0 0 0-5.66 0l-3 3a4 4 0 0 0 5.66 5.66l1-1"/></svg>',
  users: '<svg viewBox="0 0 24 24"><circle cx="9" cy="8" r="3.5"/><path d="M2.5 20a6.5 6.5 0 0 1 13 0"/><path d="M16 4.5a3.5 3.5 0 0 1 0 7M21.5 20a6.5 6.5 0 0 0-4-6"/></svg>',
  send: '<svg viewBox="0 0 24 24"><path d="M22 2L11 13"/><path d="M22 2l-7 20-4-9-9-4z"/></svg>',
  reply: '<svg viewBox="0 0 24 24"><path d="M9 14L4 9l5-5"/><path d="M20 20v-7a4 4 0 0 0-4-4H4"/></svg>',
  clock: '<svg viewBox="0 0 24 24"><circle cx="12" cy="12" r="9"/><path d="M12 7v5l3 2"/></svg>',
  mail: '<svg viewBox="0 0 24 24"><rect x="3" y="5" width="18" height="14" rx="2"/><path d="M3 7l9 6 9-6"/></svg>',
  chev: '<svg viewBox="0 0 24 24"><path d="M6 9l6 6 6-6"/></svg>',
  logout: '<svg viewBox="0 0 24 24"><path d="M9 21H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h4M16 17l5-5-5-5M21 12H9"/></svg>',
  refresh: '<svg viewBox="0 0 24 24"><path d="M21 12a9 9 0 1 1-2.6-6.4L21 8M21 3v5h-5"/></svg>',
  trophy: '<svg viewBox="0 0 24 24"><path d="M8 21h8M12 17v4M7 4h10v5a5 5 0 0 1-10 0z"/><path d="M17 5h3v2a3 3 0 0 1-3 3M7 5H4v2a3 3 0 0 0 3 3"/></svg>',
};

const state = {
  contacts: [],
  signature: "",
  query: "",
  selectedId: null,
  drawerBusy: false, // true while the user has unsaved input in the drawer
  loaded: false,
  user: null,
  mcpUrl: "",
  emailMode: "simulated",
  filter: "all", // "all" | "followup"
};

const $ = (sel, root = document) => root.querySelector(sel);
const boardEl = $("#board");
const statsEl = $("#stats");
const toolbarEl = $("#toolbar");
const drawerEl = $("#drawer");
const scrimEl = $("#scrim");
const modalBackdrop = $("#modalBackdrop");
const modalEl = $("#modal");

// ---------- tiny DOM helper (always uses textContent for data → no XSS) ----------
function h(tag, attrs = {}, ...children) {
  const el = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs || {})) {
    if (v == null || v === false) continue;
    if (k === "class") el.className = v;
    else if (k === "style") el.style.cssText = v;
    else if (k === "html") el.innerHTML = v; // only ever used with static ICONS
    else if (k.startsWith("on")) el.addEventListener(k.slice(2).toLowerCase(), v);
    else if (k in el && typeof v !== "string") el[k] = v;
    else el.setAttribute(k, v === true ? "" : v);
  }
  for (const c of children.flat()) {
    if (c == null || c === false) continue;
    el.appendChild(typeof c === "string" || typeof c === "number" ? document.createTextNode(String(c)) : c);
  }
  return el;
}
const icon = (name) => h("span", { html: ICONS[name], style: "display:inline-flex" });

// ---------- helpers ----------
function parseDate(s) {
  if (!s) return null;
  // SQLite datetime('now') is UTC without a zone marker
  return new Date(s.includes("T") ? s : s.replace(" ", "T") + "Z");
}
function timeAgo(s) {
  const d = parseDate(s);
  if (!d) return "";
  const sec = Math.round((Date.now() - d.getTime()) / 1000);
  if (sec < 45) return "just now";
  const min = Math.round(sec / 60);
  if (min < 60) return `${min}m ago`;
  const hr = Math.round(min / 60);
  if (hr < 24) return `${hr}h ago`;
  const day = Math.round(hr / 24);
  if (day < 7) return `${day}d ago`;
  return d.toLocaleDateString(undefined, { month: "short", day: "numeric" });
}
function fullDate(s) {
  const d = parseDate(s);
  return d ? d.toLocaleString(undefined, { month: "short", day: "numeric", year: "numeric", hour: "numeric", minute: "2-digit" }) : "";
}
function initials(name = "") {
  const parts = name.trim().split(/\s+/).filter(Boolean);
  return ((parts[0]?.[0] || "?") + (parts.length > 1 ? parts[parts.length - 1][0] : "")).toUpperCase();
}
function avatarColor(name = "") {
  let hash = 0;
  for (const ch of name) hash = (hash * 31 + ch.charCodeAt(0)) >>> 0;
  return AVATAR_COLORS[hash % AVATAR_COLORS.length];
}
function avatar(name, size = "", url = "") {
  if (url && /^https:\/\//.test(url)) {
    return h("img", { class: `avatar ${size}`, src: url, alt: "", referrerpolicy: "no-referrer", "aria-hidden": "true" });
  }
  return h("div", { class: `avatar ${size}`, style: `background:${avatarColor(name)}`, "aria-hidden": "true" }, initials(name));
}
function lastActivity(c) {
  const times = [c.created_at, c.stage_updated_at, ...c.messages.flatMap((m) => [m.created_at, m.sent_at])].filter(Boolean);
  return times.sort((x, y) => parseDate(y) - parseDate(x))[0];
}
function subline(c) {
  return [c.role, c.company].filter(Boolean).join(" · ");
}

async function api(path, options = {}) {
  const res = await fetch(path, {
    headers: { "Content-Type": "application/json" },
    ...options,
    body: options.body ? JSON.stringify(options.body) : undefined,
  });
  if (res.status === 401) {
    location.replace("/login");
    throw new Error("Please sign in");
  }
  if (!res.ok) {
    let msg = `Request failed (${res.status})`;
    try { msg = (await res.json()).error || msg; } catch {}
    throw new Error(msg);
  }
  return res.status === 204 ? null : res.json();
}

function toast(text, type = "ok") {
  const el = h("div", { class: `toast ${type === "error" ? "error" : ""}` }, icon(type === "error" ? "alert" : "check"), text);
  $("#toasts").appendChild(el);
  setTimeout(() => { el.classList.add("leaving"); setTimeout(() => el.remove(), 220); }, 2600);
}

async function copyText(text, label = "Copied to clipboard") {
  try {
    await navigator.clipboard.writeText(text);
  } catch {
    const ta = h("textarea", { style: "position:fixed;opacity:0" });
    ta.value = text;
    document.body.appendChild(ta);
    ta.select();
    document.execCommand("copy");
    ta.remove();
  }
  toast(label);
}

// ---------- data loading ----------
async function load({ force = false } = {}) {
  let contacts;
  try {
    contacts = await api("/api/contacts");
    setLive(true);
  } catch {
    setLive(false);
    return;
  }
  const signature = JSON.stringify(contacts);
  if (!force && signature === state.signature) return;
  state.signature = signature;
  state.contacts = contacts;
  state.loaded = true;
  render();
}

function setLive(ok) {
  $("#liveStatus").classList.toggle("offline", !ok);
  $("#liveText").textContent = ok ? "Live" : "Offline";
}

function render() {
  renderStats();
  renderBoard();
  if (state.selectedId != null) {
    const c = state.contacts.find((x) => x.id === state.selectedId);
    if (!c) closeDrawer();
    else if (!state.drawerBusy) renderDrawer(c);
  }
}

// ---------- stats ----------
const SENT_STATUSES = ["sent", "simulated", "manual"];
const isSent = (m) => SENT_STATUSES.includes(m.send_status);

function renderStats() {
  const cs = state.contacts;
  const by = Object.fromEntries(STAGES.map((s) => [s, cs.filter((c) => c.stage === s).length]));
  const contacted = by.sent + by.replied + by.won + by.lost;
  const replied = by.replied + by.won;
  const closed = by.won + by.lost;
  const all = cs.flatMap((c) => c.messages);
  const sent = all.filter(isSent).length;
  const drafts = all.length - sent;
  const pct = (a, b) => (b ? `${Math.round((a / b) * 100)}%` : "—");

  const bar = h("div", { class: "stat-bar", title: STAGES.map((s) => `${STAGE_META[s].label}: ${by[s]}`).join("  ·  ") },
    cs.length
      ? STAGES.filter((s) => by[s]).map((s) => h("span", { style: `width:${(by[s] / cs.length) * 100}%;background:${STAGE_META[s].color}` }))
      : []
  );

  statsEl.replaceChildren(
    stat("users", "Contacts", cs.length, `${by.new + by.drafted} not yet contacted`, bar),
    stat("send", "Messages", all.length, `${sent} sent · ${drafts} draft${drafts === 1 ? "" : "s"}`),
    stat("reply", "Reply rate", pct(replied, contacted), contacted ? `${replied} of ${contacted} contacted` : "No outreach sent yet"),
    stat("trophy", "Win rate", pct(by.won, closed), closed ? `${by.won} won · ${by.lost} lost` : "No closed deals yet"),
  );
  renderToolbar();
}
function stat(ic, label, value, hint, extra) {
  return h("div", { class: "stat" },
    h("div", { class: "stat-label" }, icon(ic), label),
    h("div", { class: "stat-value" }, String(value)),
    h("div", { class: "stat-hint" }, hint),
    extra || null,
  );
}

// ---------- toolbar: filter + email mode ----------
function renderToolbar() {
  const staleCount = state.contacts.filter((c) => c.stale).length;
  if (state.filter === "followup" && staleCount === 0) state.filter = "all";
  const seg = (key, label, count, extraClass = "") =>
    h("button", {
        class: `seg ${state.filter === key ? "active" : ""} ${extraClass}`,
        "aria-pressed": String(state.filter === key),
        onclick: () => { state.filter = key; renderToolbar(); renderBoard(); },
      },
      label, count != null ? h("span", { class: "seg-count" }, String(count)) : null,
    );
  const real = state.emailMode === "resend";
  toolbarEl.replaceChildren(
    h("div", { class: "segmented", role: "group", "aria-label": "Filter contacts" },
      seg("all", "All contacts", state.contacts.length),
      seg("followup", "Needs follow-up", staleCount, staleCount ? "has-alert" : ""),
    ),
    h("span", {
        class: `mode-pill ${real ? "real" : "sim"}`,
        title: real
          ? "Emails are delivered through Resend."
          : "No email provider is configured (RESEND_API_KEY). Sends are simulated and logged, nothing is delivered.",
      },
      h("span", { class: "mode-dot" }), real ? "Email: live via Resend" : "Email: simulated mode",
    ),
  );
}

// ---------- board ----------
function matchesQuery(c) {
  if (state.filter === "followup" && !c.stale) return false;
  const q = state.query.trim().toLowerCase();
  if (!q) return true;
  return [c.name, c.email, c.company, c.role, c.notes].some((v) => (v || "").toLowerCase().includes(q));
}

function renderBoard() {
  const empty = state.loaded && state.contacts.length === 0;
  boardEl.classList.toggle("is-empty", empty);
  if (empty) {
    boardEl.replaceChildren(emptyBoard());
    return;
  }
  const visible = state.contacts.filter(matchesQuery);
  const columns = STAGES.map((stage) => {
    const items = visible
      .filter((c) => c.stage === stage)
      .sort((a, b) => (b.stale - a.stale) || (parseDate(lastActivity(b)) - parseDate(lastActivity(a))));
    const col = h("section", { class: "column", "data-stage": stage },
      h("div", { class: "column-head", title: STAGE_META[stage].hint },
        h("span", { class: "dot", style: `background:${STAGE_META[stage].color}` }),
        STAGE_META[stage].label,
        h("span", { class: "count" }, String(items.length)),
      ),
      items.length
        ? items.map(renderCard)
        : h("div", { class: "column-empty" }, state.query || state.filter !== "all" ? "No matches" : "Drop a contact here"),
    );
    wireDropZone(col, stage);
    return col;
  });
  boardEl.replaceChildren(...columns);
}

function staleLabel(c) {
  return `No reply in ${c.days_waiting} day${c.days_waiting === 1 ? "" : "s"}`;
}

function renderCard(c) {
  const last = c.messages[c.messages.length - 1];
  const stop = (e) => e.stopPropagation();
  const stageSelect = h("select", {
      class: "card-stage",
      "aria-label": `Stage for ${c.name}`,
      style: `--stage-color:${STAGE_META[c.stage].color}`,
      onclick: stop, onmousedown: stop, onkeydown: stop,
      onchange: (e) => setStage(c, e.target.value),
    },
    STAGES.map((s) => h("option", { value: s, selected: s === c.stage }, STAGE_META[s].label)),
  );
  const card = h("article", {
      class: `card ${c.id === state.selectedId ? "selected" : ""} ${c.stale ? "is-stale" : ""}`,
      style: `--stage-color:${STAGE_META[c.stage].color}`,
      draggable: "true",
      tabindex: "0",
      "data-id": c.id,
      onclick: () => openDrawer(c.id),
      onkeydown: (e) => { if (e.key === "Enter" || e.key === " ") { e.preventDefault(); openDrawer(c.id); } },
    },
    h("div", { class: "card-top" },
      avatar(c.name),
      h("div", { class: "card-id" },
        h("div", { class: "card-name" }, c.name),
        subline(c) ? h("div", { class: "card-meta" }, subline(c)) : null,
      ),
    ),
    c.stale ? h("div", { class: "stale-badge", title: `Sent ${fullDate(c.waiting_since)}. Time to follow up.` }, icon("clock"), staleLabel(c)) : null,
    last
      ? h("div", { class: "card-preview" },
          last.subject ? h("div", { class: "preview-subject" }, last.subject) : null,
          h("span", { class: "clamp" }, last.text))
      : h("div", { class: "card-preview muted" }, h("span", { class: "clamp" }, c.notes || "No message drafted yet")),
    h("div", { class: "card-foot" },
      stageSelect,
      h("span", { class: "msgs", title: `${c.messages.length} message(s)` }, icon("msg"), String(c.messages.length)),
      h("span", { class: "time", title: fullDate(lastActivity(c)) }, timeAgo(lastActivity(c))),
    ),
  );
  card.addEventListener("dragstart", (e) => {
    e.dataTransfer.setData("text/plain", String(c.id));
    e.dataTransfer.effectAllowed = "move";
    requestAnimationFrame(() => card.classList.add("dragging"));
  });
  card.addEventListener("dragend", () => card.classList.remove("dragging"));
  return card;
}

function wireDropZone(col, stage) {
  col.addEventListener("dragover", (e) => { e.preventDefault(); col.classList.add("drag-over"); });
  col.addEventListener("dragleave", (e) => { if (!col.contains(e.relatedTarget)) col.classList.remove("drag-over"); });
  col.addEventListener("drop", (e) => {
    e.preventDefault();
    col.classList.remove("drag-over");
    const id = Number(e.dataTransfer.getData("text/plain"));
    const c = state.contacts.find((x) => x.id === id);
    if (c && c.stage !== stage) setStage(c, stage);
  });
}

function emptyBoard() {
  return h("div", { class: "board-empty" },
    h("div", { class: "empty-icon", html: ICONS.spark }),
    h("h3", {}, "Your pipeline is empty"),
    h("p", {}, "Connect Claude and ask it to add a contact and draft a message. The card shows up here on its own, ready for you to review, edit and send."),
    h("div", { class: "prompt" }, "“Add Rahul, VP Sales at Zenith, email rahul@zenith.com, and draft a short cold email about our product.”"),
    h("div", { class: "actions" },
      h("button", { class: "btn btn-primary", onclick: openConnectModal, html: ICONS.link + "Connect Claude" }),
      h("button", { class: "btn btn-ghost", onclick: openAddContactModal, html: ICONS.plus + "Add contact manually" }),
    ),
  );
}

// ---------- mutations ----------
async function setStage(c, stage) {
  try {
    await api(`/api/contacts/${c.id}/stage`, { method: "PATCH", body: { stage } });
    toast(`${c.name} moved to ${STAGE_META[stage].label}`);
    await load({ force: true });
  } catch (err) { toast(err.message, "error"); }
}

// ---------- drawer ----------
function openDrawer(id) {
  state.selectedId = id;
  state.drawerBusy = false;
  const c = state.contacts.find((x) => x.id === id);
  if (!c) return;
  renderDrawer(c);
  scrimEl.hidden = false;
  drawerEl.setAttribute("aria-hidden", "false");
  requestAnimationFrame(() => drawerEl.classList.add("open"));
  renderBoard();
}

function closeDrawer({ force = false } = {}) {
  if (state.selectedId == null) return;
  if (!force && state.drawerBusy && !confirm("You have unsaved changes. Discard them?")) return;
  state.selectedId = null;
  state.drawerBusy = false;
  drawerEl.classList.remove("open");
  drawerEl.setAttribute("aria-hidden", "true");
  scrimEl.hidden = true;
  renderBoard();
}

function markBusy() { state.drawerBusy = true; }

function autosize(ta) {
  ta.style.height = "auto";
  ta.style.height = ta.scrollHeight + 2 + "px";
}

function renderDrawer(c) {
  const scrollTop = $(".drawer-body", drawerEl)?.scrollTop || 0;
  state.drawerBusy = false;

  // Stage picker
  const picker = h("div", { class: "stage-picker", role: "radiogroup", "aria-label": "Pipeline stage" },
    STAGES.map((s) => h("button", {
        class: `stage-opt ${c.stage === s ? "active" : ""}`,
        style: `--stage-color:${STAGE_META[s].color}`,
        role: "radio",
        "aria-checked": String(c.stage === s),
        title: STAGE_META[s].hint,
        onclick: () => { if (c.stage !== s) setStage(c, s); },
      },
      h("span", { class: "dot", style: `background:${STAGE_META[s].color}` }),
      STAGE_META[s].label,
    )),
  );

  // Details form
  const f = {
    name: h("input", { class: "input", value: c.name, oninput: markBusy }),
    email: h("input", { class: "input", type: "email", value: c.email || "", placeholder: "name@company.com", oninput: markBusy }),
    company: h("input", { class: "input", value: c.company || "", placeholder: "Company", oninput: markBusy }),
    role: h("input", { class: "input", value: c.role || "", placeholder: "Role or title", oninput: markBusy }),
    notes: h("textarea", { class: "textarea", placeholder: "Context: how you know them, why you're reaching out…", oninput: markBusy }),
  };
  f.notes.value = c.notes || "";
  const details = h("form", {
      id: "detailsForm",
      onsubmit: async (e) => {
        e.preventDefault();
        if (!f.name.value.trim()) { f.name.focus(); return toast("Name is required", "error"); }
        try {
          await api(`/api/contacts/${c.id}`, {
            method: "PATCH",
            body: { name: f.name.value.trim(), email: f.email.value.trim(), company: f.company.value.trim(), role: f.role.value.trim(), notes: f.notes.value.trim() },
          });
          state.drawerBusy = false;
          toast("Contact details saved");
          await load({ force: true });
        } catch (err) { toast(err.message, "error"); }
      },
    },
    h("div", { class: "field-grid" },
      h("div", { class: "field" }, h("label", {}, "Name ", h("span", { class: "req" }, "*")), f.name),
      h("div", { class: "field" }, h("label", {}, "Email"), f.email),
      h("div", { class: "field" }, h("label", {}, "Company"), f.company),
      h("div", { class: "field" }, h("label", {}, "Role"), f.role),
      h("div", { class: "field full" }, h("label", {}, "Notes"), f.notes),
    ),
    h("div", { class: "form-actions" }, h("button", { class: "btn btn-ghost btn-sm", type: "submit" }, "Save details")),
  );

  // Messages (newest first)
  const messages = c.messages.length
    ? c.messages.slice().reverse().map((m, i) => renderMessage(m, c.messages.length - i, c, f.email))
    : [h("div", { class: "empty-note" }, "No messages yet. Ask Claude to draft one, or write your own below.")];

  // Composer
  const composeSubject = h("input", { class: "input", placeholder: "Subject", oninput: markBusy });
  const composeText = h("textarea", { class: "textarea", placeholder: "Write or paste a message…", oninput: markBusy });
  const channel = h("select", {
      class: "select",
      onchange: () => { composeSubject.hidden = channel.value !== "email"; },
    },
    ["email", "linkedin", "sms", "call", "other"].map((ch) => h("option", { value: ch }, ch[0].toUpperCase() + ch.slice(1))),
  );
  const composer = h("div", { class: "composer" },
    composeSubject,
    composeText,
    h("div", { class: "row" },
      channel,
      h("button", {
        class: "btn btn-primary btn-sm",
        html: ICONS.plus + "Save as draft",
        onclick: async () => {
          const text = composeText.value.trim();
          if (!text) { composeText.focus(); return; }
          try {
            await api(`/api/contacts/${c.id}/messages`, {
              method: "POST",
              body: { text, channel: channel.value, subject: channel.value === "email" ? composeSubject.value.trim() : "" },
            });
            state.drawerBusy = false;
            toast("Draft saved");
            await load({ force: true });
          } catch (err) { toast(err.message, "error"); }
        },
      }),
    ),
  );

  const body = h("div", { class: "drawer-body" },
    c.stale
      ? h("div", { class: "stale-banner" }, icon("clock"),
          h("div", {}, h("strong", {}, staleLabel(c)), ` since ${fullDate(c.waiting_since)}. Ask Claude to draft a follow-up, or write one below.`))
      : null,
    h("section", {}, h("h3", { class: "section-title" }, "Stage"), picker),
    h("section", {}, h("h3", { class: "section-title" }, "Messages", h("span", { class: "count" }, String(c.messages.length))), ...messages),
    h("section", {}, h("h3", { class: "section-title" }, "Write a new message"), composer),
    h("section", {}, h("h3", { class: "section-title" }, "Contact details"), details),
  );

  drawerEl.replaceChildren(
    h("div", { class: "drawer-head" },
      avatar(c.name, "lg"),
      h("div", { style: "min-width:0" },
        h("div", { class: "title" }, c.name),
        h("div", { class: "subtitle" }, subline(c) || "No role or company yet"),
        c.email
          ? h("a", { class: "email-link", href: `mailto:${c.email}` }, c.email)
          : h("button", { class: "link-btn", onclick: () => { f.email.scrollIntoView({ behavior: "smooth", block: "center" }); f.email.focus(); } }, "+ Add email address"),
      ),
      h("button", { class: "icon-btn close", "aria-label": "Close", html: ICONS.close, onclick: () => closeDrawer() }),
    ),
    body,
    h("div", { class: "drawer-foot" },
      h("span", { class: "meta" }, `Added ${fullDate(c.created_at)} · ID #${c.id}`),
      h("button", {
        class: "btn btn-danger btn-sm",
        html: ICONS.trash + "Delete",
        onclick: async () => {
          if (!confirm(`Delete ${c.name} and all of their messages? This can't be undone.`)) return;
          try {
            await api(`/api/contacts/${c.id}`, { method: "DELETE" });
            toast(`${c.name} deleted`);
            closeDrawer({ force: true });
            await load({ force: true });
          } catch (err) { toast(err.message, "error"); }
        },
      }),
    ),
  );

  composeSubject.hidden = channel.value !== "email";
  body.scrollTop = scrollTop;
  requestAnimationFrame(() => drawerEl.querySelectorAll(".message-text").forEach(autosize));
}

const STATUS_TEXT = {
  sent: (m) => `Sent by email · ${fullDate(m.sent_at)}`,
  simulated: (m) => `Simulated send · ${fullDate(m.sent_at)}`,
  manual: (m) => `Marked as sent · ${fullDate(m.sent_at)}`,
  failed: (m) => `Send failed: ${m.send_error || "unknown error"}`,
  draft: () => "Draft · not sent yet",
};

function renderMessage(m, number, contact, emailField) {
  const sent = isSent(m);
  const isEmail = m.channel === "email";
  const ta = h("textarea", { class: "message-text", spellcheck: "true", readOnly: sent, "aria-label": `Message ${number}` });
  ta.value = m.text;
  const subject = isEmail
    ? h("input", { class: "message-subject", placeholder: "Subject (optional)", readOnly: sent, value: m.subject || "", "aria-label": "Subject" })
    : null;

  const statusEl = h("span", {
      class: `status status-${m.send_status}`,
      title: m.send_status === "simulated" ? "No email provider was configured, so nothing was delivered." : "",
    },
    (STATUS_TEXT[m.send_status] || STATUS_TEXT.draft)(m),
  );
  const saveBtn = h("button", { class: "btn btn-ghost btn-sm", disabled: true }, "Save edit");
  const revertBtn = h("button", { class: "btn btn-ghost btn-sm", hidden: true }, "Revert");
  const real = state.emailMode === "resend";
  const sendBtn = sent ? null : isEmail
    ? h("button", {
        class: "btn btn-primary btn-sm",
        html: ICONS.send + (m.send_status === "failed" ? "Retry send" : real ? "Send for real" : "Send (simulated)"),
        title: real ? `Email this to ${contact.email || "the contact"} via Resend` : "No email provider configured: the send is logged, not delivered",
      })
    : h("button", { class: "btn btn-primary btn-sm", html: ICONS.check + "Mark as sent", title: `Record that you sent this on ${m.channel}` });

  const wrap = h("div", { class: `message ${sent ? "is-sent" : ""} status-${m.send_status}` },
    h("div", { class: "message-head" },
      h("span", { class: "chip" }, m.channel),
      h("span", { title: fullDate(m.created_at) }, `Message ${number} · drafted ${timeAgo(m.created_at)}`),
      h("span", { class: "spacer" }),
      h("button", {
        class: "btn btn-ghost btn-sm",
        html: ICONS.copy + "Copy",
        onclick: () => copyText((subject && subject.value ? `Subject: ${subject.value}\n\n` : "") + ta.value, "Message copied"),
      }),
    ),
    subject,
    ta,
    h("div", { class: "message-foot" }, statusEl, sent ? null : revertBtn, sent ? null : saveBtn, sendBtn),
  );
  if (sent) return wrap;

  const isDirty = () => ta.value !== m.text || (subject && subject.value !== (m.subject || ""));
  const refresh = () => {
    const dirty = isDirty();
    wrap.classList.toggle("dirty", dirty);
    saveBtn.disabled = !dirty;
    revertBtn.hidden = !dirty;
    statusEl.textContent = dirty ? "Unsaved changes" : (STATUS_TEXT[m.send_status] || STATUS_TEXT.draft)(m);
    state.drawerBusy = drawerEl.querySelector(".message.dirty") != null || dirty;
  };
  const save = async () => {
    await api(`/api/messages/${m.id}`, { method: "PATCH", body: { text: ta.value, subject: subject ? subject.value : undefined } });
    m.text = ta.value;
    if (subject) m.subject = subject.value;
    refresh();
  };

  ta.addEventListener("input", () => { autosize(ta); refresh(); });
  subject?.addEventListener("input", refresh);
  [ta, subject].forEach((el) => el?.addEventListener("keydown", (e) => {
    if ((e.ctrlKey || e.metaKey) && e.key === "s") { e.preventDefault(); if (!saveBtn.disabled) saveBtn.click(); }
  }));
  revertBtn.addEventListener("click", () => {
    ta.value = m.text;
    if (subject) subject.value = m.subject || "";
    autosize(ta);
    refresh();
  });
  saveBtn.addEventListener("click", async () => {
    saveBtn.disabled = true;
    try {
      await save();
      toast("Edit saved");
      await load({ force: true });
    } catch (err) { saveBtn.disabled = false; toast(err.message, "error"); }
  });

  sendBtn.addEventListener("click", async () => {
    if (!isEmail) {
      if (!confirm(`Mark this ${m.channel} message as sent? Use this after you've sent it yourself.`)) return;
      try {
        if (isDirty()) await save();
        await api(`/api/messages/${m.id}/mark-sent`, { method: "POST" });
        state.drawerBusy = false;
        toast("Marked as sent");
        await load({ force: true });
      } catch (err) { toast(err.message, "error"); }
      return;
    }
    if (!contact.email) {
      toast(`Add an email address for ${contact.name} first`, "error");
      emailField.scrollIntoView({ behavior: "smooth", block: "center" });
      emailField.focus();
      return;
    }
    const prompt = real
      ? `Send this email to ${contact.email} now?\n\nIt will be delivered for real and can't be unsent.`
      : `Simulate sending to ${contact.email}?\n\nNo email provider is configured, so nothing is delivered. The send is logged and the contact moves to Sent.`;
    if (!confirm(prompt)) return;
    sendBtn.disabled = true;
    sendBtn.textContent = "Sending…";
    try {
      if (isDirty()) await save();
      const res = await api(`/api/messages/${m.id}/send`, { method: "POST" });
      toast(res.status === "sent" ? `Email sent to ${res.to}` : `Simulated send logged for ${res.to}`);
    } catch (err) {
      toast(err.message, "error");
    }
    state.drawerBusy = false; // edits were saved before sending; show the new status
    await load({ force: true });
  });
  return wrap;
}

// ---------- modals ----------
function openModal(content, focusSel) {
  modalEl.replaceChildren(...content);
  modalBackdrop.hidden = false;
  if (focusSel) requestAnimationFrame(() => $(focusSel, modalEl)?.focus());
}
function closeModal() { modalBackdrop.hidden = true; modalEl.replaceChildren(); }
function modalHead(title, sub) {
  return h("div", { class: "modal-head" },
    h("div", {}, h("h2", {}, title), sub ? h("p", {}, sub) : null),
    h("button", { class: "icon-btn", "aria-label": "Close", html: ICONS.close, onclick: closeModal }),
  );
}

function openAddContactModal() {
  const f = {
    name: h("input", { class: "input", id: "f-name", placeholder: "e.g. Rahul Mehta", required: true }),
    email: h("input", { class: "input", type: "email", placeholder: "e.g. rahul@zenith.com" }),
    company: h("input", { class: "input", placeholder: "e.g. Acme Inc." }),
    role: h("input", { class: "input", placeholder: "e.g. Head of Engineering" }),
    notes: h("textarea", { class: "textarea", placeholder: "Context Claude (or you) can use to personalize the message" }),
  };
  const form = h("form", {
      class: "modal-body",
      onsubmit: async (e) => {
        e.preventDefault();
        const name = f.name.value.trim();
        if (!name) return f.name.focus();
        try {
          const created = await api("/api/contacts", { method: "POST", body: { name, email: f.email.value.trim(), company: f.company.value.trim(), role: f.role.value.trim(), notes: f.notes.value.trim() } });
          closeModal();
          toast(`${created.name} added`);
          await load({ force: true });
          openDrawer(created.id);
        } catch (err) { toast(err.message, "error"); }
      },
    },
    h("div", { class: "field-grid" },
      h("div", { class: "field" }, h("label", { for: "f-name" }, "Name ", h("span", { class: "req" }, "*")), f.name),
      h("div", { class: "field" }, h("label", {}, "Email"), f.email),
      h("div", { class: "field" }, h("label", {}, "Company"), f.company),
      h("div", { class: "field" }, h("label", {}, "Role"), f.role),
      h("div", { class: "field full" }, h("label", {}, "Notes"), f.notes),
    ),
    h("div", { class: "form-actions" },
      h("button", { class: "btn btn-ghost", type: "button", onclick: closeModal }, "Cancel"),
      h("button", { class: "btn btn-primary", type: "submit" }, "Add contact"),
    ),
  );
  openModal([modalHead("Add a contact", "They'll start in the New stage."), form], "#f-name");
}

function openConnectModal() {
  const url = state.mcpUrl;
  const urlInput = h("input", { class: "input", value: url, readOnly: true, onfocus: (e) => e.target.select() });
  const isLocal = /^https?:\/\/(localhost|127\.|\[::1\])/.test(location.origin);
  const tools = [
    ["add_contact", "Start tracking someone"],
    ["log_outreach", "Save a drafted message"],
    ["update_stage", "Move through the pipeline"],
    ["list_contacts", "Check who's already in"],
  ];
  openModal([
    modalHead("Connect Claude", "This is your personal connector link. Anything Claude adds through it goes into your account only."),
    h("div", { class: "modal-body" },
      h("div", { class: "field" },
        h("label", {}, "Your MCP connector URL"),
        h("div", { class: "copy-field" }, urlInput, h("button", { class: "btn btn-primary", html: ICONS.copy + "Copy", onclick: () => copyText(urlInput.value, "Connector URL copied") })),
      ),
      h("ol", { class: "steps" },
        h("li", {}, "In Claude, open Settings → Connectors → Add custom connector."),
        h("li", {}, "Give it a name (e.g. Outreach Pipeline), paste the URL above and click Add."),
        h("li", {}, "In a new chat, ask Claude to add a contact and draft a message. The card appears here within a few seconds."),
      ),
      isLocal ? h("div", { class: "warn-note" }, "You're on localhost. Claude on the web can't reach this address. Deploy the app first, then copy the link from your live site.") : null,
      h("div", { class: "tools" }, tools.map(([name, desc]) => h("div", { class: "tool" }, h("code", {}, name), desc))),
      h("div", { class: "modal-row" },
        h("span", {}, "Treat this link like a password. Shared it by accident?"),
        h("button", {
          class: "btn btn-ghost btn-sm",
          html: ICONS.refresh + "Generate new link",
          onclick: async () => {
            if (!confirm("Generate a new link? The old one stops working, so you'll need to update the connector in Claude.")) return;
            try {
              const data = await api("/api/auth/mcp-token", { method: "POST" });
              state.mcpUrl = data.mcp_url;
              urlInput.value = data.mcp_url;
              toast("New connector link generated");
            } catch (err) { toast(err.message, "error"); }
          },
        }),
      ),
    ),
  ]);
}

// ---------- email verification banner ----------
function renderVerifyBanner(devLink) {
  const el = $("#verifyBanner");
  // Hide when already verified, or when this server can't deliver the link at all
  // (no email provider in production): never claim we sent an email we didn't.
  if (state.user.email_verified || !state.accountEmail) { el.hidden = true; return; }
  const resendBtn = h("button", {
    class: "btn btn-sm verify-btn",
    onclick: async () => {
      resendBtn.disabled = true;
      resendBtn.textContent = "Sending…";
      try {
        const r = await api("/api/auth/verify/resend", { method: "POST" });
        toast(r.email === "sent" ? `Verification email sent to ${state.user.email}` : "Verification link created");
        renderVerifyBanner(r.dev_link);
      } catch (err) {
        toast(err.message, "error");
        resendBtn.disabled = false;
        resendBtn.textContent = "Resend email";
      }
    },
  }, "Resend email");
  el.replaceChildren(
    h("div", { class: "verify-inner" },
      icon("mail"),
      h("div", { class: "verify-text" },
        h("strong", {}, "Confirm your email address. "),
        `We sent a link to ${state.user.email}. Confirming lets you send email from the app and reset your password.`,
        devLink
          ? h("div", { class: "verify-dev" }, "Local testing (no email provider): ", h("a", { href: devLink }, "open the verification link"))
          : null,
      ),
      resendBtn,
    ),
  );
  el.hidden = false;
}

// ---------- greeting ----------
function renderPageHead() {
  const hr = new Date().getHours();
  const part = hr < 5 ? "Good evening" : hr < 12 ? "Good morning" : hr < 18 ? "Good afternoon" : "Good evening";
  const first = (state.user.name || "").split(" ")[0];
  const today = new Date().toLocaleDateString(undefined, { weekday: "long", month: "long", day: "numeric" });
  $("#pageHead").replaceChildren(
    h("div", {},
      h("h1", {}, `${part}${first ? ", " + first : ""}`),
      h("p", {}, `${today} · Here's where every conversation stands.`),
    ),
  );
}

// ---------- account menu ----------
function renderUserMenu() {
  const root = $("#userMenu");
  const u = state.user;
  const menu = h("div", { class: "menu", hidden: true, role: "menu" },
    h("div", { class: "menu-head" }, h("div", { class: "n" }, u.name), h("div", { class: "e" }, u.email)),
    h("div", { class: "menu-note" }, icon("mail"),
      state.emailMode === "resend" ? "Emails send via Resend. Replies go to your address." : "Email sending is simulated (no RESEND_API_KEY set)."),
    h("button", { class: "menu-item", role: "menuitem", html: ICONS.link + "Connect Claude", onclick: () => { menu.hidden = true; openConnectModal(); } }),
    h("button", {
      class: "menu-item danger", role: "menuitem", html: ICONS.logout + "Sign out",
      onclick: async () => {
        await fetch("/api/auth/logout", { method: "POST" });
        location.replace("/login");
      },
    }),
  );
  const btn = h("button", {
      class: "user-btn", "aria-haspopup": "menu", title: u.email,
      onclick: (e) => { e.stopPropagation(); menu.hidden = !menu.hidden; },
    },
    avatar(u.name, "", u.avatar_url), h("span", { html: ICONS.chev, style: "display:inline-flex", class: "chev" }),
  );
  root.replaceChildren(btn, menu);
  document.addEventListener("click", (e) => { if (!root.contains(e.target)) menu.hidden = true; });
}

// ---------- global wiring ----------
$("#addContactBtn").addEventListener("click", openAddContactModal);
$("#connectBtn").addEventListener("click", openConnectModal);
$("#searchInput").addEventListener("input", (e) => { state.query = e.target.value; renderBoard(); });
scrimEl.addEventListener("click", () => closeDrawer());
modalBackdrop.addEventListener("mousedown", (e) => { if (e.target === modalBackdrop) closeModal(); });

document.addEventListener("keydown", (e) => {
  if (e.key === "Escape") {
    if (!modalBackdrop.hidden) closeModal();
    else closeDrawer();
  } else if (e.key === "/" && !/^(INPUT|TEXTAREA|SELECT)$/.test(document.activeElement.tagName)) {
    e.preventDefault();
    $("#searchInput").focus();
  }
});

window.addEventListener("beforeunload", (e) => {
  if (state.drawerBusy) { e.preventDefault(); e.returnValue = ""; }
});

async function boot() {
  let me;
  try { me = await api("/api/auth/me"); } catch { return; } // api() redirects to sign-in on 401
  state.user = me.user;
  state.mcpUrl = me.mcp_url;
  state.emailMode = me.email_mode;
  state.accountEmail = me.account_email;
  renderUserMenu();
  renderPageHead();
  let signupVerification = null;
  try { signupVerification = JSON.parse(sessionStorage.getItem("op_verification") || "null"); } catch {}
  sessionStorage.removeItem("op_verification");
  renderVerifyBanner(signupVerification && signupVerification.dev_link);
  await load({ force: true });
  const q = new URLSearchParams(location.search);
  if (q.has("verified")) toast("Email confirmed. Thanks!");
  if (q.has("verify_error")) toast("That verification link is invalid or expired. Use “Resend email” for a new one.", "error");
  if (q.has("password_reset")) toast("Password updated. You're signed in.");
  if (["verified", "verify_error", "password_reset"].some((k) => q.has(k))) history.replaceState(null, "", "/app");
  document.body.classList.remove("booting");
  if (new URLSearchParams(location.search).has("welcome")) {
    history.replaceState(null, "", "/app");
    toast(`Welcome, ${state.user.name.split(" ")[0]}!`);
    openConnectModal();
  }
}

boot();
setInterval(() => { if (state.user && !document.hidden) load(); }, POLL_MS); // picks up anything Claude adds via MCP
setInterval(() => { if (!state.drawerBusy) renderBoard(); }, 60000); // keep "5m ago" labels fresh
