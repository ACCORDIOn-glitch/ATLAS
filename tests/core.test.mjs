// Local tests for core logic: node tests/core.test.mjs  (Node 18+, Web Crypto built in)
import assert from "node:assert";
import {
  haversineM, namesMatch, normaliseMatric, parseClassList,
  hashSecret, verifySecret, signToken, verifyToken, rotatingCode, codeIsValid, isValidSignature,
} from "../functions/_lib/core.js";

// Distance: FUTA main campus (7.3070,5.1397) to ~1.8km away point
assert.equal(haversineM(7.3070, 5.1397, 7.3070, 5.1397), 0);
const far = haversineM(7.3070, 5.1397, 7.3230, 5.1397);
assert.ok(far > 1700 && far < 1900, `far distance ${far}`);
const near = haversineM(7.3070, 5.1397, 7.3072, 5.1399);
assert.ok(near < 60, `near distance ${near}`);

// Name / matric matching
assert.equal(normaliseMatric(" fst/24/1001 "), "FST/24/1001");
assert.ok(namesMatch("Okafor Adaeze", "Adaeze Okafor"));
assert.ok(!namesMatch("Adaeze Bello", "Adaeze Okafor"));

// Class list parsing (comma, tab, matric-first, header, duplicates, invalid)
const { rows, invalid } = parseClassList([
  "Full Name, Matric Number",
  "Adaeze Okafor, FST/24/1001",
  "FST/24/1002\tBola Adeyemi",
  "Adaeze Okafor, FST/24/1001",
  "garbage line",
].join("\n"));
assert.equal(rows.length, 2);
assert.equal(rows[0].matric, "FST/24/1001");
assert.equal(invalid.length, 1);

// PIN hashing
const { hash, salt } = await hashSecret("1234");
assert.ok(await verifySecret("1234", hash, salt));
assert.ok(!(await verifySecret("9999", hash, salt)));

// Role tokens: student token must not verify as governor
const tok = await signToken("test-secret", { role: "student", sub: "FST/24/1001" });
assert.equal((await verifyToken("test-secret", tok, "student")).sub, "FST/24/1001");
assert.equal(await verifyToken("test-secret", tok, "governor"), null);
assert.equal(await verifyToken("wrong-secret", tok, "student"), null);
assert.equal(await verifyToken("test-secret", tok + "x", "student"), null);

// Rotating code: stable inside a 30s window, changes next window, grace for previous
const t = 1_800_000_000; // fixed epoch
const code = await rotatingCode("session-secret", t);
assert.match(code, /^\d{6}$/);
assert.equal(code, await rotatingCode("session-secret", t + 5));
assert.ok(await codeIsValid("session-secret", code, t + 35)); // previous-window grace
assert.ok(!(await codeIsValid("session-secret", code, t + 300))); // expired
assert.ok(!(await codeIsValid("other-secret", code, t)));
assert.ok(!(await codeIsValid("session-secret", "12345", t)));

// Signature validation
assert.ok(!isValidSignature("Adaeze Okafor"));
assert.ok(isValidSignature("data:image/png;base64," + "A".repeat(1000)));

console.log("All core tests passed.");
