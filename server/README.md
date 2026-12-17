# Bisim Eitaa API foundation

This folder contains a minimal Node.js HTTP service, Eitaa launch-data verification, and the initial PostgreSQL connection layer.

## Requirements
- Node.js 20 or newer
- PostgreSQL 14 or newer when database-backed features are enabled

## Run locally
```sh
npm install
npm run check
npm test
npm start
```

## Endpoints
- `GET /health`: process liveness; does not imply the database is available.
- `GET /health/ready`: runs `SELECT 1` and returns 503 if PostgreSQL is not configured or unavailable.
- `GET /api/v1/status`: reports configured foundations without exposing credentials.
- `POST /api/v1/auth/eitaa`: verifies signed Eitaa `initData` and returns a minimal user identity.

## Private environment configuration
Set `EITAA_APP_TOKEN` and `DATABASE_URL` as private environment variables in the hosting service. Do not put real values in this repository, GitHub Pages, frontend JavaScript, or screenshots. The checked-in `.env.example` contains placeholders only.

`DATABASE_SSL=require` is the default and verifies the database TLS certificate. Set `DATABASE_SSL=disable` only for a trusted local development database. The pool is limited to 10 connections, with bounded idle and connection timeouts.

The verifier follows the HMAC-SHA256 process shown in Eitaa's published initData validation example. It rejects duplicate parameters, invalid signatures, malformed user data, and launch data older than one hour. The one-hour age limit is a conservative application policy, not a claim that Eitaa itself guarantees that exact lifetime.

## Important security boundaries
- The auth endpoint verifies launch data but does not yet issue a persistent login session or authorize group actions.
- Do not trust user identifiers supplied separately by browser JavaScript.
- Never log or expose the full initData string.
- Never put bot tokens, signing secrets, private keys, or database credentials in this public repository.
- The initial PostgreSQL schema is documented in `DATABASE.md` and `migrations/001_initial_schema.sql`; it has not been applied to a live database.
- `groups-repository.js` contains transactional group creation with mocked-client unit tests. It is not wired to an HTTP route.
- The PostgreSQL pool and readiness check are implemented, but no live database has been provisioned or connected yet.
- A verified persistent session, migration runner, group authorization layer, invitation flow, and realtime audio are not implemented.
- Configure `ALLOWED_ORIGINS` to the exact production frontend origin when deploying.
