import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";

const [server, client, inventory, routeGuard] = await Promise.all([
  readFile(new URL("./server.js", import.meta.url), "utf8"),
  readFile(new URL("../app.js", import.meta.url), "utf8"),
  readFile(new URL("../AUTH_ROUTE_INVENTORY.md", import.meta.url), "utf8"),
  readFile(new URL("./cookie-session-route-guard.js", import.meta.url), "utf8")
]);

const expectedRegexRoutes = [
  String.raw`^\/api\/v1\/groups\/([^/]+)\/invites$`,
  String.raw`^\/api\/v1\/groups\/([^/]+)\/requests\/([^/]+)\/decision$`,
  String.raw`^\/api\/v1\/groups\/([^/]+)\/requests$`,
  String.raw`^\/api\/v1\/groups\/([^/]+)\/leave$`,
  String.raw`^\/api\/v1\/groups\/([^/]+)\/removed-members  String.raw`^\/api\/v1\/groups\/([^/]+)\/removed-,,
  String.raw`^\/api\/v1\/me\/notifications\/([^/]+)\/read$`
  String.raw`^\/api\/v1\/groups\/([^/]+)\/banned-members$`,
  String.raw`^\/api\/v1\/groups\/([^/]+)\/members\/([^/]+)\/action$`,
  String.raw`^\/api\/v1\/groups\/([^/]+)\/members$`
];

const expectedExactRoutes = [
  "/health",
  "/health/ready",
  "/api/v1/status",
  "/api/v1/auth/eitaa",
  "/api/v1/groups/discover",
  "/api/v1/groups/mine",
  "/api/v1/groups",
  "/api/v1/me/delete",
  "/api/v1/me/notifications",
  "/api/v1/me/welcome-message",
  "/api/v1/me",
  "/api/v1/auth/logout",
  "/api/v1/invites/accept"
];

const documentedRoutes = [
  "/health", "/health/ready", "/api/v1/status", "/api/v1/auth/eitaa",
  "/api/v1/groups/discover", "/api/v1/groups/:groupId/invites",
  "/api/v1/invites/accept",
  "/api/v1/groups/:groupId/requests/:requestId/decision",
  "/api/v1/groups/:groupId/requests", "/api/v1/groups/:groupId/leave",
  "/api/v1/groups/:groupId/removed-members",
  "/api/v1/groups/:groupId/banned-members",
  "/api/v1/groups/:groupId/members/:memberId/action",
  "/api/v1/groups/:groupId/members", "/api/v1/groups/mine",
  "/api/v1/groups", "/api/v1/me/delete", "/api/v1/me/welcome-message", "/api/v1/me",
  "/api/v1/auth/logout",
  "/api/v1/me/notifications",
  "/api/v1/me/notifications/:notificationId/read"
];

function sorted(values) {
  return [...new Set(values)].sort();
}

test("server route declarations match the reviewed route inventory", () => {
  const regexRoutes = [...server.matchAll(/=\s*\/(\^.*?\$)\/\.exec\(requestPath\)/g)]
    .map((match) => match[1]);
  assert.deepEqual(sorted(regexRoutes), sorted(expectedRegexRoutes),
    "A regex route was added, removed, or changed; review and update this test and AUTH_ROUTE_INVENTORY.md.");

  const exactRoutes = [...server.matchAll(/(?:request\.url|requestPath)\s*===\s*"([^"]+)"/g)]
    .map((match) => match[1]);
  assert.deepEqual(sorted(exactRoutes), sorted(expectedExactRoutes),
    "An exact route was added, removed, or changed; review and update this test and AUTH_ROUTE_INVENTORY.md.");

  for (const route of documentedRoutes) {
    assert.ok(inventory.includes(`| GET | \`${route}\` |`) || inventory.includes(`| POST | \`${route}\` |`),
      `Route missing from AUTH_ROUTE_INVENTORY.md: ${route}`);
  }
});

test("every frontend state-changing API call site is represented in the route inventory", () => {
  const expectedClientCalls = [
    ["/api/v1/groups", "POST"],
    ["/api/v1/invites/accept", "POST"],
    ["/api/v1/groups/", "POST"], // member actions, invite creation, leave, requests, decisions
    ["/api/v1/auth/logout", "POST"],
    ["/api/v1/me/delete", "POST"],
    ["/api/v1/me/welcome-message", "POST"],
    ["/api/v1/me/notifications/", "POST"]
  ];

  for (const [path, method] of expectedClientCalls) {
    assert.ok(client.includes(path), `Frontend call-site marker missing: ${method} ${path}`);
  }

  const mutatingInventoryRoutes = [
    "/api/v1/groups", "/api/v1/invites/accept",
    "/api/v1/groups/:groupId/invites",
    "/api/v1/groups/:groupId/requests/:requestId/decision",
    "/api/v1/groups/:groupId/requests", "/api/v1/groups/:groupId/leave",
    "/api/v1/groups/:groupId/members/:memberId/action",
    "/api/v1/me/delete", "/api/v1/me/welcome-message", "/api/v1/me/notifications/:notificationId/read", "/api/v1/auth/logout"
  ];
  for (const route of mutatingInventoryRoutes) {
    assert.ok(inventory.includes(`| POST | \`${route}\` |`),
      `Mutating route missing POST/CSRF migration classification: ${route}`);
  }

  assert.match(client, /fetch\(apiBase \+ "\/api\/v1\/auth\/eitaa"/,
    "Eitaa login is a separate direct fetch and must remain covered by migration review.");
  assert.match(client, /credentials:\s*"omit"/,
    "This test assumes the current Bearer-mode frontend; update deliberately during cookie migration.");
});

test("every private HTTP method is explicitly classified in the cookie migration inventory", () => {
  const expected = [
    ["POST", "/api/v1/groups/:groupId/invites", "Cookie session + Origin + CSRF"],
    ["POST", "/api/v1/invites/accept", "Cookie session + Origin + CSRF"],
    ["POST", "/api/v1/groups/:groupId/requests/:requestId/decision", "Cookie session + Origin + CSRF"],
    ["GET", "/api/v1/groups/:groupId/requests", "Cookie session; no CSRF"],
    ["POST", "/api/v1/groups/:groupId/requests", "Cookie session + Origin + CSRF"],
    ["POST", "/api/v1/groups/:groupId/leave", "Cookie session + Origin + CSRF"],
    ["GET", "/api/v1/groups/:groupId/removed-members", "Cookie session; no CSRF"],
    ["GET", "/api/v1/groups/:groupId/banned-members", "Cookie session; no CSRF"],
    ["POST", "/api/v1/groups/:groupId/members/:memberId/action", "Cookie session + Origin + CSRF"],
    ["GET", "/api/v1/groups/:groupId/members", "Cookie session; no CSRF"],
    ["GET", "/api/v1/groups/mine", "Cookie session; no CSRF"],
    ["POST", "/api/v1/groups", "Cookie session + Origin + CSRF"],
    ["POST", "/api/v1/me/delete", "Cookie session + Origin + CSRF"],
    ["POST", "/api/v1/me/welcome-message", "Cookie session + Origin + CSRF"],
    ["GET", "/api/v1/me", "Cookie session; no CSRF"],
    ["GET", "/api/v1/me/notifications", "Cookie session; no CSRF"],
    ["POST", "/api/v1/me/notifications/:notificationId/read", "Cookie session + Origin + CSRF"],
    ["POST", "/api/v1/auth/logout", "Cookie session + Origin + CSRF"]
  ];

  const rows = inventory.split("\n").filter(line => line.startsWith("| "));
  for (const [method, route, requirement] of expected) {
    const row = rows.find(line =>
      line.startsWith(`| ${method} |`) &&
      line.includes(String.fromCharCode(96) + route + String.fromCharCode(96))
    );
    assert.ok(row, `Missing private route method classification: ${method} ${route}`);
    assert.ok(row.includes("Bearer session"), `Current access changed unexpectedly: ${method} ${route}`);
    assert.ok(row.includes(requirement), `Incorrect cookie requirement: ${method} ${route}`);
  }
  assert.equal(expected.length, 18, "The private route/method matrix must remain complete.");
});

test("legacy private-route authentication coverage remains complete until cookie migration", () => {
  const bearerReads = [...server.matchAll(/getBearerToken\(request\)/g)].length;
  const sessionLookups = [...server.matchAll(/findSessionUser\(databasePool,\s*token\)/g)].length;
  const logoutRevocations = [...server.matchAll(/revokeSession\(databasePool,\s*token\)/g)].length;

  // There are 15 private route handlers: 14 resolve a user and logout
  // intentionally revokes the presented session directly for idempotency.
  assert.equal(bearerReads, 17, "Every private route must retain an explicit auth check.");
  assert.equal(sessionLookups, 16, "Every private route except logout must resolve its user.");
  assert.equal(logoutRevocations, 1, "Logout must revoke the presented session.");

  const logoutBlock = server.match(/if \(request\.url === "\/api\/v1\/auth\/logout"[\s\S]*?\n  }/);
  assert.ok(logoutBlock, "Logout route declaration must remain present.");
  assert.match(logoutBlock[0], /revokeSession\(databasePool, token\)/,
    "Logout must revoke the database session before reporting success.");
});

test("cookie migration inventory marks every mutation for Origin and CSRF protection", () => {
  const protectedMutations = [
    "/api/v1/groups/:groupId/invites",
    "/api/v1/invites/accept",
    "/api/v1/groups/:groupId/requests/:requestId/decision",
    "/api/v1/groups/:groupId/requests",
    "/api/v1/groups/:groupId/leave",
    "/api/v1/groups/:groupId/members/:memberId/action",
    "/api/v1/groups",
    "/api/v1/me/delete",
    "/api/v1/me/welcome-message",
    "/api/v1/me/notifications/:notificationId/read",
    "/api/v1/auth/logout"
  ];

  for (const route of protectedMutations) {
    const row = inventory.split("\n").find(line =>
      line.startsWith("| POST |") &&
      line.includes(String.fromCharCode(96) + route + String.fromCharCode(96))
    );
    assert.ok(row, "Missing POST inventory row: " + route);
    assert.match(row, /Cookie session \+ Origin \+ CSRF/,
      "Mutation is not marked for cookie session and CSRF: " + route);
  }

  const bootstrap = inventory.split("\n").find(line =>
    line.startsWith("| POST |") &&
    line.includes(String.fromCharCode(96) + "/api/v1/auth/eitaa" + String.fromCharCode(96))
  );
  assert.ok(bootstrap, "Eitaa bootstrap route must remain documented.");
  assert.match(bootstrap, /exact HTTPS Origin validation/,
    "Bootstrap must retain its separate exact-Origin validation.");
  assert.match(inventory, /All subsequent authenticated state-changing routes must use the normal cookie-session authenticator and CSRF validation/);
});

test("central cookie route guard exists but is not mounted into the live Bearer API", () => {
  assert.match(routeGuard, /export function createCookieSessionRouteGuard/);
  assert.match(routeGuard, /await authenticate\(request\)/);
  assert.match(routeGuard, /await handler\(\{ request, response, user, sessionExpiresAt \}\)/);
  assert.doesNotMatch(routeGuard, /sessionToken/);
  assert.match(routeGuard, /user\.id\.length > 128/);
  assert.match(routeGuard, /user\.firstName\.length > 128/);
  assert.match(routeGuard, /user\.username\.length > 64/);
  assert.match(routeGuard, /normalizeSessionExpiry/);
  assert.match(routeGuard, /sessionExpiresAt/);
  assert.doesNotMatch(server, /createCookieSessionRouteGuard/);
  assert.match(inventory, /Prepared central cookie-session route guard \(not mounted\)/);
});
