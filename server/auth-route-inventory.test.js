import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";

const [server, client, inventory] = await Promise.all([
  readFile(new URL("./server.js", import.meta.url), "utf8"),
  readFile(new URL("../app.js", import.meta.url), "utf8"),
  readFile(new URL("../AUTH_ROUTE_INVENTORY.md", import.meta.url), "utf8")
]);

const expectedRegexRoutes = [
  String.raw`^\\/api\\/v1\\/groups\\/([^/]+)\\/invites$`,
  String.raw`^\\/api\\/v1\\/groups\\/([^/]+)\\/requests\\/([^/]+)\\/decision$`,
  String.raw`^\\/api\\/v1\\/groups\\/([^/]+)\\/requests$`,
  String.raw`^\\/api\\/v1\\/groups\\/([^/]+)\\/leave$`,
  String.raw`^\\/api\\/v1\\/groups\\/([^/]+)\\/removed-members$`,
  String.raw`^\\/api\\/v1\\/groups\\/([^/]+)\\/banned-members$`,
  String.raw`^\\/api\\/v1\\/groups\\/([^/]+)\\/members\\/([^/]+)\\/action$`,
  String.raw`^\\/api\\/v1\\/groups\\/([^/]+)\\/members$`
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
  "/api/v1/groups", "/api/v1/me/delete", "/api/v1/me",
  "/api/v1/auth/logout"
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
    .map((match) => match[1])
    .filter((path) => expectedExactRoutes.includes(path));
  assert.deepEqual(sorted(exactRoutes), sorted(expectedExactRoutes),
    "An exact route was added, removed, or changed; review and update this test and AUTH_ROUTE_INVENTORY.md.");

  for (const route of documentedRoutes) {
    assert.ok(inventory.includes(`| ${route} |`),
      `Route missing from AUTH_ROUTE_INVENTORY.md: ${route}`);
  }
});

test("every frontend state-changing API call site is represented in the route inventory", () => {
  const expectedClientCalls = [
    ["/api/v1/groups", "POST"],
    ["/api/v1/invites/accept", "POST"],
    ["/api/v1/groups/", "POST"], // member actions, invite creation, leave, requests, decisions
    ["/api/v1/auth/logout", "POST"],
    ["/api/v1/me/delete", "POST"]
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
    "/api/v1/me/delete", "/api/v1/auth/logout"
  ];
  for (const route of mutatingInventoryRoutes) {
    assert.ok(inventory.includes(`| POST | ${route} |`),
      `Mutating route missing POST/CSRF migration classification: ${route}`);
  }

  assert.match(client, /fetch\(apiBase \+ "\/api\/v1\/auth\/eitaa"/,
    "Eitaa login is a separate direct fetch and must remain covered by migration review.");
  assert.match(client, /credentials:\s*"omit"/,
    "This test assumes the current Bearer-mode frontend; update deliberately during cookie migration.");
});
