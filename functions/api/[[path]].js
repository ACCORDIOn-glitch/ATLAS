// Department Attendance API — Cloudflare Pages Function (catch-all /api/*).
// All validation is server-side. Roles are structurally separate:
// a student token can never call governor/lecturer actions and vice versa.
import {
  json, err, now, normaliseMatric, namesMatch, haversineM, randomHex,
  hashSecret, verifySecret, signToken, verifyToken, rotatingCode,
  codeIsValid, secondsToNextCode, parseClassList, isValidSignature, waLink, fmtTime,
} from "../_lib/core.js";

const MAX_FAILS = 5, LOCK_SECONDS = 15 * 60;

async function audit(db, actor, action, detail = "") {
  await db.prepare("INSERT INTO audit_log(actor,action,detail,created_at) VALUES(?,?,?,?)")
    .bind(actor, action, String(detail).slice(0, 500), now()).run();
}

/** Notify every approved lecturer (outbox; wa.me link generated on read).
 *  Plug a WhatsApp Business API sender in here later — same rows, auto-send. */
async function notifyLecturers(db, kind, message) {
  const { results } = await db.prepare("SELECT id FROM lecturers WHERE status='approved'").all();
  for (const l of results) {
    await db.prepare("INSERT INTO notifications(lecturer_id,kind,message,created_at) VALUES(?,?,?,?)")
      .bind(l.id, kind, message, now()).run();
  }
}
async function governorAction(db, action, detail) {
  await audit(db, "governor", action, detail);
  await notifyLecturers(db, "governor_action", `⚠️ Governor action: ${detail} — ${fmtTime(now())}`);
}

/** Sliding rate limit bucket; returns true if allowed. */
async function rateAllow(db, bucket, max, windowSeconds) {
  const t = now();
  const row = await db.prepare("SELECT attempts, window_start FROM rate_limits WHERE bucket=?").bind(bucket).first();
  if (!row || t - row.window_start >= windowSeconds) {
    await db.prepare("INSERT INTO rate_limits(bucket,attempts,window_start) VALUES(?,1,?) ON CONFLICT(bucket) DO UPDATE SET attempts=1, window_start=?")
      .bind(bucket, t, t).run();
    return true;
  }
  if (row.attempts >= max) return false;
  await db.prepare("UPDATE rate_limits SET attempts=attempts+1 WHERE bucket=?").bind(bucket).run();
  return true;
}

async function auth(request, env, role) {
  const token = (request.headers.get("authorization") || "").replace(/^Bearer\s+/i, "");
  return verifyToken(env.TOKEN_SECRET || "dev-secret-change-me", token, role);
}

const sessionPublic = (s) => ({
  id: s.id, course: s.course, venue: s.venue, lecturer_name: s.lecturer_name,
  radius_m: s.radius_m, opens_at: s.opens_at, closes_at: s.closes_at,
  closed_at: s.closed_at, is_open: !s.closed_at && now() < s.closes_at,
});

async function closeSession(db, s, reason) {
  if (s.closed_at) return;
  await db.prepare("UPDATE sessions SET closed_at=? WHERE id=?").bind(now(), s.id).run();
  const { results } = await db.prepare(
    "SELECT full_name, matric FROM checkins WHERE session_id=? AND status='present' ORDER BY full_name").bind(s.id).all();
  const list = results.map((r, i) => `${i + 1}. ${r.full_name} (${r.matric})`).join("\n") || "Nobody marked present.";
  await audit(db, "system", "session_close", `${s.course} closed (${reason}); ${results.length} present`);
  await notifyLecturers(db, "session_close",
    `Attendance closed: ${s.course}${s.venue ? " at " + s.venue : ""}. Present: ${results.length}.\n${list}`);
}

export async function onRequest(context) {
  const { request, env } = context;
  const db = env.DB;
  if (!db) return err("Database binding DB is not configured.", 500);
  const url = new URL(request.url);
  const path = url.pathname.replace(/^\/api\/?/, "");
  const method = request.method;
  let body = {};
  if (method === "POST") { try { body = await request.json(); } catch { return err("Invalid JSON body."); } }
  const secret = env.TOKEN_SECRET || "dev-secret-change-me";

  try {
    // ---------------- Public: live session pop-up (no code, no personal data) ----
    if (path === "open-session" && method === "GET") {
      const s = await db.prepare("SELECT * FROM sessions WHERE closed_at IS NULL AND closes_at>? ORDER BY id DESC LIMIT 1")
        .bind(now()).first();
      // Auto-close expired sessions lazily.
      const { results: expired } = await db.prepare("SELECT * FROM sessions WHERE closed_at IS NULL AND closes_at<=?").bind(now()).all();
      for (const e of expired) await closeSession(db, e, "window ended");
      return json({ ok: true, session: s ? sessionPublic(s) : null, server_now: now() });
    }

    // ---------------- Student ----------------
    if (path === "student/setup" && method === "POST") {
      const matric = normaliseMatric(body.matric);
      const row = await db.prepare("SELECT * FROM class_students WHERE matric=?").bind(matric).first();
      if (!row || !namesMatch(body.name, row.full_name)) {
        await audit(db, "student", "setup_rejected_not_on_list", `${body.name || "?"} / ${matric || "?"}`);
        return err("You are not on the class list. See the class governor.", 403);
      }
      if (!/^\d{4}$/.test(String(body.pin || ""))) return err("Choose a 4-digit PIN.");
      if (!isValidSignature(body.signature)) return err("Draw your signature on the pad with your finger.");
      if (!body.device_id) return err("Device id missing.");
      const existing = await db.prepare("SELECT matric FROM student_accounts WHERE matric=?").bind(matric).first();
      if (existing) return err("This matric already has an account. Log in, or ask the governor to reset it.", 409);
      const { hash, salt } = await hashSecret(String(body.pin));
      await db.prepare(`INSERT INTO student_accounts(matric,pin_hash,pin_salt,signature,device_id,status,created_at)
        VALUES(?,?,?,?,?,'pending',?)`).bind(matric, hash, salt, body.signature, String(body.device_id), now()).run();
      await audit(db, "student", "setup_pending", `${row.full_name} (${matric}) awaiting governor approval`);
      return json({ ok: true, status: "pending", message: "Account created. The class governor must approve your first login." });
    }

    if (path === "student/login" && method === "POST") {
      const matric = normaliseMatric(body.matric);
      if (!(await rateAllow(db, `student-login:${matric}`, 10, 900))) return err("Too many attempts. Try again later.", 429);
      const acct = await db.prepare(`SELECT a.*, c.full_name FROM student_accounts a
        JOIN class_students c ON c.matric=a.matric WHERE a.matric=?`).bind(matric).first();
      if (!acct) {
        const onList = await db.prepare("SELECT matric FROM class_students WHERE matric=?").bind(matric).first();
        if (!onList) { await audit(db, "student", "login_rejected_not_on_list", matric); return err("You are not on the class list. See the class governor.", 403); }
        return err("No account yet for this matric. Create your account first.", 404);
      }
      if (acct.locked_until > now()) return err("Account locked after wrong PINs. Try again later.", 423);
      if (!(await verifySecret(String(body.pin || ""), acct.pin_hash, acct.pin_salt))) {
        const fails = acct.failed_attempts + 1;
        await db.prepare("UPDATE student_accounts SET failed_attempts=?, locked_until=? WHERE matric=?")
          .bind(fails, fails >= MAX_FAILS ? now() + LOCK_SECONDS : 0, matric).run();
        return err(`Wrong PIN. ${Math.max(0, MAX_FAILS - fails)} attempts left.`, 401);
      }
      if (acct.status !== "active") return err("Your first login is still waiting for governor approval.", 403);
      await db.prepare("UPDATE student_accounts SET failed_attempts=0, locked_until=0 WHERE matric=?").bind(matric).run();
      const token = await signToken(secret, { role: "student", sub: matric });
      return json({ ok: true, token, name: acct.full_name, matric, new_device: body.device_id !== acct.device_id });
    }

    if (path.startsWith("student/")) {
      const me = await auth(request, env, "student");
      if (!me) return err("Student login required.", 401);
      const acct = await db.prepare(`SELECT a.*, c.full_name FROM student_accounts a
        JOIN class_students c ON c.matric=a.matric WHERE a.matric=?`).bind(me.sub).first();
      if (!acct || acct.status !== "active") return err("Account not active.", 403);

      if (path === "student/checkin" && method === "POST") {
        const s = await db.prepare("SELECT * FROM sessions WHERE id=?").bind(Number(body.session_id)).first();
        if (!s || s.closed_at || now() >= s.closes_at) return err("Attendance is closed for this class.", 410);
        if (!(await rateAllow(db, `code:${s.id}:${me.sub}`, 8, 600)))
          return err("Too many code attempts. See the class governor.", 429);
        if (!(await codeIsValid(s.code_secret, body.code))) {
          await audit(db, "student", "checkin_wrong_code", `${acct.full_name} (${me.sub}) — ${s.course}`);
          return err("Wrong class code. Look at the code shown in class and try again.", 403);
        }
        const lat = Number(body.lat), lng = Number(body.lng);
        if (!Number.isFinite(lat) || !Number.isFinite(lng))
          return err("Turn on location to mark attendance. You cannot mark unless you are in class.", 403);
        const distance = haversineM(s.centre_lat, s.centre_lng, lat, lng);
        if (distance > s.radius_m) {
          await audit(db, "student", "checkin_blocked_outside", `${acct.full_name} (${me.sub}) — ${s.course}, ${distance}m away`);
          return err("You cannot mark attendance unless you are in class.", 403, { distance_m: distance });
        }
        const dup = await db.prepare("SELECT id FROM checkins WHERE session_id=? AND matric=?").bind(s.id, me.sub).first();
        if (dup) return err("You have already marked attendance for this class.", 409);
        // Proxy flags -> pending governor approval.
        let status = "present", flag = "";
        if (body.device_id !== acct.device_id) { status = "pending"; flag = "New phone (not the registered device)"; }
        const sameDevice = await db.prepare(
          "SELECT matric FROM checkins WHERE session_id=? AND device_id=? AND matric<>? LIMIT 1")
          .bind(s.id, String(body.device_id || ""), me.sub).first();
        if (sameDevice) { status = "pending"; flag = `Same phone also marked ${sameDevice.matric}`; }
        await db.prepare(`INSERT INTO checkins(session_id,matric,full_name,signature,distance_m,device_id,status,flag_reason,source,created_at)
          VALUES(?,?,?,?,?,?,?,?, 'student',?)`)
          .bind(s.id, me.sub, acct.full_name, acct.signature, distance, String(body.device_id || ""), status, flag, now()).run();
        await audit(db, "student", status === "present" ? "checkin" : "checkin_pending",
          `${acct.full_name} (${me.sub}) — ${s.course}, ${distance}m${flag ? ", " + flag : ""}`);
        return json({ ok: true, status, distance_m: distance, name: acct.full_name, matric: me.sub,
          message: status === "present" ? "Present — signed." : "Marked, but held for governor approval: " + flag });
      }

      if (path === "student/history" && method === "GET") {
        const { results } = await db.prepare(`SELECT c.status, c.distance_m, c.created_at, s.course, s.venue
          FROM checkins c JOIN sessions s ON s.id=c.session_id WHERE c.matric=? ORDER BY c.created_at DESC LIMIT 100`)
          .bind(me.sub).all();
        return json({ ok: true, name: acct.full_name, matric: me.sub, history: results });
      }
      return err("Not found.", 404);
    }

    // ---------------- Lecturer (self-registration, own code) ----------------
    if (path === "lecturer/register" && method === "POST") {
      const name = String(body.name || "").trim(), code = String(body.code || "");
      if (name.length < 3) return err("Enter your full name.");
      if (code.length < 6) return err("Create a login code of at least 6 characters.");
      if (!(await rateAllow(db, `lecturer-register:${name.toLowerCase()}`, 5, 3600))) return err("Too many attempts.", 429);
      // Codes must be unique so login-by-code is unambiguous.
      const { results } = await db.prepare("SELECT code_hash, code_salt FROM lecturers WHERE status IN ('pending','approved')").all();
      for (const r of results) if (await verifySecret(code, r.code_hash, r.code_salt))
        return err("That login code is already taken. Choose a different one.", 409);
      const { hash, salt } = await hashSecret(code);
      await db.prepare(`INSERT INTO lecturers(full_name,course,whatsapp,code_hash,code_salt,status,created_at)
        VALUES(?,?,?,?,?,'pending',?)`)
        .bind(name, String(body.course || ""), String(body.whatsapp || ""), hash, salt, now()).run();
      await audit(db, "lecturer", "register_pending", `${name} (${body.course || "no course"}) awaiting governor approval`);
      return json({ ok: true, message: "Account created. The class governor must approve you before you can view attendance." });
    }

    if (path === "lecturer/login" && method === "POST") {
      if (!(await rateAllow(db, "lecturer-login", 30, 900))) return err("Too many attempts. Try again later.", 429);
      const { results } = await db.prepare("SELECT * FROM lecturers WHERE status IN ('pending','approved')").all();
      let found = null;
      for (const r of results) if (await verifySecret(String(body.code || ""), r.code_hash, r.code_salt)) { found = r; break; }
      if (!found) return err("Wrong login code.", 401);
      if (found.status !== "approved") return err("Your account is still waiting for governor approval.", 403);
      const token = await signToken(secret, { role: "lecturer", sub: found.id });
      return json({ ok: true, token, name: found.full_name });
    }

    if (path.startsWith("lecturer/")) {
      const me = await auth(request, env, "lecturer");
      if (!me) return err("Lecturer login required.", 401);
      const lec = await db.prepare("SELECT * FROM lecturers WHERE id=? AND status='approved'").bind(me.sub).first();
      if (!lec) return err("Lecturer access revoked or not approved.", 403);
      if (path === "lecturer/dashboard" && method === "GET") {
        const { results: sessions } = await db.prepare("SELECT * FROM sessions ORDER BY id DESC LIMIT 30").all();
        const out = [];
        for (const s of sessions) {
          const { results: rows } = await db.prepare(
            "SELECT full_name, matric, signature, distance_m, status, flag_reason, source, created_at FROM checkins WHERE session_id=? ORDER BY full_name")
            .bind(s.id).all();
          out.push({ ...sessionPublic(s), checkins: rows,
            present_count: rows.filter((r) => r.status === "present").length });
        }
        const { results: notes } = await db.prepare(
          "SELECT id,kind,message,status,created_at FROM notifications WHERE lecturer_id=? ORDER BY id DESC LIMIT 50").bind(lec.id).all();
        return json({ ok: true, name: lec.full_name, sessions: out, notifications: notes });
      }
      return err("Not found.", 404);
    }

    // ---------------- Governor ----------------
    if (path === "governor/status" && method === "GET") {
      const g = await db.prepare("SELECT id FROM governor WHERE id=1").first();
      return json({ ok: true, pin_set: !!g });
    }
    if (path === "governor/setup" && method === "POST") {
      const g = await db.prepare("SELECT id FROM governor WHERE id=1").first();
      if (g) return err("Governor PIN is already set.", 409);
      const pin = String(body.pin || "");
      if (!/^\d{6,8}$/.test(pin)) return err("Governor PIN must be 6–8 digits.");
      const { hash, salt } = await hashSecret(pin);
      await db.prepare("INSERT INTO governor(id,pin_hash,pin_salt,created_at) VALUES(1,?,?,?)").bind(hash, salt, now()).run();
      await audit(db, "governor", "pin_set", "Governor PIN created");
      return json({ ok: true, token: await signToken(secret, { role: "governor", sub: 1 }) });
    }
    if (path === "governor/login" && method === "POST") {
      const g = await db.prepare("SELECT * FROM governor WHERE id=1").first();
      if (!g) return err("Governor PIN not set yet.", 404);
      if (g.locked_until > now()) return err("Governor login locked after wrong PINs. Try again later.", 423);
      if (!(await verifySecret(String(body.pin || ""), g.pin_hash, g.pin_salt))) {
        const fails = g.failed_attempts + 1;
        await db.prepare("UPDATE governor SET failed_attempts=?, locked_until=? WHERE id=1")
          .bind(fails, fails >= MAX_FAILS ? now() + LOCK_SECONDS : 0).run();
        await audit(db, "governor", "login_failed", `Wrong PIN (${fails})`);
        return err(`Wrong PIN. ${Math.max(0, MAX_FAILS - fails)} attempts left.`, 401);
      }
      await db.prepare("UPDATE governor SET failed_attempts=0, locked_until=0 WHERE id=1").run();
      return json({ ok: true, token: await signToken(secret, { role: "governor", sub: 1 }) });
    }

    if (path.startsWith("governor/")) {
      const me = await auth(request, env, "governor");
      if (!me) return err("Governor login required.", 401);

      if (path === "governor/overview" && method === "GET") {
        const one = async (sql) => (await db.prepare(sql).first()).n;
        return json({ ok: true,
          class_count: await one("SELECT COUNT(*) n FROM class_students"),
          pending_students: await one("SELECT COUNT(*) n FROM student_accounts WHERE status='pending'"),
          pending_lecturers: await one("SELECT COUNT(*) n FROM lecturers WHERE status='pending'"),
          pending_checkins: await one("SELECT COUNT(*) n FROM checkins WHERE status='pending'"),
          queued_notifications: await one("SELECT COUNT(*) n FROM notifications WHERE status='queued'"),
          sessions: (await db.prepare("SELECT * FROM sessions ORDER BY id DESC LIMIT 30").all()).results.map(sessionPublic),
        });
      }

      // Class list
      if (path === "governor/class-list" && method === "GET") {
        const { results } = await db.prepare(`SELECT c.matric, c.full_name, a.status AS account_status
          FROM class_students c LEFT JOIN student_accounts a ON a.matric=c.matric ORDER BY c.full_name`).all();
        return json({ ok: true, students: results });
      }
      if (path === "governor/class-list/import" && method === "POST") {
        const { rows, invalid } = parseClassList(body.text);
        let added = 0, skipped = 0;
        for (const r of rows) {
          const res = await db.prepare("INSERT OR IGNORE INTO class_students(matric,full_name,created_at) VALUES(?,?,?)")
            .bind(r.matric, r.full_name, now()).run();
          if (res.meta.changes) added++; else skipped++;
        }
        await audit(db, "governor", "class_list_import", `${added} added, ${skipped} already present, ${invalid.length} invalid lines`);
        return json({ ok: true, added, skipped, invalid });
      }
      if (path === "governor/class-list/remove" && method === "POST") {
        const matric = normaliseMatric(body.matric);
        await db.prepare("DELETE FROM class_students WHERE matric=?").bind(matric).run();
        await governorAction(db, "class_list_remove", `Governor removed ${matric} from the class list`);
        return json({ ok: true });
      }
      if (path === "governor/student/approve" && method === "POST") {
        const matric = normaliseMatric(body.matric);
        const acct = await db.prepare(`SELECT a.*, c.full_name FROM student_accounts a JOIN class_students c ON c.matric=a.matric WHERE a.matric=?`).bind(matric).first();
        if (!acct) return err("Student account not found.", 404);
        if (body.decision === "reject") {
          await db.prepare("DELETE FROM student_accounts WHERE matric=?").bind(matric).run();
          await governorAction(db, "student_reject", `Governor rejected first login of ${acct.full_name} (${matric})`);
        } else {
          await db.prepare("UPDATE student_accounts SET status='active', approved_at=? WHERE matric=?").bind(now(), matric).run();
          await governorAction(db, "student_approve", `Governor approved first login of ${acct.full_name} (${matric})`);
        }
        return json({ ok: true });
      }
      if (path === "governor/student/reset" && method === "POST") {
        const matric = normaliseMatric(body.matric);
        const acct = await db.prepare(`SELECT c.full_name FROM student_accounts a JOIN class_students c ON c.matric=a.matric WHERE a.matric=?`).bind(matric).first();
        if (!acct) return err("Student account not found.", 404);
        await db.prepare("DELETE FROM student_accounts WHERE matric=?").bind(matric).run();
        await governorAction(db, "student_reset", `Governor reset PIN/phone for ${acct.full_name} (${matric}) — student must set up again`);
        return json({ ok: true });
      }

      // Lecturers
      if (path === "governor/lecturers" && method === "GET") {
        const { results } = await db.prepare(
          "SELECT id,full_name,course,whatsapp,status,created_at FROM lecturers ORDER BY id DESC").all();
        return json({ ok: true, lecturers: results });
      }
      if (path === "governor/lecturer/decide" && method === "POST") {
        const lec = await db.prepare("SELECT * FROM lecturers WHERE id=?").bind(Number(body.id)).first();
        if (!lec) return err("Lecturer not found.", 404);
        const status = { approve: "approved", reject: "rejected", revoke: "revoked" }[body.decision];
        if (!status) return err("Invalid decision.");
        await db.prepare("UPDATE lecturers SET status=?, decided_at=? WHERE id=?").bind(status, now(), lec.id).run();
        await audit(db, "governor", `lecturer_${body.decision}`, `${lec.full_name} (${lec.course}) -> ${status}`);
        if (status === "approved") await notifyLecturers(db, "governor_action", `Lecturer approved: ${lec.full_name} can now view attendance.`);
        return json({ ok: true });
      }

      // Sessions
      if (path === "governor/session/open" && method === "POST") {
        const lat = Number(body.lat), lng = Number(body.lng);
        if (!String(body.course || "").trim()) return err("Enter the course code/name.");
        if (!Number.isFinite(lat) || !Number.isFinite(lng)) return err("Capture your current location in the lecture hall first.");
        const radius = Math.min(300, Math.max(30, Number(body.radius_m) || 60));
        const minutes = Math.min(60, Math.max(2, Number(body.minutes) || 10));
        const res = await db.prepare(`INSERT INTO sessions(course,venue,lecturer_name,centre_lat,centre_lng,radius_m,code_secret,opens_at,closes_at,created_at)
          VALUES(?,?,?,?,?,?,?,?,?,?)`)
          .bind(String(body.course).trim(), String(body.venue || ""), String(body.lecturer_name || ""),
            lat, lng, radius, randomHex(32), now(), now() + minutes * 60, now()).run();
        const s = await db.prepare("SELECT * FROM sessions WHERE id=?").bind(res.meta.last_row_id).first();
        await audit(db, "governor", "session_open", `${s.course} at ${s.venue || "venue"}, radius ${radius}m, ${minutes} min`);
        await notifyLecturers(db, "session_open",
          `Attendance open: ${s.course}${s.venue ? " at " + s.venue : ""} for ${minutes} minutes.`);
        return json({ ok: true, session: sessionPublic(s), code: await rotatingCode(s.code_secret), code_expires_in: secondsToNextCode() });
      }
      if (path === "governor/session" && method === "GET") {
        const s = await db.prepare("SELECT * FROM sessions WHERE id=?").bind(Number(url.searchParams.get("id"))).first();
        if (!s) return err("Session not found.", 404);
        if (!s.closed_at && now() >= s.closes_at) await closeSession(db, s, "window ended");
        const { results: rows } = await db.prepare(
          "SELECT * FROM checkins WHERE session_id=? ORDER BY status, full_name").bind(s.id).all();
        const fresh = await db.prepare("SELECT * FROM sessions WHERE id=?").bind(s.id).first();
        return json({ ok: true, session: sessionPublic(fresh), checkins: rows, server_now: now(),
          code: fresh.closed_at ? null : await rotatingCode(fresh.code_secret),
          code_expires_in: secondsToNextCode() });
      }
      if (path === "governor/session/close" && method === "POST") {
        const s = await db.prepare("SELECT * FROM sessions WHERE id=?").bind(Number(body.id)).first();
        if (!s) return err("Session not found.", 404);
        await closeSession(db, s, "governor closed it");
        return json({ ok: true });
      }
      if (path === "governor/session/manual-add" && method === "POST") {
        const s = await db.prepare("SELECT * FROM sessions WHERE id=?").bind(Number(body.session_id)).first();
        const matric = normaliseMatric(body.matric);
        const student = await db.prepare("SELECT * FROM class_students WHERE matric=?").bind(matric).first();
        if (!s) return err("Session not found.", 404);
        if (!student) return err("That matric is not on the class list.", 404);
        const acct = await db.prepare("SELECT signature FROM student_accounts WHERE matric=?").bind(matric).first();
        try {
          await db.prepare(`INSERT INTO checkins(session_id,matric,full_name,signature,distance_m,device_id,status,flag_reason,source,created_at)
            VALUES(?,?,?,?,NULL,'','present','Governor override','governor_override',?)`)
            .bind(s.id, matric, student.full_name, acct?.signature || "", now()).run();
        } catch { return err("Student already marked for this class.", 409); }
        await governorAction(db, "manual_add", `Governor manually added ${student.full_name} (${matric}) to ${s.course}`);
        return json({ ok: true });
      }
      if (path === "governor/checkin/decide" && method === "POST") {
        const c = await db.prepare(`SELECT c.*, s.course FROM checkins c JOIN sessions s ON s.id=c.session_id WHERE c.id=?`)
          .bind(Number(body.id)).first();
        if (!c) return err("Check-in not found.", 404);
        const status = body.decision === "approve" ? "present" : "rejected";
        await db.prepare("UPDATE checkins SET status=?, decided_at=? WHERE id=?").bind(status, now(), c.id).run();
        // Approving a new-phone check-in rebinds the account to that phone.
        if (status === "present" && c.device_id)
          await db.prepare("UPDATE student_accounts SET device_id=? WHERE matric=?").bind(c.device_id, c.matric).run();
        await governorAction(db, `checkin_${body.decision}`,
          `Governor ${body.decision === "approve" ? "approved" : "rejected"} ${c.full_name} (${c.matric}) for ${c.course}${c.flag_reason ? " — flag: " + c.flag_reason : ""}`);
        return json({ ok: true });
      }

      // Audit + notifications outbox
      if (path === "governor/audit" && method === "GET") {
        const { results } = await db.prepare("SELECT * FROM audit_log ORDER BY id DESC LIMIT 200").all();
        return json({ ok: true, audit: results });
      }
      if (path === "governor/notifications" && method === "GET") {
        const { results } = await db.prepare(`SELECT n.*, l.full_name AS lecturer_name, l.whatsapp
          FROM notifications n JOIN lecturers l ON l.id=n.lecturer_id ORDER BY n.id DESC LIMIT 100`).all();
        return json({ ok: true, notifications: results.map((n) => ({ ...n, wa_link: waLink(n.whatsapp, n.message) })) });
      }
      if (path === "governor/notification/sent" && method === "POST") {
        await db.prepare("UPDATE notifications SET status='sent', sent_at=? WHERE id=?").bind(now(), Number(body.id)).run();
        return json({ ok: true });
      }
      return err("Not found.", 404);
    }

    return err("Not found.", 404);
  } catch (e) {
    return err("Server error: " + (e?.message || "unknown"), 500);
  }
}
