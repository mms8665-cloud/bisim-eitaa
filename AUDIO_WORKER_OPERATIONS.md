# Audio revocation worker operations

The standalone worker emits an aggregate heartbeat every 30 seconds while it is running. Each line contains only cumulative batch, claim, completion, retry, and iteration-error counters:

`audio_revocation_worker_heartbeat batches=… claimed=… completed=… retried=… errors=…`

The heartbeat is emitted even when the queue is empty, so an operator can distinguish an idle but responsive process from a process that has stopped producing progress logs. It does not expose group IDs, turn IDs, room names, participant identities, tokens, or credentials.

The heartbeat is an application log signal, not a health endpoint or proof that LiveKit revocation is functioning. Monitoring should separately alert on:
- missing heartbeat beyond the expected interval plus an operational margin;
- repeated `audio_revocation_worker_iteration_error` lines;
- a growing count of pending/retryable outbox rows;
- prolonged processing rows or stale claims;
- worker process/container restarts.

The runner isolates failures in monitoring callbacks so a logging/metrics integration cannot terminate revocation processing. The final shutdown summary remains available when SIGINT/SIGTERM is handled.

No production worker is currently running. Configure external log collection and database backlog alerts only after the host, PostgreSQL, and LiveKit deployment are provisioned and tested.

## What a completed revocation means

The current adapter uses LiveKit `removeParticipant` and verifies absence with `listParticipants`. A completed outbox job therefore means the exact participant was disconnected and absent at the time of verification. It does not mean a self-hosted LiveKit access token has been permanently revoked. LiveKit's documentation says a removed participant may rejoin; its additional token-revocation behavior is documented for LiveKit Cloud, not as a general self-hosted guarantee. Do not treat a successful worker heartbeat or completed outbox row as proof of reconnect prevention. Keep voice disabled until the selected server's real reconnect/isolation behavior is tested.
