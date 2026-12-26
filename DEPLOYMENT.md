# Backend deployment guide

This repository contains a Node.js API and a static frontend. GitHub Pages hosts only the frontend; the API requires a separate Node.js/Docker host and a PostgreSQL database.

## Required private environment variables

Configure these in the hosting provider's secret/environment settings. Do not commit real values:

- `PORT`: optional; defaults to `3000`.
- `EITAA_APP_TOKEN`: the secret Eitaa program token. It is used both to validate signed `initData` and to call the official program-message endpoint `https://eitaayar.ir/api/app/sendMessage` for the one-time welcome message. Keep it secret; never expose it in frontend code or logs.
- `DATABASE_URL`: required PostgreSQL connection string.
- `DATABASE_SSL`: defaults to `require`. Keep TLS certificate verification enabled for hosted databases.
- `ALLOWED_ORIGINS`: comma-separated exact browser origins. Defaults to `https://mms8665-cloud.github.io`. Do not add broad wildcards.

## Build

Build from the repository root:

```sh
docker build -t bisim-eitaa-api .
```

## Run database migrations

Run migrations as a one-off task before starting the API, using the same image and the private database environment:

```sh
docker run --rm --env-file .env bisim-eitaa-api npm run migrate
```

The `.env` file must be created locally and must never be committed. In a managed host, use its private environment-variable facility instead of uploading an env file.

Migrations use a PostgreSQL advisory lock and record applied migration filenames in `schema_migrations`. Run migrations only against the intended database and take a provider-supported backup before applying schema changes to production.

## Start the API

For a local container smoke test:

```sh
docker run --rm -p 3000:3000 --env-file .env bisim-eitaa-api
```

The API listens on `0.0.0.0` and uses the configured `PORT`.

- `GET /health`: process liveness; does not prove database connectivity.
- `GET /health/ready`: readiness; returns success only when PostgreSQL is reachable.
- `GET /api/v1/status`: reports whether authentication and database configuration are present.

Configure the host's health check to use `/health/ready` after the database and migrations are configured. The Docker image's built-in health check uses `/health` only, so it remains a process-liveness check.

## Scheduled retention cleanup

The API does not start an in-process cleanup timer. Configure the hosting provider's scheduler (or another trusted scheduler) to run `npm run maintenance` periodically as a one-off container task with the same private `DATABASE_URL` and `DATABASE_SSL` settings as the API. The command defaults to a 30-day retention window; optionally set `RETENTION_DAYS` to an integer from 1 through 3650. It removes only old sessions and invitations and intentionally leaves audit history untouched. Do not run it against a different database from the API.

## Before connecting the public frontend

1. Deploy the API behind HTTPS.
2. Configure `EITAA_APP_TOKEN`, `DATABASE_URL`, `DATABASE_SSL=require`, and the exact `ALLOWED_ORIGINS`.
3. Run migrations once and verify `/health/ready`.
4. Verify `/api/v1/status` reports authentication and database as configured.
5. Set `window.BISIM_API_BASE` in the frontend to the HTTPS API origin, then test login and invitation flows inside the Eitaa Android app.
6. Configure the Eitaa program token and verify first-login welcome delivery only after the user explicitly grants write access. The program-message API returns success only when its JSON response has `ok: true`; respect the program's message quota.

Realtime audio is not implemented yet. Passing the container build and backend tests does not mean the production API is deployed or that live voice is available.

## Docker Compose services

For a Compose-based host, create the private environment file first:

```sh
cp server/.env.example server/.env
```

Edit `server/.env` on the server and set the real Eitaa and PostgreSQL credentials. Never commit or publish this file. For audio-worker use, also set `LIVEKIT_URL`, `LIVEKIT_API_KEY`, and `LIVEKIT_API_SECRET` only after a LiveKit server has been provisioned and secured.

Start only the API initially:

```sh
docker compose up -d --build api
docker compose ps
docker compose logs --tail=100 api
```

The audio revocation worker is a separate Compose service and is deliberately behind the opt-in `audio` profile. Do not start it merely because the image builds. Start it only after the database migrations are applied, LiveKit is configured, and the exact self-hosted old-token reconnect/isolation tests have passed:

```sh
docker compose --profile audio up -d --build audio-worker
docker compose logs --tail=100 audio-worker
```

The worker has no public port. Compose restarts it after an unexpected exit and sends SIGTERM on shutdown; the process drains its current bounded batch before closing the database pool. Its Docker health check is disabled because it is a background worker, not an HTTP server. Monitor its logs and database outbox backlog externally; a running container alone is not proof that revocation is healthy.

To stop only the worker:

```sh
docker compose --profile audio stop audio-worker
```

The API audio routes remain unmounted and `realtimeAudio` remains `not_implemented`. Compose configuration does not deploy LiveKit, create TLS/UDP/TURN networking, or enable audio.
