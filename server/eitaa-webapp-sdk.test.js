import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";

const app = await readFile(new URL("../app.js", import.meta.url), "utf8");
const html = await readFile(new URL("../index.html", import.meta.url), "utf8");
const css = await readFile(new URL("../style.css", import.meta.url), "utf8");

test("official Eitaa SDK loads before app configuration", () => {
  const sdk = html.indexOf("https://developer.eitaa.com/eitaa-web-app.js");
  const config = html.indexOf("./config.js");
  assert.notEqual(sdk, -1);
  assert.notEqual(config, -1);
  assert.ok(sdk < config);
});

test("Eitaa ready is deferred until authentication preparation finishes", () => {
  const start = app.indexOf("async function authenticate()");
  const end = app.indexOf('\n  document.getElementById("logout-button")', start);
  assert.ok(start >= 0 && end > start);
  const authenticate = app.slice(start, end);
  assert.match(authenticate, /await loadMyGroup\(\)/);
  const readyIndex = authenticate.indexOf("notifyEitaaReady()");
  const networkIndex = authenticate.indexOf("fetch(apiBase");
  assert.ok(readyIndex >= 0 && networkIndex > readyIndex,
    "Eitaa loader must be dismissed before waiting for backend network calls.");
  assert.match(app, /function notifyEitaaReady\(\)/);
});

test("write permission is requested only after an explicit user click", () => {
  assert.match(html, /id="request-write-access-button"/);
  assert.match(app, /writeAccessButton\.addEventListener\("click", requestEitaaWriteAccess\)/);
  assert.match(app, /webApp\.requestWriteAccess\(granted =>/);
  assert.match(app, /writeAccessRequested/);
  assert.match(app, /void sendEitaaWelcomeMessage\(\)/);
  assert.match(app, /apiRequest\("\/api\/v1\/me\/welcome-message"/);
});

test("SDK theme, viewport and safe-area events are handled", () => {
  for (const event of [
    "themeChanged",
    "viewportChanged",
    "safeAreaChanged",
    "contentSafeAreaChanged"
  ]) {
    assert.ok(app.includes('onEvent("' + event + '"'));
  }
  for (const side of ["top", "right", "bottom", "left"]) {
    assert.ok(css.includes("--tg-safe-area-inset-" + side));
    assert.ok(css.includes("--tg-content-safe-area-inset-" + side));
    assert.ok(css.includes("env(safe-area-inset-" + side));
  }
});

test("untrusted initDataUnsafe is not used by the frontend", () => {
  assert.doesNotMatch(app, /initDataUnsafe/);
  assert.match(app, /webApp\.initData/);
});
