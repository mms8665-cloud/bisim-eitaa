import http from "node:http";

const PORT = Number(process.env.PORT || 3000);
const ALLOWED_ORIGINS = new Set(
  (process.env.ALLOWED_ORIGINS || "https://mms8665-cloud.github.io")
    .split(",")
    .map((value) => value.trim())
    .filter(Boolean)
);

function sendJson(response, status, payload) {
  response.writeHead(status, {
    "Content-Type": "application/json; charset=utf-8",
    "Cache-Control": "no-store",
    "X-Content-Type-Options": "nosniff",
    "Referrer-Policy": "no-referrer"
  });
  response.end(JSON.stringify(payload));
}

const server = http.createServer((request, response) => {
  const origin = request.headers.origin;

  if (origin && ALLOWED_ORIGINS.has(origin)) {
    response.setHeader("Access-Control-Allow-Origin", origin);
    response.setHeader("Vary", "Origin");
    response.setHeader("Access-Control-Allow-Methods", "GET, OPTIONS");
    response.setHeader("Access-Control-Allow-Headers", "Content-Type");
  }

  if (request.method === "OPTIONS") {
    if (origin && !ALLOWED_ORIGINS.has(origin)) {
      return sendJson(response, 403, { ok: false, error: "origin_not_allowed" });
    }
    response.writeHead(204);
    return response.end();
  }

  if (request.method !== "GET") {
    return sendJson(response, 405, { ok: false, error: "method_not_allowed" });
  }

  if (request.url === "/health") {
    return sendJson(response, 200, {
      ok: true,
      service: "bisim-eitaa-server",
      status: "running"
    });
  }

  if (request.url === "/api/v1/status") {
    return sendJson(response, 200, {
      ok: true,
      service: "bisim-eitaa",
      apiVersion: 1,
      stage: "foundation",
      authentication: "not_configured",
      realtimeAudio: "not_implemented"
    });
  }

  return sendJson(response, 404, { ok: false, error: "not_found" });
});

server.listen(PORT, "0.0.0.0", () => {
  console.log(`Bisim Eitaa API listening on port ${PORT}`);
});
