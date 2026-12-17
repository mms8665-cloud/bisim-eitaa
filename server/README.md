# Bisim Eitaa API foundation

This folder contains a minimal Node.js HTTP service and the first Eitaa launch-data verification endpoint.

## Requirements
- Node.js 20 or newer

## Run locally
```sh
npm run check
npm test
npm start
```

## Endpoints
- `GET /health`: process health check.
- `GET /api/v1/status`: reports which foundations are configured.
- `POST /api/v1/auth/eitaa`: verifies signed Eitaa `initData` and returns a minimal user identity.

## Authentication configuration
Set `EITAA_APP_TOKEN` as a private environment variable in the hosting service. Do not put its real value in this repository, GitHub Pages, frontend JavaScript, or screenshots. The checked-in `.env.example` contains no secret.

The verifier follows the HMAC-SHA256 process shown in Eitaa's published initData validation example. It rejects duplicate parameters, invalid signatures, malformed user data, and launch data older than one hour. The one-hour age limit is a conservative application policy, not a claim that Eitaa itself guarantees that exact lifetime.

## Important security boundaries
- The auth endpoint verifies launch data but does not yet issue a persistent login session or authorize group actions.
- Do not trust user identifiers supplied separately by browser JavaScript.
- Never log or expose the full initData string.
- Never put bot tokens, signing secrets, private keys, or database credentials in this public repository.
- The initial PostgreSQL schema is documented in `DATABASE.md` and `migrations/001_initial_schema.sql`; it has not been applied to a live database.
- `groups-repository.js` now contains a transactional group-creation repository function, with unit tests using a mocked database client. It is not wired to an HTTP route and is not connected to a live database.
- The application does not yet connect to PostgreSQL. Invitation authorization, persistent sessions, and realtime audio are not implemented.
- Configure `ALLOWED_ORIGINS` to the exact production frontend origin when deploying.
