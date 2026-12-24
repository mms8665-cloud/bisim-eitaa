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
