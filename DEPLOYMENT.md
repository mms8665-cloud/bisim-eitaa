# Backend deployment guide

This repository contains a Node.js API and a static frontend. GitHub Pages hosts only the frontend; the API requires a separate Node.js/Docker host and a PostgreSQL database.

## Required private environment variables

Configure these in the hosting provider's secret/environment settings. Do not commit real values:

- `PORT`: optional; defaults to `3000`.
- `EITAA_APP_TOKEN`: required for Eitaa initData authentication. Keep it secret.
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

Realtime audio is not implemented yet. Passing the container build and backend tests does not mean the production API is deployed or that live voice is available.
