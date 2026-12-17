# Bisim Eitaa API foundation

This folder contains a minimal Node.js HTTP service foundation.

## Requirements
- Node.js 20 or newer

## Run locally
```sh
npm run check
npm start
```

## Endpoints
- `GET /health`: process health check.
- `GET /api/v1/status`: reports implemented and not-yet-implemented capabilities.

## Important security boundaries
- This is not a production authentication system.
- Do not trust user identifiers supplied by browser JavaScript.
- Eitaa launch data must be verified on the server against the current official Eitaa documentation before any user is authenticated.
- Never put bot tokens, signing secrets, private keys, or database credentials in the GitHub Pages frontend or this public repository.
- Realtime audio, group persistence, and invitation authorization are not implemented yet.
- Configure `ALLOWED_ORIGINS` to the exact production frontend origin when deploying.
