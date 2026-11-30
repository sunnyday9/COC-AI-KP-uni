# ADR-0010 Scale out gameplay and story preparation independently

- Status: Adopted. The split runtime and fixture migration rehearsal are complete. Rollout beyond controlled staging awaits [reference capacity and live BYOK validation](../scale-out-staging.md).
- Date: 2026-11-18
- Related: ADR-0001 RoomStorage, ADR-0002 shared solo and multiplayer protocol, ADR-0007 dossier authority and spoiler protection

## Context

The initial deployment runs REST, WebSockets, room execution, and story preparation in one Node process. SQLite holds account data, room snapshots, and story metadata. Sources and prepared artifacts live on local disk. The original deployment target was up to 100 active rooms. The new planning target is thousands of simultaneously connected players and playing rooms, with millions of private story records across owners. Capacity depends on per-room action rates, story size, provider latency, and import volume.

## Target topology

```mermaid
flowchart LR
  A[Players] --> G[HTTP and WebSocket gateways]
  G --> C[Account and story catalog]
  G -->|Enqueue room commands| P[Shared PostgreSQL]
  P -->|Claim commands| R[Room workers by room ID]
  R -->|Commit state, receipts and events| P
  R --> L[BYOK model providers]
  C --> P
  C --> O[Private object storage]
  P -->|Claim preparation jobs| W[Story preparation workers]
  W --> O
  W --> P
  P -->|Replay and fan out committed events| G
```

### Room execution

An active instance is a single writer for its room. Route every command, including membership changes and room settings, through the room's worker. Gateways own their client sockets and subscriptions. Shared account and invite lookup lets participants connect through any gateway. Preserve the room's original story owner and the current host's BYOK identity.

An explicit REST leave removes membership and applies ADR-0005 succession. A WebSocket leave frame ends the subscription. The gateway classifies a close when it observes it. The last owner's ordinary disconnect and the subscription removal are saved together, including when a later drain overlaps cleanup. The room worker can claim this request for up to five minutes during a worker outage. A gateway selects a usable replay or snapshot before confirming presence. It completes the first terminal frame write under the room lock before publishing a new presence lease and cancelling any earlier disconnect request. A failed write rolls back that transaction. The worker rechecks that absence persists in the same fenced write as succession. A failed refresh preserves an existing subscription while membership remains valid. Connections closed by gateway drains or server resets are released as transport interruptions. A crashed gateway stops renewing its presence leases, whose expiry alone has no governance effect.

A host can end a playing multiplayer investigation through `POST /api/rooms/:id/end`. The worker retains the snapshot and transcript, commits terminal events, and cancels any pending actions. An in-flight Keeper draft that loses its author, hosting identity, or playing phase cannot commit game effects. Host transfer keeps the original author and pinned revisions. The worker commits invite joins, readiness, character binding, start, settings, member removal, and host transfer with their sequenced replay events under one lease, including when the room is dormant. Host transfer also commits successor Keeper readiness and clears a pause caused by the previous host. A successor with incomplete BYOK settings sees a pause and can retry the preserved work after configuration.

Store room ownership and a monotonically increasing ownership epoch in PostgreSQL. Gate all durable state transitions on that epoch so a worker that has lost ownership cannot commit a late result. Persist an accepted action and its idempotency key before acknowledging it. Commit each turn's state and sequenced events together, with a durable outbox for fan-out. A new worker restores from the last committed state and resumes accepted work. Provider requests may be repeated after an interruption. Action and turn identifiers prevent repeated commits of rule effects.

Keep hot state and a bounded recent event window in the worker. Store transcript history separately from the room's hot snapshot. Catch up clients by sequence after reconnection, with a bounded snapshot for old cursors. Treat gateway restart as transport loss so a rollout cannot masquerade as a player leaving.

### Story catalog and preparation

Use tenant-scoped, cursor-paged metadata in PostgreSQL and private object storage for source files and prepared artifacts. Look up by owner, story ID, and artifact revision. Pin a coherent source and prepared artifact revision for each room. A preparation worker publishes a completed revision only after all required objects are available. Existing rooms can continue using their pinned revision.

Run OCR, indexing, and dossier generation in a durable job queue with independent worker concurrency, retry budgets, deduplication, and backpressure by account. A PostgreSQL job table and outbox can support the first multi-host deployment. Measure contention before selecting a dedicated broker. Keep retrieval scoped to the selected story. A global vector index would serve a separate cross-story search feature.

### Overload and operation

Budget active and queued Keeper work separately from imports, with provider-level deadlines and backoff. Measure connection count, active rooms, turn queue wait, provider latency, p95/p99 action echo and catalog latency, event-loop delay, database pressure, memory, and recovery time. Run sustained play, import bursts, cold-cache reads, reconnect spikes, and worker-loss tests on the intended deployment. Use short controlled live-provider runs to measure BYOK latency and quota behavior.

## Implemented first stage

- The existing SQLite deployment runs one gameplay process. Opt-in local child processes execute story indexing and dossier generation, one process per admitted job. Overload returns a retryable response, and the existing operation ID and progress frames continue to work. Interruptions require client retry.
- The story artifact location index resolves known UUID paths directly. Legacy files remain readable. Writes replace complete JSON files atomically. Reveal checks reject mismatched dossier and anchor revisions, and loaded index and dossier caches have size budgets.
- The stories endpoint has a paged form alongside the compatibility array. Room membership and stories have indexes for owner-scoped operations.
- The room runtime bounds active instances, per-room queued actions, and concurrent Keeper turns. It batches concurrent turn snapshot commits, skips periodic writes for unchanged state, and releases retired subscription entries. The server detaches a WebSocket that exceeds the inbound message or outgoing send-buffer limit. These two server-imposed cutoffs clear subscriptions and preserve room ownership. Ordinary disconnects and explicit leaves retain ADR-0005's room governance.

## Shared staging

Two HTTP gateways can share [sign-in and private account settings](../DEPLOYMENT.md#61-双网关账号预发布环境113) in PostgreSQL and an [owner-scoped story catalog](../DEPLOYMENT.md#62-双网关私有剧本目录114) with private object storage. An independent [story preparation worker](../DEPLOYMENT.md#64-共享剧本准备进程116) can recover an interrupted job and publish a complete revision. Story owners can see progress through either gateway.

The opt-in [shared room staging process](../DEPLOYMENT.md#63-单进程共享房间预发布115) keeps one authoritative gameplay process, stores rooms and membership in PostgreSQL, and restores solo and multiplayer rooms over the existing protocol. With [shared story preparation and storage enabled](../DEPLOYMENT.md#65-共享房间固定剧本版本118), each new room pins the verified source and preparation revisions. Saved rooms retain access to those revisions after regeneration or catalog deletion. Fixture-only staging uses prepared files under a separate root.

A separate opt-in [worker failover stage](../DEPLOYMENT.md#多房间进程故障恢复预发布120) gives each active room a renewable PostgreSQL lease and a monotonic epoch. It restores the accepted batch and fences turn results, state, room events, and outbox rows in one commit. It supports direct worker connections or separate HTTP and WebSocket gateways. The gateways route authenticated room commands to the worker and deliver committed events in sequence. Gateways replay recent events directly from the committed sequence in PostgreSQL. Workers scan a bounded, indexed set of expired leases for queued turns and unfinished openings. A committed start can run its opening without another client command. Rooms paused for Keeper setup or provider pressure stay out of recovery until the pause clears. Workers retain the latest 200 event sequences and archive transcript messages separately. The Keeper reads past the hot snapshot only when its existing prompt window can fit older narrative. An expired or incomplete cursor, or a replay above 512 KiB, receives a snapshot with at most 40 messages and a transcript cursor. The fixture import and restore exercise the cutover tooling. Actual cutover still requires an operator-owned checkpoint and reconciliation.

## Local capacity check

On November 18, the synthetic smoke opened 1,000 playing rooms over 1,000 WebSockets and seeded 1,000,000 story metadata rows. It completed three rounds of one mock Keeper turn per room.

| Action pattern | Player echo p95 | Mock Keeper reply p95 |
|---|---:|---:|
| 1,000-action burst before snapshot batching | 15.364 s | 15.378 s |
| 1,000-action burst after snapshot batching | 2.811 s | 11.488 s |
| 1,000 actions over 15 seconds per round after batching | 81 ms | 948 ms |

The run exercised a paged catalog read per round. It used one local Windows host, short transcripts, synthetic metadata and a mock Keeper. It provides a repeatable single-host smoke workload. Target deployment acceptance requires sustained mixed traffic and live-provider and failure tests.

### Reproduction for #112

A second local Windows run on November 18 completed all 3,000 mock turns in each workload against 1,000 playing rooms and 1,000,000 story metadata rows. The harness pinned 16 concurrent Keeper turns and disabled Keeper chunk streaming.

| Action pattern | Player echo p95 | Mock Keeper reply p95 | Catalog page p95 |
|---|---:|---:|---:|
| 1,000 actions over 15 seconds per round | 1.141 s | 2.274 s | 3.430 s |
| 1,000-action burst | 3.852 s | 12.137 s | 4.051 s |

Each catalog p95 comes from only three page reads. Latency varied between local runs. The transport reset regression tests independently exercise inbound and outbound size limits.

## Rollout

1. Deploy the single-host stage with a matched backup of SQLite and the artifact directories. Set per-host limits from staging measurements and use the readiness and liveness endpoints.
2. Add PostgreSQL and object storage adapters and validate transfer of existing users, owner-scoped stories, and room state. Move list consumers to paged catalog reads. Switch preparation to durable jobs and publish immutable artifact revisions.
3. Add gateways and fenced room workers. Test two-host ordering, duplicate action submission, worker loss mid-turn, replay, and rolling upgrades before routing live traffic to multiple gameplay instances.

Use the [SQLite migration and rollback rehearsal](../MIGRATION-REHEARSAL.md) for cutover and the [scale-out acceptance plan](../scale-out-staging.md) for rollout sign-off. The [staging evidence](../scale-out-staging-results.md) records the measured budgets and remaining validation.

In direct mode, retiring a leased room instance resets open sockets subscribed to that room. Reconnection activates the room on a process that holds or can claim its lease and resumes accepted work. A transport reset preserves membership and ownership.

When live fan-out detects a sequence gap, the gateway can send a fresh room snapshot over the existing connection and continue from its sequence. Each gateway allows up to 16 active gap recoveries with one snapshot request per room and a 2 MiB frame budget. Recovery scans resume after the last admitted room so waiting rooms get a turn when slots open. The gateway sends the snapshot to still-current subscriptions belonging to members listed in that snapshot. Failed writes, oversize frames and unavailable snapshots fall back to reconnect. The durable replay window stays at 200 events.

The gateway's first terminal frame write has a one-second timeout. Bound its impact on room command latency in [staging #126](https://github.com/sunnyday9/COC-AI-KP-uni/issues/126).

The single-host stage retains full room history in snapshots. Catalog pages address story metadata. Source bytes, derived artifacts, live providers, long sessions, and cross-host recovery need independent capacity and fault tests.
