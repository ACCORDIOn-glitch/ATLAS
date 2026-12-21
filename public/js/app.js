"use strict";
/* Department Attendance frontend. Roles are separate: the student site has
   no governor/lecturer UI; those live behind footer login links + server checks. */
const $ = (s, el = document) => el.querySelector(s);
const app = $("#app"), nav = $("#topnav");
const store = {
  get(k) { try { return JSON.parse(localStorage.getItem("da_" + k)); } catch { return null; } },
  set(k, v) { v == null ? localStorage.removeItem("da_" + k) : localStorage.setItem("da_" + k, JSON.stringify(v)); },
};
let deviceId = store.get("device");
if (!deviceId) { deviceId = crypto.randomUUID ? crypto.randomUUID() : String(Date.now()) + Math.random(); store.set("device", deviceId); }

async function api(path, { method = "GET", body, token } = {}) {
  const r = await fetch("/api/" + path, {
    method, headers: { "content-type": "application/json", ...(token ? { authorization: "Bearer " + token } : {}) },
    body: body ? JSON.stringify(body) : undefined,
  });
  const data = await r.json().catch(() => ({}));
  if (!r.ok || data.ok === false) throw Object.assign(new Error(data.error || "Request failed"), data);
  return data;
}
const esc = (s) => String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
function toast(msg) { const t = $("#toast"); t.textContent = msg; t.classList.add("show"); setTimeout(() => t.classList.remove("show"), 3400); }
const fmt = (epoch) => new Date(epoch * 1000).toLocaleString("en-GB", { hour12: true });
const badge = (s) => `<span class="badge b-${esc(s)}">${esc(s)}</span>`;
function gps() {
  return new Promise((resolve, reject) => {
    if (!navigator.geolocation) return reject(new Error("This phone/browser has no GPS."));
    navigator.geolocation.getCurrentPosition(
      (p) => resolve({ lat: p.coords.latitude, lng: p.coords.longitude }),
      () => reject(new Error("Turn on location and allow this site to use it.")),
      { enableHighAccuracy: true, timeout: 15000, maximumAge: 30000 });
  });
}
let timers = [];
const every = (ms, fn) => { fn(); timers.push(setInterval(fn, ms)); };
function clearTimers() { timers.forEach(clearInterval); timers = []; }
function setNav(items) {
  nav.innerHTML = items.map((i) => `<button data-nav="${i.id}" class="${i.active ? "active" : ""}">${esc(i.label)}</button>`).join("");
  nav.querySelectorAll("[data-nav]").forEach((b) => b.onclick = () => items.find((i) => i.id === b.dataset.nav).fn());
}

/* ---------------- Student ---------------- */
function studentHome() {
  clearTimers();
  const me = store.get("student");
  setNav(me ? [
    { id: "checkin", label: "Check in", active: true, fn: studentHome },
    { id: "history", label: "My attendance", fn: studentHistory },
    { id: "out", label: "Log out", fn: () => { store.set("student", null); studentHome(); } },
  ] : [{ id: "login", label: "Student login", active: true, fn: studentHome }]);
  if (!me) return studentLogin();
  app.innerHTML = `
    <div id="live"></div>
    <section class="card">
      <h1>${esc(me.name)}</h1><p class="muted">${esc(me.matric)}</p>
      <div id="result"></div>
      <label>Class code (shown in the lecture hall)</label>
      <input id="code" inputmode="numeric" autocomplete="one-time-code" maxlength="6" placeholder="6-digit code" style="font-size:26px;text-align:center;letter-spacing:.3em">
      <p></p><button class="big" id="mark">Mark Attendance</button>
    </section>`;
  let openSession = null, wasOpen = false;
  every(4000, async () => {
    try {
      const { session, server_now } = await api("open-session");
      openSession = session;
      const box = $("#live"); if (!box) return;
      if (session) {
        if (!wasOpen && navigator.vibrate) navigator.vibrate(120);
        const left = Math.max(0, session.closes_at - server_now);
        box.innerHTML = `<section class="card live"><span class="tag">LIVE</span>
          <h2>${esc(session.course)}${session.venue ? " · " + esc(session.venue) : ""}</h2>
          <p class="muted">Attendance is open — ${Math.floor(left / 60)}:${String(left % 60).padStart(2, "0")} left. Enter the code shown in class.</p></section>`;
      } else box.innerHTML = wasOpen ? `<section class="card"><p class="muted">Attendance closed.</p></section>` : "";
      wasOpen = !!session;
    } catch { /* keep last state */ }
  });
  $("#mark").onclick = async () => {
    const btn = $("#mark"), out = $("#result");
    btn.disabled = true; btn.textContent = "Checking your location…";
    try {
      if (!openSession) throw new Error("No class is open right now.");
      const pos = await gps();
      const r = await api("student/checkin", { method: "POST", token: me.token,
        body: { session_id: openSession.id, code: $("#code").value.trim(), device_id: deviceId, ...pos } });
      out.innerHTML = `<div class="success">${esc(r.message)}<br><span class="muted">${r.distance_m}m from the hall</span>
        ${me.signature ? `<img src="${me.signature}" alt="Your signature">` : ""}</div>`;
      toast(r.message);
    } catch (e) {
      out.innerHTML = `<div class="error shake">${esc(e.message)}${e.distance_m ? ` You are ${e.distance_m}m away.` : ""}</div>`;
    } finally { btn.disabled = false; btn.textContent = "Mark Attendance"; }
  };
}

function studentLogin() {
  app.innerHTML = `<div class="hero-title">Present<br><em>in class.</em></div><div class="hero-sub">Financial Technology · FUTA</div><section class="card"><h1>Student login</h1><div id="msg"></div>
    <label>Matric number</label><input id="matric" autocomplete="username" placeholder="e.g. FST/24/1234">
    <label>4-digit PIN</label><input id="pin" type="password" inputmode="numeric" maxlength="4">
    <p></p><button class="big" id="login">Log in</button>
    <p class="muted">First time? <a href="#" id="to-setup">Create your account</a></p></section>`;
  $("#to-setup").onclick = (e) => { e.preventDefault(); studentSetup(); };
  $("#login").onclick = async () => {
    try {
      const r = await api("student/login", { method: "POST",
        body: { matric: $("#matric").value, pin: $("#pin").value, device_id: deviceId } });
      store.set("student", { token: r.token, name: r.name, matric: r.matric, signature: store.get("signature") });
      studentHome();
    } catch (e) { $("#msg").innerHTML = `<div class="error">${esc(e.message)}</div>`; }
  };
}

function studentSetup() {
  clearTimers(); setNav([{ id: "login", label: "Student login", fn: studentHome }]);
  app.innerHTML = `<section class="card"><h1>Create your account</h1><div id="msg"></div>
    <label>Full name (as on the class list)</label><input id="name" autocomplete="name">
    <label>Matric number</label><input id="matric">
    <label>Create a 4-digit PIN</label><input id="pin" type="password" inputmode="numeric" maxlength="4">
    <label>Sign with your finger</label>
    <canvas class="pad" id="pad"></canvas>
    <div class="row"><button class="secondary small narrow" id="clear">Clear signature</button></div>
    <p></p><button class="big" id="save">Create account</button></section>`;
  const canvas = $("#pad"), ctx = canvas.getContext("2d");
  const fit = () => { const r = canvas.getBoundingClientRect(); canvas.width = r.width * 2; canvas.height = 360; ctx.lineWidth = 4; ctx.lineCap = "round"; ctx.strokeStyle = "#16382a"; };
  fit(); let drawing = false, signed = false, last = null;
  const pos = (e) => { const r = canvas.getBoundingClientRect(); return { x: (e.clientX - r.left) * 2, y: (e.clientY - r.top) * 2 }; };
  canvas.addEventListener("pointerdown", (e) => { drawing = true; signed = true; last = pos(e); canvas.setPointerCapture(e.pointerId); });
  canvas.addEventListener("pointermove", (e) => { if (!drawing) return; const p = pos(e); ctx.beginPath(); ctx.moveTo(last.x, last.y); ctx.lineTo(p.x, p.y); ctx.stroke(); last = p; });
  canvas.addEventListener("pointerup", () => drawing = false);
  $("#clear").onclick = () => { ctx.clearRect(0, 0, canvas.width, canvas.height); signed = false; };
  $("#save").onclick = async () => {
    if (!signed) { $("#msg").innerHTML = `<div class="error">Draw your signature on the pad with your finger.</div>`; return; }
    // Compress: redraw onto a 480px-wide canvas before upload.
    const small = document.createElement("canvas"); small.width = 480; small.height = Math.round(480 * canvas.height / canvas.width);
    small.getContext("2d").drawImage(canvas, 0, 0, small.width, small.height);
    const signature = small.toDataURL("image/png");
    try {
      const r = await api("student/setup", { method: "POST", body: {
        name: $("#name").value, matric: $("#matric").value, pin: $("#pin").value, signature, device_id: deviceId } });
      store.set("signature", signature);
      $("#msg").innerHTML = `<div class="success">${esc(r.message)}</div>`;
    } catch (e) { $("#msg").innerHTML = `<div class="error">${esc(e.message)}</div>`; }
  };
}

async function studentHistory() {
  clearTimers(); const me = store.get("student"); if (!me) return studentHome();
  setNav([{ id: "c", label: "Check in", fn: studentHome }, { id: "h", label: "My attendance", active: true, fn: studentHistory },
    { id: "o", label: "Log out", fn: () => { store.set("student", null); studentHome(); } }]);
  app.innerHTML = `<section class="card"><h1>My attendance</h1><p class="muted">Loading…</p></section>`;
  try {
    const r = await api("student/history", { token: me.token });
    app.innerHTML = `<section class="card"><h1>My attendance</h1><p class="muted">${esc(r.name)} · ${esc(r.matric)}</p>
      <table><tr><th>Course</th><th>Venue</th><th>When</th><th>Status</th></tr>
      ${r.history.map((h) => `<tr><td>${esc(h.course)}</td><td>${esc(h.venue)}</td><td>${fmt(h.created_at)}</td><td>${badge(h.status)}</td></tr>`).join("") || `<tr><td colspan="4" class="muted">No attendance yet.</td></tr>`}
      </table></section>`;
  } catch (e) { app.innerHTML = `<section class="card"><div class="error">${esc(e.message)}</div></section>`; }
}

/* ---------------- Lecturer ---------------- */
function lecturerHome() {
  clearTimers();
  const me = store.get("lecturer");
  setNav([{ id: "s", label: "Student site", fn: studentHome },
    ...(me ? [{ id: "o", label: "Log out", fn: () => { store.set("lecturer", null); lecturerHome(); } }] : [])]);
  if (me) return lecturerDashboard(me);
  app.innerHTML = `<div class="hero-title">Present<br><em>in class.</em></div><div class="hero-sub">Financial Technology · FUTA</div><section class="card"><h1>Lecturer login</h1><div id="msg"></div>
    <label>Your login code</label><input id="code" type="password" autocomplete="current-password">
    <p></p><button class="big" id="login">Log in</button>
    <p class="muted">New lecturer? <a href="#" id="to-register">Create your account</a></p></section>`;
  $("#to-register").onclick = (e) => { e.preventDefault(); lecturerRegister(); };
  $("#login").onclick = async () => {
    try {
      const r = await api("lecturer/login", { method: "POST", body: { code: $("#code").value } });
      store.set("lecturer", { token: r.token, name: r.name }); lecturerHome();
    } catch (e) { $("#msg").innerHTML = `<div class="error">${esc(e.message)}</div>`; }
  };
}
function lecturerRegister() {
  app.innerHTML = `<section class="card"><h1>Create lecturer account</h1><div id="msg"></div>
    <label>Full name</label><input id="name" autocomplete="name">
    <label>Department / course</label><input id="course">
    <label>WhatsApp number</label><input id="whatsapp" inputmode="tel" placeholder="+234…">
    <label>Create your own login code (6+ characters)</label><input id="code" type="password" autocomplete="new-password">
    <p></p><button class="big" id="save">Create account</button>
    <p class="muted"><a href="#" id="back">Back to lecturer login</a></p></section>`;
  $("#back").onclick = (e) => { e.preventDefault(); lecturerHome(); };
  $("#save").onclick = async () => {
    try {
      const r = await api("lecturer/register", { method: "POST", body: {
        name: $("#name").value, course: $("#course").value, whatsapp: $("#whatsapp").value, code: $("#code").value } });
      $("#msg").innerHTML = `<div class="success">${esc(r.message)}</div>`;
    } catch (e) { $("#msg").innerHTML = `<div class="error">${esc(e.message)}</div>`; }
  };
}
async function lecturerDashboard(me) {
  app.innerHTML = `<section class="card"><h1>Logged in as ${esc(me.name)}</h1><p class="muted">Loading…</p></section>`;
  try {
    const r = await api("lecturer/dashboard", { token: me.token });
    app.innerHTML = `<section class="card"><h1>Logged in as ${esc(r.name)}</h1>
      <h3>Notifications</h3>
      ${r.notifications.map((n) => `<p>${badge(n.status)} ${esc(n.message.split("\n")[0])} <span class="muted">${fmt(n.created_at)}</span></p>`).join("") || `<p class="muted">None yet.</p>`}
      </section>` + r.sessions.map((s) => `<section class="card">
      <h2>${esc(s.course)}${s.venue ? " · " + esc(s.venue) : ""}</h2>
      <p class="muted">${fmt(s.opens_at)} · ${s.present_count} present ${s.is_open ? "· OPEN" : "· closed"}</p>
      <table><tr><th>Name</th><th>Matric</th><th>Signature</th><th>Distance</th><th>Status</th></tr>
      ${s.checkins.map((c) => `<tr><td>${esc(c.full_name)}${c.source === "governor_override" ? " ⚠️" : ""}</td><td>${esc(c.matric)}</td>
        <td>${c.signature ? `<img class="sig" src="${c.signature}" alt="signature">` : "—"}</td>
        <td>${c.distance_m == null ? "override" : c.distance_m + "m"}</td><td>${badge(c.status)}</td></tr>`).join("") || `<tr><td colspan="5" class="muted">Nobody yet.</td></tr>`}
      </table></section>`).join("");
    app.querySelectorAll(".sig").forEach((img) => img.onclick = () => window.open(img.src));
  } catch (e) { app.innerHTML = `<section class="card"><div class="error">${esc(e.message)}</div></section>`; }
}

/* ---------------- Governor ---------------- */
async function governorHome() {
  clearTimers();
  const token = store.get("governor");
  setNav([{ id: "s", label: "Student site", fn: studentHome },
    ...(token ? [{ id: "o", label: "Log out", fn: () => { store.set("governor", null); governorHome(); } }] : [])]);
  if (token) return governorDashboard(token);
  const { pin_set } = await api("governor/status").catch(() => ({ pin_set: true }));
  app.innerHTML = `<div class="hero-title">Present<br><em>in class.</em></div><div class="hero-sub">Financial Technology · FUTA</div><section class="card"><h1>${pin_set ? "Governor login" : "Set governor PIN"}</h1><div id="msg"></div>
    <label>${pin_set ? "Governor PIN" : "Create a 6–8 digit PIN (do this before sharing the link)"}</label>
    <input id="pin" type="password" inputmode="numeric" maxlength="8">
    <p></p><button class="big" id="go">${pin_set ? "Log in" : "Set PIN and continue"}</button></section>`;
  $("#go").onclick = async () => {
    try {
      const r = await api(pin_set ? "governor/login" : "governor/setup", { method: "POST", body: { pin: $("#pin").value } });
      store.set("governor", r.token); governorHome();
    } catch (e) { $("#msg").innerHTML = `<div class="error">${esc(e.message)}</div>`; }
  };
}

function governorDashboard(token, tab = "overview", sessionId = null) {
  clearTimers();
  const tabs = [["overview", "Overview"], ["sessions", "Sessions"], ["class", "Class list"],
    ["lecturers", "Lecturers"], ["notifications", "Notifications"], ["audit", "Audit log"]];
  app.innerHTML = `<div class="tabs">${tabs.map(([id, label]) =>
    `<button data-tab="${id}" class="${tab === id ? "active" : ""}">${label}</button>`).join("")}</div><div id="gov"></div>`;
  app.querySelectorAll("[data-tab]").forEach((b) => b.onclick = () => governorDashboard(token, b.dataset.tab));
  const gov = $("#gov");
  const fail = (e) => { gov.innerHTML = `<section class="card"><div class="error">${esc(e.message)}</div></section>`; };
  const G = (path, opts = {}) => api("governor/" + path, { ...opts, token });

  if (tab === "overview") G("overview").then((r) => {
    gov.innerHTML = `<section class="card"><h1>Overview</h1><div class="stats">
      <div class="stat"><b>${r.class_count}</b>Class list</div>
      <div class="stat"><b>${r.pending_students}</b>Student approvals</div>
      <div class="stat"><b>${r.pending_lecturers}</b>Lecturer approvals</div>
      <div class="stat"><b>${r.pending_checkins}</b>Flagged check-ins</div>
      <div class="stat"><b>${r.queued_notifications}</b>Queued WhatsApp</div></div>
      <h3>Recent sessions</h3>${sessionTable(r.sessions)}</section>`;
    wireSessionButtons();
  }).catch(fail);

  const sessionTable = (sessions) => `<table><tr><th>Course</th><th>Venue</th><th>Opened</th><th>Status</th><th></th></tr>
    ${sessions.map((s) => `<tr><td>${esc(s.course)}</td><td>${esc(s.venue)}</td><td>${fmt(s.opens_at)}</td>
      <td>${s.is_open ? badge("present").replace("present", "OPEN") : "closed"}</td>
      <td><button class="small" data-session="${s.id}">Open</button></td></tr>`).join("") || `<tr><td colspan="5" class="muted">No sessions yet.</td></tr>`}</table>`;
  function wireSessionButtons() {
    gov.querySelectorAll("[data-session]").forEach((b) => b.onclick = () => governorDashboard(token, "sessions", Number(b.dataset.session)));
  }

  if (tab === "sessions" && !sessionId) {
    gov.innerHTML = `<section class="card"><h1>Open attendance</h1><div id="msg"></div>
      <label>Course</label><input id="course" placeholder="e.g. FST 101">
      <label>Venue</label><input id="venue" placeholder="e.g. FBN Lecture Theatre">
      <label>Lecturer</label><input id="lecturer">
      <div class="row"><div><label>Radius (metres)</label><input id="radius" type="number" value="60" min="30" max="300"></div>
      <div><label>Open for (minutes)</label><input id="minutes" type="number" value="10" min="2" max="60"></div></div>
      <p></p><button class="big" id="open">Use my current location &amp; open</button></section>
      <section class="card"><h2>Sessions</h2><div id="list">Loading…</div></section>`;
    G("overview").then((r) => { $("#list").innerHTML = sessionTable(r.sessions); wireSessionButtons(); }).catch(fail);
    $("#open").onclick = async () => {
      try {
        const pos = await gps();
        const r = await G("session/open", { method: "POST", body: { course: $("#course").value, venue: $("#venue").value,
          lecturer_name: $("#lecturer").value, radius_m: Number($("#radius").value), minutes: Number($("#minutes").value), ...pos } });
        governorDashboard(token, "sessions", r.session.id);
      } catch (e) { $("#msg").innerHTML = `<div class="error">${esc(e.message)}</div>`; }
    };
  }

  if (tab === "sessions" && sessionId) {
    const render = async () => {
      try {
        const r = await G("session?id=" + sessionId);
        const s = r.session, rows = r.checkins;
        const present = rows.filter((c) => c.status === "present");
        gov.innerHTML = `<section class="card"><h1>${esc(s.course)}${s.venue ? " · " + esc(s.venue) : ""}</h1>
          ${s.is_open ? `<div class="code">${esc(r.code)}</div><div class="code-ring"><i style="width:${(r.code_expires_in / 30) * 100}%"></i></div>
            <p class="muted" style="text-align:center">Code changes in ${r.code_expires_in}s · closes ${fmt(s.closes_at)}</p>
            <div class="row"><button class="danger" id="close">Close attendance</button>
            <button class="secondary" id="spot">Spot-check 3 names</button></div><div id="spot-out"></div>`
          : `<p class="muted">Closed. ${present.length} present.</p>`}
          <h3>Present (${present.length})</h3>
          <table><tr><th>Name</th><th>Matric</th><th>Signature</th><th>Distance</th><th>Status</th><th></th></tr>
          ${rows.map((c) => `<tr><td>${esc(c.full_name)}${c.source === "governor_override" ? " ⚠️ override" : ""}${c.flag_reason ? `<br><span class="muted">${esc(c.flag_reason)}</span>` : ""}</td>
            <td>${esc(c.matric)}</td><td>${c.signature ? `<img class="sig" src="${c.signature}" alt="signature">` : "—"}</td>
            <td>${c.distance_m == null ? "—" : c.distance_m + "m"}</td><td>${badge(c.status)}</td>
            <td>${c.status === "pending" ? `<button class="small" data-approve="${c.id}">Approve</button> <button class="small danger" data-reject="${c.id}">Reject</button>` : ""}</td></tr>`).join("")
            || `<tr><td colspan="6" class="muted">Nobody yet.</td></tr>`}</table>
          <h3>Manual add (GPS failure — lecturers are notified)</h3>
          <div class="row"><input id="manual-matric" placeholder="Matric number"><button class="narrow" id="manual">Add</button></div>
          <p></p><div class="row"><button class="secondary" id="csv">Download CSV</button>
          <button class="secondary" id="copy">Copy present list</button></div></section>`;
        gov.querySelectorAll(".sig").forEach((img) => img.onclick = () => window.open(img.src));
        const decide = (id, decision) => G("checkin/decide", { method: "POST", body: { id, decision } }).then(render).catch((e) => toast(e.message));
        gov.querySelectorAll("[data-approve]").forEach((b) => b.onclick = () => decide(Number(b.dataset.approve), "approve"));
        gov.querySelectorAll("[data-reject]").forEach((b) => b.onclick = () => decide(Number(b.dataset.reject), "reject"));
        if ($("#close")) $("#close").onclick = () => G("session/close", { method: "POST", body: { id: sessionId } }).then(render);
        if ($("#spot")) $("#spot").onclick = () => {
          const pick = [...present].sort(() => Math.random() - 0.5).slice(0, 3);
          $("#spot-out").innerHTML = `<div class="success">Call these names now:<br>${pick.map((c) => esc(c.full_name)).join("<br>") || "Nobody present yet."}</div>`;
        };
        $("#manual").onclick = () => G("session/manual-add", { method: "POST",
          body: { session_id: sessionId, matric: $("#manual-matric").value } }).then(render).catch((e) => toast(e.message));
        $("#csv").onclick = () => {
          const csv = "Name,Matric,Status,Distance (m),Source,Time\n" + rows.map((c) =>
            [c.full_name, c.matric, c.status, c.distance_m ?? "", c.source, fmt(c.created_at)].map((v) => `"${String(v).replace(/"/g, '""')}"`).join(",")).join("\n");
          const a = document.createElement("a");
          a.href = URL.createObjectURL(new Blob([csv], { type: "text/csv" }));
          a.download = `${s.course.replace(/\W+/g, "-")}-attendance.csv`; a.click();
        };
        $("#copy").onclick = () => navigator.clipboard.writeText(
          present.map((c, i) => `${i + 1}. ${c.full_name} (${c.matric})`).join("\n")).then(() => toast("Present list copied."));
      } catch (e) { fail(e); }
    };
    every(5000, render);
  }

  if (tab === "class") {
    gov.innerHTML = `<section class="card"><h1>Class list</h1><div id="msg"></div>
      <label>Paste the whole class — one per line: Full Name, Matric Number</label>
      <textarea id="paste" placeholder="Adaeze Okafor, FST/24/1001&#10;Bola Adeyemi, FST/24/1002"></textarea>
      <p></p><button id="import">Import class list</button>
      <h3>Students</h3><div id="list">Loading…</div></section>`;
    const load = () => G("class-list").then((r) => {
      $("#list").innerHTML = `<p class="muted">${r.students.length} on the class list</p>
        <table><tr><th>Name</th><th>Matric</th><th>Account</th><th></th></tr>
        ${r.students.map((s) => `<tr><td>${esc(s.full_name)}</td><td>${esc(s.matric)}</td>
          <td>${s.account_status ? badge(s.account_status) : '<span class="muted">not registered</span>'}</td>
          <td>${s.account_status === "pending" ? `<button class="small" data-ok="${esc(s.matric)}">Approve</button> <button class="small danger" data-no="${esc(s.matric)}">Reject</button>` : ""}
          ${s.account_status === "active" ? `<button class="small secondary" data-reset="${esc(s.matric)}">Reset PIN/phone</button>` : ""}
          <button class="small danger" data-remove="${esc(s.matric)}">Remove</button></td></tr>`).join("")}</table>`;
      const act = (path, body) => G(path, { method: "POST", body }).then(load).catch((e) => toast(e.message));
      gov.querySelectorAll("[data-ok]").forEach((b) => b.onclick = () => act("student/approve", { matric: b.dataset.ok, decision: "approve" }));
      gov.querySelectorAll("[data-no]").forEach((b) => b.onclick = () => act("student/approve", { matric: b.dataset.no, decision: "reject" }));
      gov.querySelectorAll("[data-reset]").forEach((b) => b.onclick = () => confirm("Reset this student's PIN/phone? Lecturers will be notified.") && act("student/reset", { matric: b.dataset.reset }));
      gov.querySelectorAll("[data-remove]").forEach((b) => b.onclick = () => confirm("Remove from class list?") && act("class-list/remove", { matric: b.dataset.remove }));
    }).catch(fail);
    load();
    $("#import").onclick = async () => {
      try {
        const r = await G("class-list/import", { method: "POST", body: { text: $("#paste").value } });
        $("#msg").innerHTML = `<div class="success">Imported: ${r.added} added, ${r.skipped} already present${r.invalid.length ? `, ${r.invalid.length} invalid lines skipped` : ""}.</div>`;
        load();
      } catch (e) { $("#msg").innerHTML = `<div class="error">${esc(e.message)}</div>`; }
    };
  }

  if (tab === "lecturers") G("lecturers").then((r) => {
    gov.innerHTML = `<section class="card"><h1>Lecturers</h1>
      <table><tr><th>Name</th><th>Course</th><th>WhatsApp</th><th>Status</th><th></th></tr>
      ${r.lecturers.map((l) => `<tr><td>${esc(l.full_name)}</td><td>${esc(l.course)}</td><td>${esc(l.whatsapp)}</td><td>${badge(l.status)}</td>
        <td>${l.status === "pending" ? `<button class="small" data-approve="${l.id}">Approve</button> <button class="small danger" data-reject="${l.id}">Reject</button>` : ""}
        ${l.status === "approved" ? `<button class="small danger" data-revoke="${l.id}">Revoke</button>` : ""}</td></tr>`).join("")
        || `<tr><td colspan="5" class="muted">No lecturers yet. They register themselves via Lecturer login.</td></tr>`}</table></section>`;
    const decide = (id, decision) => G("lecturer/decide", { method: "POST", body: { id, decision } })
      .then(() => governorDashboard(token, "lecturers")).catch((e) => toast(e.message));
    gov.querySelectorAll("[data-approve]").forEach((b) => b.onclick = () => decide(Number(b.dataset.approve), "approve"));
    gov.querySelectorAll("[data-reject]").forEach((b) => b.onclick = () => decide(Number(b.dataset.reject), "reject"));
    gov.querySelectorAll("[data-revoke]").forEach((b) => b.onclick = () => decide(Number(b.dataset.revoke), "revoke"));
  }).catch(fail);

  if (tab === "notifications") G("notifications").then((r) => {
    gov.innerHTML = `<section class="card"><h1>WhatsApp notifications</h1>
      ${r.notifications.map((n) => `<div class="card" style="margin-bottom:10px">
        <p>${badge(n.status)} <strong>${esc(n.lecturer_name)}</strong> <span class="muted">${fmt(n.created_at)}</span></p>
        <p style="white-space:pre-wrap">${esc(n.message)}</p>
        ${n.status === "queued" ? `<a href="${esc(n.wa_link)}" target="_blank" rel="noopener"><button class="small">Send via WhatsApp</button></a>
        <button class="small secondary" data-sent="${n.id}">Mark sent</button>` : ""}</div>`).join("")
        || `<p class="muted">None yet. Approve a lecturer first — notifications go to approved lecturers.</p>`}</section>`;
    gov.querySelectorAll("[data-sent]").forEach((b) => b.onclick = () =>
      G("notification/sent", { method: "POST", body: { id: Number(b.dataset.sent) } }).then(() => governorDashboard(token, "notifications")));
  }).catch(fail);

  if (tab === "audit") G("audit").then((r) => {
    gov.innerHTML = `<section class="card"><h1>Audit log</h1>
      <table><tr><th>When</th><th>Who</th><th>Action</th><th>Detail</th></tr>
      ${r.audit.map((a) => `<tr><td>${fmt(a.created_at)}</td><td>${esc(a.actor)}</td><td>${esc(a.action)}</td><td>${esc(a.detail)}</td></tr>`).join("")}
      </table></section>`;
  }).catch(fail);
}

$("#governor-link").onclick = (e) => { e.preventDefault(); governorHome(); };
$("#lecturer-link").onclick = (e) => { e.preventDefault(); lecturerHome(); };
studentHome();

/* PWA: service worker + install prompt (discreet footer button). */
if ("serviceWorker" in navigator) {
  window.addEventListener("load", () => navigator.serviceWorker.register("/sw.js").catch(() => {}));
}
(() => {
  const btn = document.querySelector("#install-btn");
  const hint = document.querySelector("#ios-install-hint");
  const standalone = window.matchMedia("(display-mode: standalone)").matches || navigator.standalone === true;
  if (standalone) return;
  let deferred = null;
  window.addEventListener("beforeinstallprompt", (e) => {
    e.preventDefault();
    deferred = e;
    if (btn) btn.hidden = false;
  });
  if (btn) btn.onclick = async () => {
    if (!deferred) return;
    deferred.prompt();
    await deferred.userChoice.catch(() => {});
    deferred = null;
    btn.hidden = true;
  };
  window.addEventListener("appinstalled", () => { if (btn) btn.hidden = true; if (hint) hint.hidden = true; });
  const isIos = /iphone|ipad|ipod/i.test(navigator.userAgent);
  if (isIos && hint) hint.hidden = false;
})();
