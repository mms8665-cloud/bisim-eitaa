import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";

const [html, app, css] = await Promise.all([
  readFile(new URL("../index.html", import.meta.url), "utf8"),
  readFile(new URL("../app.js", import.meta.url), "utf8"),
  readFile(new URL("../style.css", import.meta.url), "utf8")
]);

function collectMatches(source, expression) {
  return [...source.matchAll(expression)].map((match) => match[1]);
}

test("frontend HTML contains unique element IDs", () => {
  const ids = collectMatches(html, / id="([^"]+)"/g);
  assert.ok(ids.length > 0, "expected the page to expose UI elements");
  assert.equal(new Set(ids).size, ids.length, "duplicate HTML id attributes were found");
});

test("every JavaScript element lookup resolves to an HTML element", () => {
  const htmlIds = new Set(collectMatches(html, / id="([^"]+)"/g));
  const appLookups = new Set(collectMatches(app, /getElementById[(]"([^"]+)"[)]/g));
  const missing = [...appLookups].filter((id) => !htmlIds.has(id));
  assert.deepEqual(missing, [], "JavaScript references missing HTML element IDs");
});

test("every HTML label points to an existing control", () => {
  const htmlIds = new Set(collectMatches(html, / id="([^"]+)"/g));
  const labelTargets = collectMatches(html, /<label[^>]*for="([^"]+)"/g);
  const missing = labelTargets.filter((id) => !htmlIds.has(id));
  assert.deepEqual(missing, [], "labels reference controls that do not exist");
});

test("HTML buttons declare their type explicitly", () => {
  const buttonsWithoutType = [...html.matchAll(/<button[^>]*>/g)]
    .map((match) => match[0])
    .filter((button) => !button.includes("type="));
  assert.deepEqual(buttonsWithoutType, []);
});

test("frontend avoids unsafe HTML injection and persistent session-token storage", () => {
  assert.doesNotMatch(app, /(?:innerHTML|outerHTML|insertAdjacentHTML|eval|new Function)/);
  assert.doesNotMatch(app, /(?:localStorage|sessionStorage)/);
});

test("page loads the local configuration and application scripts", () => {
  assert.ok(html.includes('src="./config.js"'));
  assert.ok(html.includes('src="./app.js"'));
});

test("page loads a non-empty external stylesheet", () => {
  assert.equal((html.match(/<link\b[^>]*rel="stylesheet"[^>]*>/g) || []).length, 1);
  assert.match(html, /<link\b[^>]*href="\.\/style\.css"[^>]*>/);
  assert.ok(css.trim().length > 0, "style.css must not be empty");
});

test("frontend HTML does not reintroduce inline scripts, handlers, or styles", () => {
  assert.doesNotMatch(html, /<script\b(?![^>]*\bsrc\s*=)[^>]*>/i);
  assert.doesNotMatch(html, /\son[a-z]+\s*=/i);
  assert.doesNotMatch(html, /\sstyle\s*=/i);
});

test("public group discovery UI exposes search and membership handoff controls", () => {
  for (const id of [
    "public-group-discovery", "public-group-search-form", "public-group-search",
    "public-group-search-button", "public-group-search-message", "public-group-results",
    "load-more-public-groups-button"
  ]) {
    assert.ok(html.includes('id="' + id + '"'), "missing discovery UI element: " + id);
  }
  assert.ok(app.includes('"/api/v1/groups/discover?q="'));
  assert.ok(app.includes("loadMorePublicGroupsButton.addEventListener"));
  assert.ok(app.includes('"&offset="'));
  assert.ok(app.includes("publicGroupsNextOffset = result.nextOffset"));
  assert.ok(app.includes("renderPublicGroups(result.groups, true)"));
  assert.ok(app.includes("requestGroupIdInput.value = group.id"));
  assert.ok(app.includes('document.createElement("article")'));
  assert.ok(app.includes("title.textContent = group.name"));
  assert.equal(app.includes("insertAdjacentHTML"), false);
  assert.equal(app.includes("innerHTML"), false);
});

test("native Eitaa BackButton is hidden on the root screen without forcing app closure", () => {
  assert.ok(app.includes("const backButton = webApp.BackButton"));
  assert.ok(app.includes('typeof backButton.hide === "function") backButton.hide()'));
  assert.equal(app.includes("backButtonClicked"), false);
  assert.equal(app.includes("webApp.close()"), false);
});

test("invitation start parameters are consumed only from the verified authentication response", () => {
  assert.match(app, /result\.startParam/);
  assert.match(app, /inviteTokenInput\.value = result\.startParam/);
  assert.match(app, /\^\[A-Za-z0-9_-\]\{43\}\$/);
  assert.ok(app.includes("کد دعوت از پیوند برنامک دریافت شد"));
});

test("first-login welcome panel is hidden by default and safely toggled by authenticated server result", () => {
  assert.match(html, /id="welcome-message"[^>]*hidden/);
  assert.match(html, /سلام! خوش اومدی به بیسیم ایتا/);
  assert.match(html, /قابلیت مکالمه صوتی هنوز در حال تکمیل است/);
  assert.match(app, /welcomeMessage\.hidden = result\.isNewUser !== true/);
  assert.match(app, /result\.welcomeMessageStatus !== "pending"/);
  assert.match(app, /result\.welcomeMessageStatus !== "pending"/);
  assert.match(app, /result\.welcomeMessageStatus !== "unknown"/);
});

test("frontend avoids dynamic code execution and runtime script injection", () => {
  assert.doesNotMatch(app, /\beval\s*\(/);
  assert.doesNotMatch(app, /\bnew\s+Function\b/);
  assert.doesNotMatch(app, /document\.createElement\s*\(\s*["']script["']\s*\)/i);
  assert.doesNotMatch(app, /\b(?:WebSocket|EventSource|Worker|SharedWorker)\s*\(/);
});


test("account deletion UI requires explicit confirmation and calls the authenticated deletion endpoint", () => {
  for (const id of [
    "delete-account-title", "confirm-account-deletion",
    "delete-account-button", "delete-account-message"
  ]) {
    assert.ok(html.includes('id="' + id + '"'), "missing account deletion UI element: " + id);
  }
  assert.match(html, /id="delete-account-button"[^>]*disabled/);
  assert.match(html, /id="confirm-account-deletion"[^>]*type="checkbox"/);
  assert.match(app, /apiRequest\("\/api\/v1\/me\/delete"/);
  assert.match(app, /JSON\.stringify\(\{ confirm: true \}\)/);
  assert.match(app, /confirmAccountDeletion\.checked/);
  assert.match(app, /sessionToken = ""/);
  assert.match(css, /\.danger-button/);
});


test("membership request list exposes a hidden load-more control and requests offset pages", () => {
  assert.match(html, /id="load-more-requests-button"[^>]*hidden/);
  assert.ok(app.includes('"/api/v1/groups/" + encodeURIComponent(groupId) + "/requests?offset="'));
  assert.ok(app.includes("loadMoreRequestsButton.addEventListener"));
  assert.ok(app.includes("membershipRequestsNextOffset = result.nextOffset"));
  assert.ok(app.includes("pendingRequestList.childElementCount"));
});

test("removed and banned member lists expose pagination controls and request bounded pages", () => {
  for (const id of ["load-more-banned-members-button", "load-more-removed-members-button"]) {
    assert.ok(html.includes('id="' + id + '"'), "missing pagination control: " + id);
    assert.match(html, new RegExp('id="' + id + '"[^>]*hidden'));
  }
  assert.ok(app.includes("removed-members?offset="));
  assert.ok(app.includes("banned-members?offset="));
  assert.ok(app.includes("loadMoreRemovedMembersButton.addEventListener"));
  assert.ok(app.includes("loadMoreBannedMembersButton.addEventListener"));
  assert.ok(app.includes("result.nextOffset"));
});
