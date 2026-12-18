import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";

const [html, app] = await Promise.all([
  readFile(new URL("../index.html", import.meta.url), "utf8"),
  readFile(new URL("../app.js", import.meta.url), "utf8")
]);

function collectMatches(source, expression) {
  return [...source.matchAll(expression)].map((match) => match[1]);
}

test("frontend HTML contains unique element IDs", () => {
  const ids = collectMatches(html, /\\s id=["']([^"']+)["']/g);
  assert.ok(ids.length > 0, "expected the page to expose UI elements");
  assert.equal(new Set(ids).size, ids.length, "duplicate HTML id attributes were found");
});

test("every JavaScript element lookup resolves to an HTML element", () => {
  const htmlIds = new Set(collectMatches(html, /\\s id=["']([^"']+)["']/g));
  const appLookups = new Set(collectMatches(app, /getElementById\\(["']([^"']+)["']\\)/g));
  const missing = [...appLookups].filter((id) => !htmlIds.has(id));
  assert.deepEqual(missing, [], "JavaScript references missing HTML element IDs");
});

test("every HTML label points to an existing control", () => {
  const htmlIds = new Set(collectMatches(html, /\\s id=["']([^"']+)["']/g));
  const labelTargets = collectMatches(html, /<label\\b[^>]*\\bfor=["']([^"']+)["'][^>]*>/g);
  const missing = labelTargets.filter((id) => !htmlIds.has(id));
  assert.deepEqual(missing, [], "labels reference controls that do not exist");
});

test("HTML buttons declare their type explicitly", () => {
  const buttonsWithoutType = [...html.matchAll(/<button\\b(?![^>]*\\btype=)[^>]*>/g)]
    .map((match) => match[0]);
  assert.deepEqual(buttonsWithoutType, []);
});

test("frontend avoids unsafe HTML injection and persistent session-token storage", () => {
  assert.doesNotMatch(app, /(?:innerHTML|outerHTML|insertAdjacentHTML|\\beval\\s*\\(|new\\s+Function\\s*\\()/);
  assert.doesNotMatch(app, /(?:localStorage|sessionStorage)/);
});

test("page loads the local configuration and application scripts", () => {
  assert.match(html, /<script\\b[^>]*src=["']\\.\\/config\\.js["'][^>]*>/);
  assert.match(html, /<script\\b[^>]*src=["']\\.\\/app\\.js["'][^>]*>/);
});
