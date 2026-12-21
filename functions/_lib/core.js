// Core helpers: crypto, tokens, rotating codes, distance, parsing.
// Pure functions where possible so tests/core.test.mjs can import them in Node.

const enc = new TextEncoder();
const dec = new TextDecoder();

export const now = () => Math.floor(Date.now() / 1000);

export function json(data, status = 200) {
  return new Response(JSON.stringify(data), {
    status,
    headers: { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" },
  });
}
export const err = (message, status = 400, extra = {}) => json({ ok: false, error: message, ...extra }, status);

export const normaliseMatric = (m) => String(m || "").toUpperCase().replace(/[\s-]/g, "").trim();
export const normaliseName = (n) => String(n || "").toLowerCase().replace(/[^a-z ]/g, " ").replace(/\s+/g, " ").trim();

/** Name match: every word of the shorter name appears in the longer (order-free). */
export function namesMatch(a, b) {
  const wa = normaliseName(a).split(" ").filter(Boolean);
  const wb = normaliseName(b).split(" ").filter(Boolean);
  if (!wa.length || !wb.length) return false;
  const [short, long] = wa.length <= wb.length ? [wa, wb] : [wb, wa];
  return short.every((w) => long.includes(w));
}

export function haversineM(lat1, lng1, lat2, lng2) {
  const R = 6371000, rad = (d) => (d * Math.PI) / 180;
  const dLat = rad(lat2 - lat1), dLng = rad(lng2 - lng1);
  const h = Math.sin(dLat / 2) ** 2 + Math.cos(rad(lat1)) * Math.cos(rad(lat2)) * Math.sin(dLng / 2) ** 2;
  return Math.round(2 * R * Math.asin(Math.sqrt(h)));
}

function b64url(bytes) {
  let s = "";
  for (const b of new Uint8Array(bytes)) s += String.fromCharCode(b);
  return btoa(s).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}
function b64urlDecode(str) {
  const s = str.replace(/-/g, "+").replace(/_/g, "/").padEnd(Math.ceil(str.length / 4) * 4, "=");
  return Uint8Array.from(atob(s), (c) => c.charCodeAt(0));
}
export const randomHex = (n = 16) => [...crypto.getRandomValues(new Uint8Array(n))].map((b) => b.toString(16).padStart(2, "0")).join("");

async function pbkdf2(secret, saltHex, iterations = 60000) {
  const key = await crypto.subtle.importKey("raw", enc.encode(secret), "PBKDF2", false, ["deriveBits"]);
  const salt = Uint8Array.from(saltHex.match(/../g).map((h) => parseInt(h, 16)));
  const bits = await crypto.subtle.deriveBits({ name: "PBKDF2", hash: "SHA-256", salt, iterations }, key, 256);
  return b64url(bits);
}
export async function hashSecret(secret) {
  const salt = randomHex(16);
  return { hash: await pbkdf2(secret, salt), salt };
}
export async function verifySecret(secret, hash, salt) {
  const candidate = await pbkdf2(secret, salt);
  if (candidate.length !== hash.length) return false;
  let diff = 0;
  for (let i = 0; i < hash.length; i++) diff |= candidate.charCodeAt(i) ^ hash.charCodeAt(i);
  return diff === 0;
}

async function hmac(secret, message) {
  const key = await crypto.subtle.importKey("raw", enc.encode(secret), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  return crypto.subtle.sign("HMAC", key, enc.encode(message));
}

/** Signed token: base64url(payload).base64url(HMAC). Payload: {role, sub, exp} */
export async function signToken(secret, payload, ttlSeconds = 12 * 3600) {
  const body = b64url(enc.encode(JSON.stringify({ ...payload, exp: now() + ttlSeconds })));
  return `${body}.${b64url(await hmac(secret, body))}`;
}
export async function verifyToken(secret, token, role) {
  try {
    const [body, sig] = String(token || "").split(".");
    if (!body || !sig) return null;
    const expected = b64url(await hmac(secret, body));
    if (sig.length !== expected.length) return null;
    let diff = 0;
    for (let i = 0; i < sig.length; i++) diff |= sig.charCodeAt(i) ^ expected.charCodeAt(i);
    if (diff !== 0) return null;
    const payload = JSON.parse(dec.decode(b64urlDecode(body)));
    if (payload.exp < now() || (role && payload.role !== role)) return null;
    return payload;
  } catch { return null; }
}

/** Rotating 6-digit class code: HMAC(sessionSecret, 30s window) mod 1e6. Server-side only. */
export async function rotatingCode(sessionSecret, atSeconds = now()) {
  const window = Math.floor(atSeconds / 30);
  const sig = new Uint8Array(await hmac(sessionSecret, `code:${window}`));
  const n = ((sig[0] << 24) | (sig[1] << 16) | (sig[2] << 8) | sig[3]) >>> 0;
  return String(n % 1000000).padStart(6, "0");
}
export async function codeIsValid(sessionSecret, submitted, atSeconds = now()) {
  const code = String(submitted || "").trim();
  if (!/^\d{6}$/.test(code)) return false;
  // Accept current window and the previous one (student typing as it rotates).
  return code === (await rotatingCode(sessionSecret, atSeconds)) ||
         code === (await rotatingCode(sessionSecret, atSeconds - 30));
}
export const secondsToNextCode = (atSeconds = now()) => 30 - (atSeconds % 30);

/** Parse pasted class list: lines of "Full Name, MATRIC" (comma/tab/semicolon, either order). */
export function parseClassList(text) {
  const rows = [], invalid = [];
  for (const raw of String(text || "").split(/\r?\n/)) {
    const line = raw.trim();
    if (!line) continue;
    const parts = line.split(/[,;\t]/).map((p) => p.trim().replace(/^"|"$/g, "")).filter(Boolean);
    if (parts.length < 2) { invalid.push(line); continue; }
    // Matric = part containing a digit; name = the other (longest text part).
    const matricPart = parts.find((p) => /\d/.test(p) && normaliseMatric(p).length >= 5);
    const namePart = parts.filter((p) => p !== matricPart).sort((a, b) => b.length - a.length)[0];
    if (!matricPart || !namePart || /^(full ?name|name|matric)/i.test(namePart)) {
      if (!/^(full ?name|name|matric)/i.test(line)) invalid.push(line);
      continue;
    }
    rows.push({ full_name: namePart.replace(/\s+/g, " "), matric: normaliseMatric(matricPart) });
  }
  const seen = new Set(), deduped = [];
  for (const r of rows) if (!seen.has(r.matric)) { seen.add(r.matric); deduped.push(r); }
  return { rows: deduped, invalid };
}

export const isValidSignature = (s) =>
  typeof s === "string" && s.startsWith("data:image/png;base64,") && s.length > 500 && s.length <= 200000;

export const waLink = (phone, message) =>
  `https://wa.me/${String(phone || "").replace(/\D/g, "")}?text=${encodeURIComponent(message)}`;

export function fmtTime(epochSeconds) {
  return new Date(epochSeconds * 1000).toLocaleString("en-GB", { timeZone: "Africa/Lagos", hour12: true });
}
