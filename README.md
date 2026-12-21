# Department Attendance — Financial Technology, FUTA

Attendance web app where nobody marks from home: the class governor opens a
session in the lecture hall (GPS centre + radius), students check in with a
rotating 6-digit code shown only in class, and anyone outside the radius is
hard-blocked. Three separate roles — **student**, **governor**, **lecturer** —
enforced on the server.

**Stack (all Cloudflare free tier):** Pages (static frontend, no build step) +
Pages Functions (`functions/api/`) + D1 database.

## Roles

- **Student** — can only register/login if name + matric are on the class list
  the governor imported. First login: sets a 4-digit PIN, signs with a finger
  on the phone screen, governor approves once. Then: matric + PIN, tap
  *Mark Attendance*, enter the class code. GPS + signature attach automatically.
- **Governor** — PIN set on first use (set it before sharing the link).
  Dashboard: overview, open/close sessions, live present list with signatures,
  review queue for flagged check-ins, class-list import, lecturer approvals,
  WhatsApp notifications outbox, audit log, CSV export, spot-check.
- **Lecturer** — creates their own account and login code (never asks the
  governor for a code); appears as *Pending* on the governor dashboard;
  after approval, read-only view of sessions/present lists. Never sees the
  class code. Every governor favour action (manual add, approve, reject,
  reset, revoke) creates a WhatsApp notification for approved lecturers.

## Anti-proxy layers

1. Rotating code (30s), generated/verified server-side only, shown only on
   the governor's screen — a screenshot expires almost immediately.
2. GPS hard-block: outside the session radius →
   *"You cannot mark attendance unless you are in class"* (+ distance shown).
3. Class-list database: outsiders cannot log in at all.
4. Device binding per matric; new phone or one phone marking two matrics →
   held pending governor approval.
5. Finger signature attached to every check-in.
6. Full audit log, including blocked attempts; lecturer notifications for
   every governor override.

## Deploy: GitHub → Cloudflare Pages

### 1. Push to GitHub
Create an empty repo on GitHub (e.g. `department-attendance`), then:

```bash
git remote add origin https://github.com/<your-username>/department-attendance.git
git push -u origin main
```

### 2. Create the D1 database (one time)
```bash
npm install -g wrangler   # or: npx wrangler ...
wrangler login
wrangler d1 create department-attendance
```
Copy the printed `database_id` into `wrangler.toml` (replace
`REPLACE_WITH_YOUR_D1_DATABASE_ID`), commit and push.

### 3. Create tables
```bash
wrangler d1 execute department-attendance --remote --file=migrations/schema.sql
```

### 4. Connect the repo to Cloudflare Pages
Cloudflare dashboard → **Workers & Pages → Create → Pages → Connect to Git** →
pick the repo. Settings:
- Framework preset: **None**
- Build command: *(leave empty)*
- Build output directory: **`public`**

Deploy. Then in the Pages project → **Settings → Functions → D1 database
bindings**: add binding name **`DB`** → `department-attendance`.
(If you connected the repo before editing `wrangler.toml`, the binding in
`wrangler.toml` is picked up automatically on the next deploy.)

### 5. Set the token secret
```bash
openssl rand -hex 32
wrangler pages secret put TOKEN_SECRET   # paste the generated value
```
Or dashboard → Pages project → Settings → Environment variables → add
`TOKEN_SECRET` (Production). Redeploy after adding.

### 6. First run (order matters)
1. Open the site, scroll to footer → **Governor login** → set the governor PIN
   *before* sharing the link with anyone.
2. Governor → **Class list** → paste the whole class (`Full Name, Matric` per line).
3. Share the link with students and lecturers. Students register + sign;
   governor approves first logins. Lecturers register themselves; governor approves.
4. In class: Governor → Sessions → *Use my current location & open*. The code
   shows on the governor's phone; students see the LIVE banner pop up.

## Local development

```bash
npm install
wrangler d1 execute department-attendance --local --file=migrations/schema.sql
echo 'TOKEN_SECRET=local-dev-secret' > .dev.vars
npm run dev          # wrangler pages dev public
npm test             # core logic tests (code rotation, distance, parsing, tokens)
```

## WhatsApp notifications

Notifications are written to an outbox table; the governor sends each with one
tap via a `wa.me` link (Notifications tab), and lecturers see them in their
dashboard. To make sending fully automatic later, plug a WhatsApp Business
API sender into `notifyLecturers()` in `functions/api/[[path]].js` — the
message rows and recipients are already structured for it.

## Security notes

- PINs/codes hashed with PBKDF2-HMAC-SHA256 + per-user salt (Web Crypto).
- Session tokens are HMAC-signed, role-scoped, 12h expiry.
- All checks (code, distance, window, class list, device) run server-side;
  the student page never receives the code or governor data.
- Rate limits + lockouts on governor PIN, student PIN, lecturer code and
  class-code attempts.
- Known limits: fake-GPS apps and a classmate relaying the code within 30s
  cannot be fully prevented by any web app — device binding, signatures,
  spot-checks, the audit log and lecturer notifications make it visible.
