import test from "node:test";
import assert from "node:assert/strict";
import {
  readSessionCookie,
  serializeClearedSessionCookie,
  serializeSessionCookie,
  SESSION_COOKIE
} from "./session-cookie.js";

const token = "A".repeat(43);

test("session cookie is host-only, HttpOnly, Secure and cross-site compatible", () => {
  const value = serializeSessionCookie(token);
  assert.equal(value, `${SESSION_COOKIE}=${token}; Path=/; Max-Age=604800; HttpOnly; Secure; SameSite=None`);
  assert.doesNotMatch(value, /Domain=/i);
});

test("session cookie supports an explicit same-site policy", () => {
  assert.match(serializeSessionCookie(token, { sameSite: "Lax" }), /SameSite=Lax$/);
  assert.match(serializeSessionCookie(token, { sameSite: "Strict" }), /SameSite=Strict$/);
});

test("session cookie rejects malformed tokens, lifetime and SameSite policy", () => {
  assert.throws(() => serializeSessionCookie("bad"), /Invalid session token/);
  assert.throws(() => serializeSessionCookie(token, { maxAgeSeconds: 0 }), /Invalid session cookie lifetime/);
  assert.throws(() => serializeSessionCookie(token, { maxAgeSeconds: 604801 }), /Invalid session cookie lifetime/);
  assert.throws(() => serializeSessionCookie(token, { sameSite: "None; Domain=evil.test" }), /Invalid SameSite policy/);
});

test("clearing cookie preserves security attributes and expires immediately", () => {
  const value = serializeClearedSessionCookie();
  assert.equal(value, `${SESSION_COOKIE}=; Path=/; Max-Age=0; HttpOnly; Secure; SameSite=None`);
});

test("cookie parser reads a single session cookie among unrelated cookies", () => {
  assert.equal(readSessionCookie(`theme=dark; ${SESSION_COOKIE}=${token}; lang=fa`), token);
});

test("cookie parser rejects duplicate, malformed and oversized session cookies", () => {
  assert.equal(readSessionCookie(`${SESSION_COOKIE}=${token}; ${SESSION_COOKIE}=${token}`), null);
  assert.equal(readSessionCookie(`${SESSION_COOKIE}=bad`), null);
  assert.equal(readSessionCookie("x".repeat(8193)), null);
  assert.equal(readSessionCookie(undefined), null);
});
