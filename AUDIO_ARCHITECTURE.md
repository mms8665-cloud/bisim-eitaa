# Realtime audio architecture (pre-implementation)

## Decision

Use **LiveKit self-hosted as the WebRTC Selective Forwarding Unit (SFU)** for the first realtime-audio implementation. Keep the existing Node.js API as the authority for Eitaa authentication, group membership, group lifecycle, and push-to-talk floor control. Do not relay encoded audio through the existing JSON HTTP API or build a peer-to-peer mesh.

This is an architecture decision, not an implementation claim. No LiveKit service, audio endpoint, client SDK, or microphone flow is deployed by this document.

## Why an SFU

Free groups are limited to 20 active members. A 50-member capacity is reserved for a future three-month paid subscription, but paid-plan activation is not implemented yet; therefore every group currently created by the API must be treated as a 20-member free group. A peer-to-peer mesh would make each participant maintain separate media connections to other participants. An SFU instead receives a participant's media once and forwards it to subscribed participants without mixing/transcoding, which is a better fit for group audio and keeps media transport separate from application business logic.

LiveKit is preferred over a custom mediasoup integration for the first version because it provides a complete self-hostable WebRTC server, client/server SDKs, room management, and participant-permission APIs. mediasoup remains a valid lower-level alternative, but its documentation describes it as a signaling-agnostic media layer; the application would need to implement more of the surrounding signaling and lifecycle system.

References:
- https://mediasoup.org/documentation/overview/
- https://docs.livekit.io/reference/internals/livekit-sfu/
- https://github.com/livekit/livekit

## Proposed component boundaries

1. **Eitaa mini-app frontend**
   - Uses the LiveKit JavaScript client SDK to join the audio room and publish/subscribe to microphone audio.
   - Requests microphone access only after an explicit user action.
   - Keeps the push-to-talk button state synchronized with server responses and LiveKit participant-permission events.
   - Does not receive or store the LiveKit API secret.

2. **Existing Node.js API**
   - Verifies the existing Eitaa-backed application session.
   - Checks that the group is active and the requesting account has an active membership.
   - Issues short-lived LiveKit room-join tokens using server-only credentials.
   - Is the only authority that grants or releases the push-to-talk floor.
   - Uses opaque participant identities in LiveKit rather than Eitaa IDs, phone numbers, or real names.

3. **LiveKit SFU**
   - Uses one room per active application group; the room name is derived from the internal group UUID.
   - Carries audio media over WebRTC, not through the Node.js JSON endpoints.
   - Starts with audio only: no camera, recording, transcription, or AI processing in the first milestone.

4. **PostgreSQL**
   - Remains the durable source of truth for group and membership authorization.
   - Stores the push-to-talk floor lease so multiple API processes cannot independently grant the floor to different people.
   - The floor lease must be group-scoped, expire automatically, and be released on explicit stop, membership loss, or confirmed disconnect/timeout.

## Push-to-talk authorization contract

The intended behavior is one active speaker per group at a time:

- A newly joined participant can subscribe to group audio but cannot publish microphone audio.
- On press, the API re-checks the user's active session, active group, and active membership, then atomically attempts to acquire that group's floor lease.
- Only the lease holder may be granted microphone publishing permission by the LiveKit server API. The client-side button alone is never an authorization control.
- On release, timeout, disconnect, or loss of membership, the API revokes microphone publishing permission and releases the lease.
- If the LiveKit permission update fails, the API must not report that the floor was granted. Failure handling must avoid leaving a stale lease or two apparent speakers.
- The lease needs a bounded expiry/heartbeat strategy so a crashed client cannot hold the floor indefinitely.
- Simultaneous press requests must be covered by PostgreSQL concurrency tests; exactly one request may win.

**Self-hosted token caveat:** LiveKit documents that on self-hosted deployments, updating permissions or removing a participant does not invalidate that participant's existing token for future reconnection. Short token lifetimes and a tested reconnect policy are therefore required. Before production, explicitly test that a released or removed speaker cannot reconnect and publish using an old token. Do not treat the LiveKit Cloud token-revocation behavior as available on a self-hosted server.

References:
- https://docs.livekit.io/frontends/reference/tokens-grants/
- https://docs.livekit.io/reference/other/roomservice-api/

## PostgreSQL floor-lease groundwork

The repository now has a database-level floor-lease foundation, separate from LiveKit and not yet exposed through HTTP endpoints:

- One row per group guarantees at most one current floor holder.
- Claims lock the group row before checking active membership, serializing competing API processes.
- Leases expire after 12 seconds; the holder must renew while speaking. Renewal requires the same authenticated account and lease UUID.
- Release is bound to the holder and lease UUID, so an old client cannot release a newer speaker's lease.
- Removing, banning, or leaving a group explicitly deletes that member's lease. Rejoining through an invitation or approved request clears a stale lease before reactivation.
- The lease row has a composite foreign key to the membership row with cascading deletion. Account deletion and group deletion therefore remove associated leases.
- No claim/renew/release HTTP routes exist yet, and this code does not grant LiveKit publish permission. This is database groundwork only, not a usable push-to-talk feature.

A future group-suspension path must also clear its lease in the same transaction. LiveKit permission updates must be coordinated with lease acquisition/release and tested for failures and reconnect races before enabling audio.

## Hosting and network prerequisites

Self-hosted WebRTC requires more than the HTTPS API port. Before selecting or paying for a host, obtain written confirmation that it supports:

- A stable public IPv4 address and a domain with valid TLS certificates.
- Inbound UDP for WebRTC media. LiveKit's default documented range is UDP 50000-60000; a configured UDP-multiplexed port is an alternative that must be tested.
- WebRTC-over-TCP fallback (default TCP 7881).
- TURN when restrictive client networks prevent direct ICE connectivity. LiveKit documents TURN/UDP 3478 and TURN/TLS; without a load balancer, TURN/TLS may need to use public TCP 443.
- Firewall/security-group rules for every selected media and TURN port.

The signaling/WebSocket endpoint must be exposed through HTTPS/WSS with a valid trusted certificate. A reverse proxy can terminate TLS and forward signaling to the LiveKit service; ordinary HTTP reverse-proxying does not replace the UDP media path.

LiveKit recommends Redis for production deployments and notes that media capacity depends on CPU and bandwidth. The previously considered 2-vCPU/4-GB plan must **not** be assumed to support 20 simultaneous participants in a free group, or 50 in a future paid group, until separate audio-only load tests are run. The provider's shared 10-Gbps port description alone is not a capacity guarantee.

References:
- https://docs.livekit.io/transport/self-hosting/deployment/
- https://docs.livekit.io/transport/self-hosting/ports-firewall/
- https://docs.livekit.io/transport/self-hosting/vm/

## Required validation before release

1. Verify microphone permission and WebRTC support inside the actual Eitaa Android mini-app WebView. Browser support in general is not proof that the Eitaa client grants the required permission.
2. Verify room join/leave, audio subscription, mute state, and reconnect behavior on supported Android devices.
3. Test one speaker with 2, 10, and 20 connected members in a free group; after paid-plan activation is implemented, separately test 50 members in a paid group. Measure server CPU, memory, network egress, latency, and monthly data usage.
4. Test two or more simultaneous push-to-talk requests and prove only one obtains the floor.
5. Test release, app crash, network loss, device sleep, account logout, ban/removal, and group suspension while a participant is speaking.
6. Test UDP-blocked networks and the configured TCP/TURN fallback.
7. Verify old-token reconnect behavior against the exact self-hosted LiveKit version selected for deployment.
8. Verify that API logs, LiveKit room names, participant identities, and metadata do not expose Eitaa identifiers or secrets.

## Deferred until the host and domain are known

- LiveKit version pinning and production configuration.
- API key/secret storage and rotation.
- Public signaling and TURN DNS names, TLS certificates, and firewall rules.
- Redis topology and backup/restore plan.
- Exact UDP range or UDP-multiplexing choice.
- Final token TTL and the self-hosted reconnect mitigation.
- Eitaa WebView microphone permission behavior.

## Mandatory fail-closed gate before implementing audio endpoints

The PostgreSQL lease is **not yet safe to connect directly to LiveKit**. The current claim implementation deletes an expired lease and permits a new member to claim the floor. That database operation does not prove that the previous LiveKit participant has stopped publishing. If the old participant still has publish permission, an expired lease alone can permit two active publishers.

The LiveKit documentation confirms two separate behaviors that must be accounted for:

- Updating a participant's permissions can revoke `canPublish`; revoking it automatically unpublishes that participant's published tracks. This is the required server-side control for a connected speaker.
- For self-hosted deployments, permission updates and participant removal do **not** invalidate an existing access token for future reconnection. Token expiry affects the initial connection; LiveKit also documents token refresh during a session. Therefore, merely removing a participant or choosing a short token TTL must not be assumed to solve every stale-token/reconnect case.

References checked for this gate:
- https://docs.livekit.io/intro/basics/rooms-participants-tracks/participants/
- https://docs.livekit.io/frontends/reference/tokens-grants/

Before any claim/renew/release HTTP route or client microphone flow is added, the implementation must satisfy all of these conditions:

1. Every participant initially receives an explicitly subscriber-only grant: `canPublish: false`, `canSubscribe: true`, and `canPublishData: false`. Do not rely on omitted permission fields; LiveKit documents that omitted permissions are granted by default.
2. The backend alone changes the connected participant's `canPublish` permission. No client request or client-side state may grant publishing.
3. An expired lease must enter a durable revocation/reconciliation state. It must not be deleted and replaced by a new speaker merely because its timestamp elapsed.
4. The next speaker must remain blocked until the previous participant's publish permission has been successfully revoked (and any required removal/reconnect controls have been confirmed). If LiveKit is unavailable or revocation fails, the group remains without an authorized speaker; availability is sacrificed rather than risking two speakers.
5. Revocation must be retryable after process crashes. A durable state/outbox or equivalent database-coordinated state machine is required; an in-memory promise or per-process mutex is insufficient for multiple API instances.
6. The exact selected self-hosted LiveKit version must be tested for: permission update while connected, track unpublish, token refresh, forced disconnect, reconnect with old token, and whether a refreshed token can retain a previously granted publish permission.
7. If the selected self-hosted version cannot prove that a released speaker cannot regain publishing permission with a stale or refreshed token, the design must add a stronger isolation/fencing mechanism before release. Do not work around this by trusting the frontend to mute itself.
8. Membership loss, ban, leave, account deletion, group deletion, and future group suspension must all enter the same revocation/reconciliation path. Database cascades alone cannot revoke a LiveKit permission.

Until these requirements are implemented and tested, keep `realtimeAudio: not_implemented`, do not expose audio-control endpoints, and do not describe push-to-talk as usable.

## Repository-specific revocation/outbox implementation plan

A review of the current membership repositories found direct floor-row deletion in member removal/ban, leave, and membership reactivation paths. Account deletion removes owned groups and memberships, and the current floor table has cascading foreign keys to both groups and memberships. Those cascades are correct for ordinary lease cleanup but would erase the only record of a LiveKit participant that still needs revocation.

The next database change must therefore introduce a **durable revocation outbox that is independent of group and membership foreign keys**. It must retain enough non-secret information to identify the LiveKit participant and room after the application membership has been deleted. Suggested fields are: opaque `participant_identity`, internal `group_id` (stored as data, not a cascading FK), `lease_id`, reason, state, attempt count, next-attempt time, last error code, created/completed timestamps. Do not store access tokens, API secrets, raw Eitaa user IDs, or phone numbers in this outbox.

Required transaction flow:

1. Before any active floor lease is removed or its membership becomes inactive, insert an idempotent revocation job using the lease's opaque LiveKit participant identity and lease ID.
2. Only after the outbox insert succeeds may the lease be deleted or the membership transition commit. If the insert fails, the whole membership/leave/account-deletion transaction must fail rather than silently losing the revocation task.
3. Expired leases must be converted to revocation jobs; they must not be deleted and immediately replaced by another lease.
4. A new claim for the same group must be rejected while any revocation job for that group is pending or retryable. The group becomes eligible only after the LiveKit worker confirms server-side revocation and marks the job complete.
5. A worker claims jobs with a database-safe multi-process mechanism (for example, `FOR UPDATE SKIP LOCKED` with a bounded claim/visibility timeout), calls LiveKit server APIs, and records success or a retry with bounded backoff. A crash after LiveKit revocation but before marking completion must be safe: repeating the revoke operation must be idempotent.
6. The worker must not mark a job complete on a timeout or ambiguous LiveKit response. It retries/reconciles until it can confirm the participant is no longer allowed to publish.
7. Group deletion and account deletion must preserve pending jobs even after group and membership rows are gone. This is why the outbox must not have cascading foreign keys to those rows.
8. Membership deletion, status changes to removed/banned/left, group deletion/suspension, explicit PTT release, lease timeout, and participant disconnect must all use the same idempotent enqueue/revoke path. Re-activation of a membership must not clear an outstanding revocation job.

The first migration should add the outbox table and safe indexes only. A following migration may add the opaque participant identity to the floor lease. Then update every membership/group lifecycle transaction and add PostgreSQL integration tests proving that each lifecycle path creates a durable revocation job before its floor row disappears. Only after that should the LiveKit worker be implemented and tested with a mocked service, followed by tests against the exact self-hosted LiveKit version.

**Important limitation:** a database outbox makes revocation durable, but does not itself revoke a publisher. Until a worker is running and its LiveKit result is confirmed, the group must remain blocked from granting a new floor. No audio endpoints should be enabled as part of the schema-only work.

## Durable revocation worker foundation

The repository now includes a database-backed worker module in `server/group-audio-revocation-worker.js`:

- Claims a bounded batch using `FOR UPDATE SKIP LOCKED`, so multiple worker processes do not intentionally take the same active job.
- Assigns a fresh claim token and increments the attempt counter.
- Reclaims a job left in `processing` after its bounded visibility timeout.
- Calls an injected revocation adapter with the room UUID, opaque participant identity, and lease UUID as an idempotency key.
- Marks a job completed only when the adapter explicitly returns `{ confirmed: true }`.
- Treats ambiguous results and exceptions as retryable, with bounded exponential backoff.
- Uses the claim token for completion/retry updates so an old worker cannot overwrite a newer claim.

A supervised execution loop is now present in `server/group-audio-revocation-runner.js`. It repeatedly processes bounded batches, waits between empty polls, reports database/worker errors without a tight retry loop, and stops on an `AbortSignal`. On shutdown it waits for the current batch to settle. The adapter is responsible for enforcing a finite network timeout so shutdown cannot wait forever on a remote request.

The repository now pins `livekit-server-sdk` to exactly `2.21.0` and includes `server/livekit-revocation-adapter.js`. The adapter uses the documented `RoomServiceClient.updateParticipant` API to set `canPublish: false` and `canPublishData: false`, then reads the participant back with `getParticipant`. It returns confirmation only when the server reports both permissions disabled, `isPublisher: false`, and no published tracks. Server requests use a bounded SDK request timeout. Unit tests use a mocked RoomServiceClient; they do **not** prove behavior against a running LiveKit server.

The runner and adapter remain injectable library modules, **not a started production service**: there is no CLI entry point, supervisor configuration, health/alerting integration, configured LiveKit host, or production credentials. They are deliberately not wired into the API or Docker startup. No real participant is currently revoked. The adapter's confirmation covers the participant's observed connected state only; it does not prove that an old self-hosted access token cannot reconnect and regain permissions.

LiveKit's current documentation explicitly says that on self-hosted deployments, removing a participant or updating permissions does not invalidate their existing token. It recommends short token TTLs and not issuing another token for the same participant after removal. The exact token-refresh/reconnect behavior must be tested against the selected self-hosted server release before the adapter can be trusted to release a floor. Until that integration test is passed, the worker must remain disabled and the group must fail closed.

Tests cover concurrent claims, claim-token protection, confirmed completion, retry scheduling, idle polling, database-error recovery, draining an active batch during shutdown, argument validation, adapter permission updates, read-back verification, and failure handling. The runner and adapter do not authorize adding audio endpoints or client microphone flow.

## Candidate isolation strategy: one room per push-to-talk turn (not yet adopted)

The self-hosted stale-token limitation suggests a stronger isolation candidate than repeatedly changing permissions inside one permanent group room:

- Allocate a cryptographically unpredictable, never-reused LiveKit room name for each accepted push-to-talk turn. Keep the internal group UUID separate from this media-room name.
- Bind every token for that turn to that exact room name. The backend must derive the room name and authorize every token; clients must never choose a room name or request arbitrary room grants.
- All listeners and the single authorized speaker join the same turn room. When the turn ends, the application marks that turn closed and never issues another token for it. The next speaker receives a different room name.
- Do not reuse room names, even after deleting a room. Do not forward tracks between turn rooms.
- Store the exact turn-room name in the durable revocation job, independently of group/membership foreign keys. Migration 009 and the worker now persist and pass that exact room name; the floor repository still needs to populate it atomically during a real turn claim.

Why this may isolate stale tokens: LiveKit access tokens are scoped to a room name. A stale token may still reconnect to its original self-hosted room, and room auto-creation means deleting that room must not be treated as token revocation. However, it cannot enter a later turn's distinct room unless the backend incorrectly reuses names or issues an unauthorized token. The security property comes from permanent room-name separation, not from deleting the old room or trusting short TTLs.

Important costs and unresolved risks:

- Every listener must leave the previous turn room and join the new one for every speaker change. This may add noticeable PTT start latency, create audible gaps, and behave poorly on mobile networks or inside the Eitaa WebView.
- A turn can start only after the backend has atomically created its unique session record and authorized its room. Concurrent press requests, listener handoff, speaker release, and room creation need explicit race handling.
- Old rooms may be recreated by a still-valid old token after automatic closure or deletion. They must remain permanently isolated and must never again be used for an active group turn.
- Room cleanup, retention, resource limits, unexpected reconnects, and app crashes need integration tests. A database session state must prevent the application from issuing new tokens for ended turns.
- Migration 009 now stores the exact room name separately in the outbox and worker. The remaining incompatibility is that the active floor-claim repository does not yet create a turn row or attach the turn's room name.

Required prototype tests before adopting this design:

1. Keep an old speaker token and reconnect it after the turn ends; prove it can reach only the old room and cannot publish into the next turn's room.
2. Repeat with token refresh, network loss, app backgrounding, and process restart.
3. Test two simultaneous speaker presses and ensure only one turn room is created/activated.
4. Test 2, 10, and 20 members switching rooms repeatedly on actual supported Android devices and the Eitaa mini-app WebView; measure press-to-audible latency, gaps, reconnect failures, CPU, memory, and bandwidth.
5. Verify that old room names are never reused and that the backend refuses tokens for ended turns.
6. Verify that group removal, ban, account deletion, and group deletion prevent future tokens even if an old room can still be reached with an old token.

This is a **candidate isolation mechanism, not an adopted architecture decision or implementation**. It may provide stronger separation on self-hosted LiveKit, but the listener reconnection cost may make it unsuitable for a walkie-talkie experience. Compare it with LiveKit Cloud token revocation using a measured prototype and an operational-cost review before selecting either path. Do not enable audio endpoints until the selected design passes the security and device tests.

References:
- https://docs.livekit.io/frontends/reference/tokens-grants/
- https://docs.livekit.io/intro/basics/connect/
- https://docs.livekit.io/reference/other/roomservice-api/

### Required repository changes if the candidate is adopted

The schema has now been extended for per-turn rooms, but the floor repository and turn lifecycle are not yet wired to it. Migration 009 adds the durable turn table, exact room-name fields, legacy backfill, and a permanent room-name tombstone. The worker now passes the exact stored room name to the adapter. The remaining repository/state-machine work is:

1. Update floor acquisition so the trusted backend creates a turn row and stores its generated, validated `livekit_room_name` and `turn_id` on the floor lease in the same transaction. Migration 009 currently leaves these columns nullable for legacy compatibility; a real audio claim must populate them before any LiveKit grant.
2. The schema and floor-delete trigger now copy `livekit_room_name`, `turn_id`, and the opaque participant identity into the outbox in the same transaction. Keep the outbox independent of group and membership foreign keys, and add/retain PostgreSQL tests for every lifecycle path.
3. The worker query now returns `livekit_room_name` and passes it unchanged to the adapter. Preserve regression tests proving it never derives the room name from `group_id`.
4. PostgreSQL tests now assert that the exact room name and turn ID are copied into outbox jobs, that room names cannot be changed/deleted, that terminal turns cannot reopen, and that only one non-terminal turn exists per group. Worker integration tests assert the exact stored room name reaches the adapter. Still add a sequential two-turn isolation test against a real LiveKit server.
5. The durable `group_audio_turns` table, one-open-turn-per-group index, immutable room/binding triggers, and legal state-transition guard now exist. Implement the repository methods that create/activate/end turns transactionally with the floor lease, and issue tokens only for an active turn after group and membership are rechecked.
6. Make turn creation idempotent and race-safe. A retry after a network timeout must return the same turn only when the same authenticated request/idempotency key is proven; it must not create two active turns.
7. Ensure ending a turn permanently prevents new tokens for that turn. Never reuse a room name, even if LiveKit reports that the room no longer exists. Cleanup must not be the security boundary.
8. Rework revocation semantics: ending a turn should revoke the old speaker and preserve the old room identity in the outbox, but the next turn may be authorized only after the database confirms that the previous turn is ended and no conflicting active turn exists. The security argument for old-token isolation must rely on distinct, never-reused room names and room-scoped grants, not on successful room deletion.

Migration 009 now supplies the durable turn table, room-name and turn-ID columns on both the floor lease and outbox, legacy room backfill, immutable room/binding protections, and legal lifecycle transitions. The worker uses the exact persisted room name. The floor repository still does not create or activate a turn row, and no endpoint writes these fields during a real claim. This remains incomplete groundwork, not a production vulnerability in an enabled audio feature: no audio endpoints or token issuance flow currently exist.


## Per-turn room schema and worker update (migration 009)

The repository now has the first database layer for the candidate isolation strategy:

- `group_audio_turns` stores a permanent turn ID, group ID, lease ID, opaque participant identity, unique room name, state, and lifecycle timestamps. It deliberately does not retain raw Eitaa account IDs. A partial unique index permits only one non-terminal turn per group.
- Room names must use the backend-generated `bisim-turn-<UUID>` form. A database trigger prevents changing a turn's room name or deleting its tombstone row, preventing accidental reuse.
- Floor leases and revocation jobs store the exact `livekit_room_name` and optional `turn_id`. The outbox remains non-cascading.
- Existing legacy floor/outbox rows are backfilled to `group_id::text`, the exact room target used by the former worker.
- The floor-delete trigger now copies room name and turn ID into the outbox transactionally.
- The worker passes `job.livekit_room_name` unchanged to the LiveKit adapter; it no longer derives a room name from the group ID.

This is deliberately not the complete turn lifecycle. `claimGroupAudioFloor` does not yet create a `group_audio_turns` row or set room identity columns, no code issues room-scoped tokens, and the runner is not a running service. The current fail-closed check still blocks claims while any group revocation remains incomplete. Do not relax it until the turn repository atomically closes turns and real-server tests prove old tokens cannot enter or publish in a later turn's room.

## Transactional per-turn repository groundwork (migrations 009–010)

`server/group-audio-turn-repository.js` now provides three database-only operations:

- `createGroupAudioTurn` locks the active group and member, handles expired-floor cleanup through the durable outbox, then inserts a permanent `creating` turn and its matching floor lease with a fresh room name and opaque participant identity in the same transaction.
- `activateGroupAudioTurn` activates only the exact turn/lease while the same authenticated member remains active and the lease remains unexpired. The caller must provision the exact LiveKit room before activation; no token is issued by this module.
- `endGroupAudioTurn` ends only the exact turn and lease. The floor-delete trigger enqueues revocation before deletion; migration 010 then terminalizes the linked turn for explicit release and database-cascade paths.

Migration 010 makes floor deletion terminalize a linked turn, including membership and group cascades. The outbox BEFORE DELETE trigger remains responsible for preserving the exact old room and participant identity. A pending or retryable revocation continues to block the next claim; this conservative fence is retained because real old-token room-isolation behavior has not been proven.

These functions are repository groundwork only and are not called by HTTP routes or production runtime. There is no idempotency-key contract yet for retrying a create request after an ambiguous client/network timeout. No LiveKit room provisioning, token issuance, audio endpoint, client microphone flow, or running worker was added. Unit tests cover repository transaction ordering and validation. The PostgreSQL integration test now exercises concurrent turn creation, activation against the exact floor, end-triggered outbox creation, revocation fencing before the next turn, and unique room names. CI must still prove all migrations and lifecycle/cascade behavior on the current commit.

## Current status

The repository contains PostgreSQL floor-lease and durable-revocation groundwork, a tested batch processor, a tested injectable worker loop, and a pinned/tested-with-mocks LiveKit Server SDK adapter. It still has no started worker service, configured LiveKit server, verified self-hosted token-reconnect behavior, audio endpoint, client SDK, or microphone flow. The existing status endpoint correctly reports `realtimeAudio: not_implemented`. These foundations do not change runtime behavior or imply that voice calling is available.


### Important availability distinction for per-turn isolation

If (and only if) the per-turn room strategy is adopted and its room-scoping tests pass, a pending revocation job for an **ended old turn** does not by itself need to block creation of a new turn. The old token is confined to the old, permanently retired room; the new turn uses a different never-reused room name. In that design:

- The database may permit the next turn once the prior turn is durably marked `ended` and there is no other active turn for the group, even while cleanup/revocation for the old room is pending.
- The outbox worker must still retry revocation and room cleanup against the exact old `livekit_room_name`; it must never target the group's current room or derive a room name from `group_id`.
- A pending old-turn job remains operationally important for resource cleanup, monitoring, and limiting abandoned rooms, but it is not the security fence between turns. Permanent room-name non-reuse and room-scoped tokens are that fence.
- A turn must not be marked `ended` merely because the client released the button or a timer expired. The trusted backend must atomically close the turn, prevent any further token issuance for it, and persist the terminal state before a new turn is eligible.
- If the per-turn isolation property has not been proven against the selected LiveKit version (including reconnect and refresh with old tokens), retain the current stricter fail-closed behavior: unresolved revocation blocks the next floor claim.

This distinction must be reflected explicitly in the future repository implementation and tests. The current `claimGroupAudioFloor` query blocks on every non-completed outbox row and is therefore intentionally stricter than the candidate design. Do not relax that check until the old-room/new-room isolation tests are passing against a real LiveKit server and the database state transition is implemented transactionally.
