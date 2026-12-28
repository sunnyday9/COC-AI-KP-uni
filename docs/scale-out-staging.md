# Scale-out staging acceptance

This plan defines the reference workload and initial acceptance budgets for [#126](https://github.com/sunnyday9/COC-AI-KP-uni/issues/126). The target is 5,000 simultaneous WebSockets, 2,500 playing rooms and 3,000,000 private story catalog records.

| Task | Where to start |
| --- | --- |
| Verify the measurement code without provisioning services | Run `node --test "e2e/staging/*.test.mjs"` |
| Reproduce a small workload with synthetic accounts and isolated fixtures | [Local generator](#running-the-synthetic-load-generator) |
| Check two explicit gateway replicas from a separate process | [Shared staging preflight](staging-preflight.md) |
| Prepare target-network traffic, lifecycle controls and telemetry | [Distributed runner inputs](#preparing-the-distributed-runner) and [reference deployment](#reference-deployment) |
| Review prior evidence or sign off a run | [Measured results](scale-out-staging-results.md) and [budgets](#initial-acceptance-budgets) |

Record the tested commit, hardware, process counts, limits, fixture seed, and raw results with each run. Keep the deterministic run and the separately approved [live BYOK check](#live-byok-check) identifiable in the results.

## Reference deployment

| Role | Replicas | Resources per replica |
| --- | ---: | --- |
| HTTP and WebSocket gateway | 6 | 2 vCPU, 4 GiB RAM |
| Room worker | 5 | 4 vCPU, 8 GiB RAM |
| Story preparation worker | 2 | 4 vCPU, 8 GiB RAM |
| PostgreSQL primary | 1 | 8 vCPU, 32 GiB RAM and SSD-backed storage |
| Load generator | 1 | 8 vCPU, 16 GiB RAM |

Use independent processes, a private S3-compatible bucket, and a shared PostgreSQL primary on the intended deployment network. Record the database and object storage versions, pool settings, service-to-database latency, and object storage latency. Distribute sockets evenly across gateways and place both members of each multiplayer room on different gateways. The 2,000 cross-gateway rooms and 500 solo rooms produce up to 4,500 distinct room subscriptions across gateways. With the current 1,024-room cap per gateway, six replicas leave capacity for one gateway to restart. Use the observed peak on each replica to verify the reconnect placement. Capture throughput, memory, and event-loop delay on the generator to verify it can sustain the offered load.

## Deterministic workload

- Create 2,500 playing rooms, including 2,000 two-player rooms and 500 solo rooms. Maintain 500 additional idle connections for a total of 5,000 sockets. Use an even spread of client schedules so a paced run offers about 100 actions per second, approximately one per room every 25 seconds.
- Seed 3,000,000 catalog records across at least 5,000 owners. Include small libraries and at least one library with 250,000 records. Cycle through first and later keyset pages and separate cold reads from warm reads. Attach actual synthetic sources and coherent prepared artifacts to at least 120 titles, exercised in both story workflows. Include 40 text files, 40 illustrated documents, and 40 PDFs requiring OCR. Record actual source and artifact size distributions and reuse playable fixtures across the active rooms.
- Warm up for five minutes. Run at least 30 minutes of mixed paced play, catalog requests, and two imports per minute. Issue an extra 20 imports within one minute. Use deterministic Keeper delays with expected p50 near 100 ms and p95 near 800 ms, including occasional multi-second calls and explicit rate limits on one provider origin. Count setup, admission, and recovery requests separately.
- During the mixed run, submit 500 actions in one second. Disconnect and resume at least 1,000 clients. Include both recent cursors and cursors requiring a bounded state response. Restart one gateway and each room worker one at a time. Kill a worker with a known action acknowledged and another with a staged rule effect. Keep paced traffic on the other rooms throughout.
- Record initial responses and terminal outcomes by stable action ID. After recovery, resubmit each interrupted ID through another gateway. Reconcile accepted IDs against durable receipts and committed rule effects. Compare live event sequences on both multiplayer clients.

## Initial acceptance budgets

| Measurement | Budget |
| --- | --- |
| Paced player echo | p95 ≤ 500 ms, p99 ≤ 1.5 s |
| Paced Keeper completion with the deterministic provider | p95 ≤ 2 s, p99 ≤ 5 s |
| Catalog metadata page at limit 25 | p95 ≤ 200 ms, p99 ≤ 750 ms, cold reads recorded separately |
| Paced unexpected request or operation failure | ≤ 0.5% for each of player actions, catalog requests, imports and established WebSocket connections. An action slot with a known disruption and no send counts against workload attainment. Record deliberate disconnects and reconnect failures in the recovery results. |
| Burst admission | Record immediate overload separately. At least 99.9% of the original actions reach a terminal receipt within 30 s of the burst using bounded retry. |
| Acknowledged actions and committed rule effects | Zero lost acknowledged actions, zero duplicate committed effects, and zero client sequence regressions |
| Recovery | At least 99% of affected clients rejoin within 30 s of each induced failure, and all recoverable acknowledged actions resolve within 60 s. A saved pause is recorded with its cause. |
| Saturation | No OOM or persistent queue growth. Each process stays below 80% of its memory limit after warm-up. Report PostgreSQL connection occupancy, query latency, lock waits, CPU and I/O, and oldest pending action and import age. |

Sample query pressure and process memory through the entire run. Report p95 and p99 separately for paced, burst, reconnect, and recovery windows, with counts and offered versus achieved rate. Record queue wait and provider service latency separately. Count explicit overload and policy pauses by code even if the client later succeeds. A local smaller fixture run can verify the harness before the reference deployment is available.

## Live BYOK check

Use a separately approved staging account, provider, credential, time window, and spending cap. Use two rooms and include a reconnect. Stop after five minutes, 20 completed turns, 50 provider requests, or the approved spending cap, whichever comes first. Record quota responses observed within that window. Record the provider request count, latency, retry or rate-limit counts, and any failures. Store only aggregate measurements and exclude endpoints, credentials, response text, and player data from the report. This check measures the approved provider and account at the tested rate.

### Two-room BYOK rehearsal

Run from a checkout with Node 24 and workspace dependencies installed. `e2e/byok-rehearsal.mjs` starts a local gateway with disposable SQLite data. The default run uses a simulated provider. The `--live` run uses the approved provider with the same local SQLite fixture. The rehearsal opens two solo rooms through real WebSockets, reconnects, and requires a new Keeper round in each room.

Distributed staging BYOK acceptance requires a separately approved live run against the deployed gateways backed by PostgreSQL and S3.

```powershell
npm run --silent staging:byok -- --report mock-byok.json
foreach ($scenario in 'guard-deadline', 'guard-turns', 'guard-requests', 'guard-spend', 'guard-tokens') {
  npm run --silent staging:byok -- --scenario $scenario --report "$scenario.json"
  "$scenario exit code $LASTEXITCODE"
}
node --test 'e2e/lib/byok-*.test.mjs'
```

Use a fresh output path per run. The shorter mock scenarios verify individual limits and may stop before the two-room checkpoint. The shutdown regression disconnects the client while the simulated 50th provider request is in flight and checks that the ledger reaches a terminal state before the report is read.

### OpenCode Go regression scenarios

Run `node e2e/byok-rehearsal.mjs --scenario regression-all --report <new-file>` for the combined local mock. Set `STAGING_BYOK_MOCK_MODEL` to `hy4-flash` or `deepseek-v4.1-flash` to exercise either model label. Install the client workspace dependencies for the ending checks. The scenarios also run individually as `regression-a` through `regression-d`.

- A checks the opening after lobby chat and the pending state on reconnect.
- B checks non-d100 dice and structured opposed and melee results.
- C primes nine turns and 22 tool messages in the isolated room. The next turn uses the normal summary trigger, and the report checks summary content and the persisted cursor.
- D checks the persisted ending from a Keeper tool call. Client Vitest checks the review route and export date with local fixtures.

`STAGING_BYOK_REQUEST_LIMIT` and `STAGING_BYOK_TURN_LIMIT` accept positive integer overrides up to 50 requests and 20 completed turns. `STAGING_BYOK_TOTAL_TOKEN_CAP` is optional and requires OpenCode Go usage accounting in live mode. For an approved Go run, set `STAGING_BYOK_OPENCODE_USAGE=1` to collect provider usage. The relay uses the reported total, which already includes any reported reasoning allocation. It leaves spending reserved for reconciliation against the provider bill.

Mock regression scenarios (`regression-a` through `regression-d` and `regression-all`) use a fixed output limit of 1024 tokens and ignore `STAGING_BYOK_MAX_OUTPUT_TOKENS`. Live regression scenarios default this setting to 1024 and reject values below 768 because `summarizeLongTerm` sends `max_tokens: 768`. Other live runs default to 128.

With a token cap, the relay dispatches one request at a time. After each response it blocks subsequent requests when the reported total reaches the cap or usage cannot be verified. The last admitted request can exceed the threshold. The report records this behavior as `tokenEnforcement: "after_usage"`. Use the request, time, output token and spending bounds alongside this cutoff.

For an approved live rehearsal, set `STAGING_BYOK_APPROVED=1`, `STAGING_BYOK_PROVIDER_URL`, `STAGING_BYOK_MODEL`, `STAGING_BYOK_SPEND_CAP_MICROS` and `STAGING_BYOK_REQUEST_COST_MICROS`. Spend values are integer millionths of the billing currency. Set `STAGING_BYOK_WINDOW_MS` to the approved runtime limit, up to 300,000 ms. The account owner supplies the exact Chat Completions model and a per-request upper bound covering billable input and output, including reasoning where applicable. Confirm provider pricing and quotas before setting these values.

Inject `STAGING_BYOK_API_KEY` through the staging secret store or a masked local prompt. Run the following only inside the approved window after setting the other inputs.

```powershell
$env:STAGING_BYOK_API_KEY = Read-Host 'Staging test key' -MaskInput
try {
  npm run --silent staging:byok -- --live --report live-byok.json
  $LASTEXITCODE
} finally {
  Remove-Item Env:STAGING_BYOK_API_KEY -ErrorAction SilentlyContinue
}
```

The runner reserves the approved per-request upper bound before sending. With `STAGING_BYOK_GEMINI_USAGE=1`, the relay reconciles complete usage for the supported Gemini model and retains the reservation for unknown usage. The JSON contains an estimate, so use the provider billing console for actual charges. Save the aggregate JSON and exit code as rehearsal evidence.

On 2026-12-12, 11 BYOK tests and six mock scenarios passed. The ordinary two-room mock and the simulated 429 each completed six new Keeper rounds per room after reconnect. The four stop-rule scenarios reached their respective limits, and all six reports finished with zero pending requests. A live invocation without approval exited before provider startup.

The [local Gemini rehearsal](https://github.com/sunnyday9/COC-AI-KP-uni/issues/126#issuecomment-7625906359) used a 2,560-token output cap and completed five new Keeper rounds per room after reconnect. The report contained 50 attempts, 39 HTTP 200 responses, 10 HTTP 400 responses and one pending reservation. The shutdown regression now requires the last request to reach a terminal state and keeps the reservation when its usage is unknown. This rehearsal used local SQLite. Target-environment provider validation remains pending.

## Sign-off

Record each budget as passed, missed, or unmeasured. Attach the migration and rollback rehearsal evidence and the deterministic and live BYOK results. A reference run is pending until staging is provisioned. See the [local measurements and raw report identifiers](scale-out-staging-results.md).

Retain the underlying counts and planned disruption gaps with the scorecard. See [#134](https://github.com/sunnyday9/COC-AI-KP-uni/issues/134) for the follow-up on shared reference targets.

## Running the synthetic load generator

This entry point runs a one-host workload with loopback PostgreSQL and object storage fixtures. Start with the local profile to confirm fixture setup, report generation and fault behavior.

Use Node 24 or later and install the workspace dependencies with `npm ci`. Provision an empty PostgreSQL database and a same-named role matching stage126_<10 lower-case hexadecimal digits>. Provision an empty private S3-compatible bucket named fixture-stage126-<10 lower-case hexadecimal digits>. Supply the PostgreSQL connection URI in `STAGING_DATABASE_URL` and the S3 fixture JSON in STAGING_S3_FIXTURE. The object contains endpoint, region, bucket, forcePathStyle and credentials as used by the shared-story integration test. Supply secrets through the environment without echoing either variable. Both endpoints must use explicit IPv4 loopback addresses and ports. Dispose of the dedicated database, role and bucket after each run.

Run `node e2e/staging-load.mjs`. Set `STAGING_REPORT` to a new file path for the JSON report. The default local profile starts two gateways, two room workers and one preparation worker. `STAGING_PROFILE`=reference selects the workload counts from this plan while keeping the generator and child processes on one host. It exercises the reference workload shape and does not qualify as the reference deployment. Collect the distributed topology and resource-limit evidence separately. `STAGING_PROFILE`=target reads the versioned target manifest named by `STAGING_TARGET_MANIFEST` only when `STAGING_TARGET_APPROVED=1` is set explicitly. It validates the reference 6/5/2 topology, revision and resource limits, staging-only boundary, 15-second lease, HTTPS/TLS endpoints, secret-store references, replica identities, and manifest hash offline. With runtime enablement absent, it exits with code 3 before any network connection or child process. Runtime enablement also requires the target configuration below. Verify one manifest without network access with `node e2e/staging-target-manifest.mjs <manifest.json>`. With the application's default PostgreSQL pool maximum of 10, provision at least 160 connections for the reference placement or size the pools explicitly, leaving headroom for maintenance.

### Target dependency ownership, seed and cleanup contract

The unit 2 dependency adapter lives in `e2e/staging/target-dependencies.mjs`. It validates fixture ownership after the CLI completes offline manifest validation.

- A manifest's `boundary.dedicated` declaration is not enough. Before opening PostgreSQL or S3, the adapter requires an authenticated HTTPS fixture-confirmation response from the target controller (`POST <controller.endpoint>/v1/staging-fixture/confirm` with the bearer token from `controller.credentialsSecretRef`). The confirmation must bind `runId`, `manifestHash`, `deploymentSha`, the staging-only/non-production/dedicated boundary, the exact database endpoint/name/role with that cluster's database OID, role OID, server version and optional system identifier, the exact bucket/endpoint/region/`cleanup.objectPrefix`, and an explicit cleanup authorization limited to `delete-run-rows` and `delete-prefix` with `dropDatabase`, `dropRole` and `dropBucket` all false.
- Secrets resolve only through an injected secret-store resolver. PostgreSQL credentials and S3 access keys are validated JSON payloads; the adapter never falls back to `PGPASSWORD`, `AWS_*` environment credentials, profiles or the instance metadata chain. PostgreSQL uses TLS `verify-full` with the configured CA and hostname verification. S3 uses HTTPS, path style and explicit credentials, then checks the bucket head, region header or bucket location when available, private anonymous listing denial and an empty bucket before anything is written.
- Live probes compare the actual PostgreSQL database OID, role OID, server version, system identifier when confirmed, database/role names and active TLS against the confirmation. S3 probes verify the confirmed endpoint, bucket and prefix plus private access. Any confirmation, credential, TLS, identity, schema, non-empty database or non-empty bucket failure stops before a write or delete statement; the proof records `cleanup.triggered=false` and `no-write-started`.
- The seed stage reuses `e2e/staging/fixtures.mjs` (`seedAccounts`, `seedRooms`) and the existing workload inputs. It requires the deployed schema tables to exist and be empty, accepts a prepared-revision pin supplier between catalog and room seeding, and returns the existing catalog counts plus fixture row counts.
- Every target gateway, room worker and preparation worker must use `STORY_S3_KEY_PREFIX` equal to `cleanup.objectPrefix`. Use a slash-terminated namespace such as `stage126/<runId>/`. This scopes all story object operations to the same namespace the fixture lifecycle is authorized to clean.
- Cleanup re-verifies the confirmed live identity before deleting only fixture-owned database rows and objects under the exact `cleanup.objectPrefix`. It never drops the database, role, schema or bucket. It is idempotent, retains and reports objects outside the prefix, and runs on success, seed failure, partial initialization and abort; proof JSON is scanned against resolved secret values before it is emitted.
- `npm run staging:target-fixture:local -- --output <new-directory>` provisions an exactly owned disposable PostgreSQL 16 and MinIO TLS fixture in the local Docker context, verifies seed counts, success/failure/partial/abort cleanup, identity/TLS/credential/private-bucket rejection without mutation, exact-identity cleanup guards, redaction and idempotence, then removes the captured container IDs and temporary certificate directory. It writes `fixture-proof.json` and `exit-code.txt` and does not contact any target or shared environment.

### Telemetry collector contract

`e2e/staging/telemetry.mjs` normalizes local and target samples under one schema. Each sample carries `runId`, `deploymentSha`, UTC `at`, `phase`, `source` (`process`, `postgres`, `object-storage`, `generator`), `role`, `replicaId` and, for process samples, `instanceId` and `revision`. Samples are rejected when their run, revision, role, replica, instance or phase window disagrees, and missing expected replicas or metrics stay visible in the report as `unmeasured`. Out-of-order samples aggregate by timestamp; identical duplicates are ignored and conflicting duplicates are rejected. Replacement records link the previous and next instance samples with `actionId`, `requestedAt`, `exitedAt` and `readyAt`. The local harness also probes the owned bucket under `staging-probe/<runId>/` with real put, head, verified get and delete operations. `report.telemetry` holds the summary, while the scorecard `saturation` and telemetry checks require complete phase coverage and enforced memory limits; the target profile requires an authorized telemetry source before seeding. An authorized source is a GET to `<telemetry.endpoint>/v1/telemetry` with the bearer token from `telemetry.credentialsSecretRef`, returning a versioned envelope for the same run and deployment SHA with normalized samples, replacement records and optional generator rates.

### Diagnostics timeline and attribution contract

`e2e/staging/timeline.mjs` owns an append-only timeline bound to one `runId` and `deploymentSha`. Every record carries sequential `seq`, `timelineId`, UTC `at`, nondecreasing monotonic `sinceStartMs`, `phase`, `event`, `initiator` and `intent` from trusted vocabularies, plus optional `replicaId`, `instanceId`, `revision`, `actionId`, `requestId`, `connectionId`, `clientId`, `roomId`, `code`, `stage`, `name`, `causeCode`, `cleanup` and related finite fields. `code`, `stage`, `name`, `causeCode` and `cleanup` are checked against explicit safe allowlists rather than raw error strings. Unknown fields, free text, non-finite values, monotonic clock regression, revision mismatches and cross-run records are rejected. Mock provider events use the synthetic keeper classification and never label a real provider.

`e2e/staging/diagnostics.mjs` classifies `client_closed` rows as `planned_reconnect`, `gateway_drain`, `worker_stop`, `teardown`, `timeout`, `unexpected` or `unclassified`. Attribution requires an exact unique match on timeline ID, action ID, connection ID, request ID or replica plus instance ID. Every row field supplied for correlation must match the selected event, duplicate action, request or instance candidates resolve to `ambiguous`, and `worker_stop` events that carry a role or are worker-stop operation events must also corroborate role, replica, instance and revision against the lifecycle `OperationRecord`. Lifecycle drains and worker stops are corroborated by matching `OperationRecord` evidence. Missing correlation, contradictory fields, ambiguity, stale instances, lifecycle mismatches and foreign runs stay `unclassified`; fault-window proximity never attributes by itself. `TimeoutError` timeouts require timeout evidence and stay distinct from explicit cancellation, which records the cancelled intent and teardown classification. `sanitizeSetupFailure` keeps only `stage`, safe `code`/`name`, `phase`, `initiator`, `intent`, UTC `at`, verifiable `timelineId`, safe `causeCode` and cleanup state, never raw messages, stacks or credentials; completeness requires every tuple field to match the referenced `setup_failure` timeline event exactly. `attributionGate` validates the timeline, client-closed and setup-failure summary schemas and counts, requires the summary to match expected `runId` and `deploymentSha`, returns `missed` for observed unclassified closes, `unmeasured` for structural mismatches, missing timeline or incomplete setup-failure evidence, and `passed` only when the evidence is complete. Scorecards recompute the gate from diagnostics instead of accepting a caller-supplied attribution override; `referenceWorkload`, `budgets` and both local/reference scorecard output carry that result.

`e2e/staging-load.mjs` records lifecycle, connection, reconnect, planned fault, action, setup-failure, teardown and cleanup events through the existing single runner and lifecycle/telemetry evidence. `report.scope` binds `runId` and `deploymentSha` for downstream checks, and `report.timeline`, `report.diagnostics` and `report.attribution` are additive fields; legacy report fields and local behavior remain unchanged, and `ROOM_WORKER_LEASE_MS` defaults remain unchanged. Redacted projections of the old `5bf86fb` and `4b931a1` reports live under `e2e/staging/fixtures/`; replay keeps their missing timeline/setup-failure evidence and all 25 unclassified client closes failing closed. Rewriting runner source at runtime is not part of the harness.

Set `STAGING_PACED_CHAT_RETRY=client` to compare the client's same-socket `storage_unavailable` retry policy under paced traffic. The default `single` sends each paced action once. The client mode shares the confirmation timeout and bounded backoff with the room store. It keeps the original action ID and content and stops when a receipt or player echo arrives, the original socket closes, or the retry budget is exhausted. The report records each mode and `summary.paced.clientDelivery` separately tracks first sends without a receipt, completions after retries, and durable completions without a live reply. Its latency percentiles start at the first WebSocket send. Retries never count as new paced offers or first dispatches. Both modes stop sending paced actions and scoring wire replies at the same cutoff, ten seconds after the scheduled paced window ends. The client retry confirmation window starts at each actual send and also stops at the common cutoff. Durable terminal observations can include later reconciliation. Incremental reconnect replay counts as client-observed completion for backlog age and is recorded separately from live delivery.

In client mode, after a verified room snapshot or completed incremental replay, the generator resends previously dispatched actions that still lack a receipt or observed echo, preserving the original action ID and content. The report lists the dispatch times and gateways in each action's `reconnectResends` and totals them in `summary.paced.clientDelivery.reconnectResend`. Live Keeper frames, replayed frames, and durable completion retain their existing scoring.

Individual overrides use the STAGING_ prefix. Useful controls include GATEWAYS, ROOM_WORKERS, PREP_WORKERS, ROOMS, MULTI_ROOMS, IDLE, OWNERS, METADATA, LARGE_LIBRARY, ARTIFACTS_PER_FORMAT, WARMUP_SEC, PACED_SEC, ACTIONS_PER_SEC, CATALOG_PER_SEC, IMPORTS_PER_MINUTE, IMPORT_BURST, BURST, RECONNECT, LEASE_MS, JOIN_CONCURRENCY, PG_POOL_MAX and SEED. The reference profile seeds the first 250,000 metadata records into one account and spreads remaining records across the other accounts. Metadata distinguishes equal timestamps and a mix of owner sizes. Actual prepared fixtures are spread across accounts and assigned to rooms in both workflows. Metadata-only placeholders have no source bytes.

Model responses for gameplay and dossier generation are deterministic fixtures. Gameplay exercises the application's admission queue, retry policy and persisted turn pipeline. Preparation still performs a real upload, parse or OCR, indexing, coverage calculation, artifact publication and shared storage read. DOCX fixtures contain a raster illustration. PDF fixtures have raster pages without a selectable text layer. Recorded import status identifies the preparation stage when a fixture fails. Source and artifact sizes in the reports describe these generated fixtures. They do not model a real-corpus size distribution.

The report retains action responses and codes as observed on the socket, including replies received after the generator's 2.4-second admission wait. This captures gateway retry responses that can arrive after its 2.5-second relay deadline. The report keeps sent actions with no observed response separate from received retry responses and durable receipts. It also retains observed terminal receipt timings, event comparisons, client reconnect latency, replica memory and queue sampling. HTTP catalog samples label the first observation per owner separately from repeat reads. Those labels do not establish a physically cold database cache. The database latency probe includes queue queries and network round-trip. The load report samples total client backend occupancy and groups fixture wait events by replica, wait kind and event. PostgreSQL host CPU, physical storage latency and enforced process ceilings require deployment telemetry. Provider service timings exclude internal retries' waits and worker admission queue waits. The worker metrics carry admission-wait counters separately.

Read `workload.referenceWorkload` before interpreting the diagnostic `budgets`. The scorecard compares actual catalog rows, owners and largest library, complete active prepared revisions with a nonempty source in each of TXT, DOCX and PDF, initial and paced-start occupancy, ready replica counts at paced start, measured warmup and paced window lengths, observed action and import offers, and verified client resumes to the reference targets. Gateway readiness comes from the readiness endpoint and room worker readiness comes from the worker startup signal. Each preparation worker must complete the database claim call after initialization. These startup checks count only replicas still active at paced start. A smaller run can finish successfully and pass individual diagnostic budgets while missing the reference workload. `workload.referenceAcceptance` remains unmeasured with the generator and child processes on one host and dependencies reached over loopback.

`workload.offers` reports generator intents and `workload.submissions` reports when each action reached its first WebSocket send and each import reached its first upload request. Both record totals, time between the first and last entries, and counts within each declared window on the generator's monotonic clock. The scorecard requires both offers and first dispatches at 100 actions per second and two imports per minute over the paced window, 500 actions within the declared one-second burst, and 20 imports within the extra one-minute burst. Closed sockets and imports that fail during source generation can leave an offer without a dispatch. Retries do not add to the first-dispatch count. Late attempts remain visible in the totals and their span. The diagnostic budgets separately measure admission and successful completion.

The paced action schedule counts the planned slots in `workload.offers.pacedActions.scheduled`. A known client reconnect or gateway drain can reassign an unissued action to an unaffected, verified playing room. Reassignment continues after a failed resume until the original client verifies its room subscription. Replacement rooms rotate across eligible owners. An unexpected disconnect stays with its original slot so a missing send still counts against attainment. `workload.plannedDisruptions` records affected offers, replacements sent within the window, and remaining gaps. The reference requires the full count and an average of at least 100 first sends per second. Each second of the paced window also requires at least 90 first sends, counted by actual send time, with no gap longer than one second between sends or at the window boundaries. These checks allow some timer jitter while catching gaps that later traffic could conceal. `summary.paced.allResponseCodes` and `sentWithoutResponse` describe service replies and unanswered sends separately from these gaps. The application-failure budget includes sent actions and unexpected gaps. A planned slot that never sends is covered by the workload check and the recovery budgets. If a run stops after paced traffic starts, the report retains the available window evidence and records the setup failure.

`reconnect.client_wave` reports distinct clients selected (`targeted`), clients with a recorded attempt (`attempted`), and clients that received a verified playing-room snapshot or completed room replay (`verifiedResumed`). The reference workload requires 1,000 verified resumes. Each client contributes once across retries. The separate `budgets.clientWaveRecovery` check uses distinct verified resumes within 30 seconds from the start of the wave (`verifiedResumedWithin30s`) and requires at least 99% of the configured reconnect count. The `offered`, `failed` and `within30s` fields retain attempt totals.

The occupancy evidence counts sockets open simultaneously. A room appears as playing only when at least one connected client has a verified subscription and a playing snapshot or phase event. A successful initial join requires a playing snapshot for the requested room. Reconnect replay can use the last known room phase if it carries no new phase event. The initial sample records actual and planned socket and room subscription counts per gateway and checks that both players in each multiplayer room are placed on separate gateways. Samples at phase boundaries and roughly once a second record occupancy and placement during warmup, paced traffic and any recovery extending past the paced window. The report includes ranges, the longest gap between samples, and the number of samples that observed 5,000 sockets and 2,500 playing rooms together. The scorecard verifies initial and paced-start coverage and compares the sampled peak of client-confirmed room subscriptions against the room cap. Pending subscriptions and peaks between samples require gateway telemetry. Sustained occupancy remains unmeasured through deliberate reconnects and restarts.

Run `node --test e2e/staging/*.test.mjs` to check late action replies, synthetic Keeper faults in mixed turns, and scorecard behavior for nominal, underfilled and aborted runs, late offers or submissions, missing submissions, planned disconnects, uneven paced sends, missing replica readiness, and failed, duplicate and successful reconnect attempts without provisioning services.

A worker fault is armed at an acknowledged action or after an HP change has been staged. The generator selects a connected playing room with an active lease for the exact worker scheduled to stop. If no eligible lease appears before the selection timeout, the report records that missed fault. The synthetic Keeper matches the fault action anywhere in the current turn batch, including when a paced action follows it. A replacement worker replays the staged effect after lease takeover. Interruptions use the same action ID and the harness compares the observed terminal status and supplied message IDs with the durable receipt. The generator schedules the client disconnect wave, gateway drain and first worker fault independently at 25%, 40% and 55% of the paced window. The paced overlap check requires the gateway replacement and each interrupted worker action to recover before the window ends, with an unaffected gateway or a separate room dispatching at least one paced action during each respective disruption. The gateway uses the runtime's signal handler, moves affected sockets to surviving gateways and records the room subscription peak. Its recovery check includes the replacement readiness probe and compares room, user and role before the drain and after replacement. The client wave exercises both the recent replay cursor and the bounded snapshot path. Timing and recovery samples, along with any missed fault barrier, are visible in the report.

## Preparing the distributed runner

For a local renewal-contention check, set `TEST_SHARED_ROOMS_DATABASE_URL` to a disposable PostgreSQL database and run:

```powershell
npm run test --workspace=server -- src/routes/sharedRooms.test.ts -t "row lock blocks a three-second lease renewal"
```

The test holds the target room's database row until its three-second lease expires. It checks that another room on the same worker still completes a turn, then reconnects to a replacement worker, checks the replayed receipt and verifies one committed rule effect.

This repository's current generator owns local child processes and communicates with the synthetic Keeper over child-process IPC. Its database and object store contacts are IPv4 loopback fixtures. A run on the target network needs an adapter for the deployment's lifecycle controls as well as the gateway addresses.

| Input | What to provide for a run |
| --- | --- |
| Placement and revision | Deployment identity, exact commit, generator placement, and the node, process or container identity and enforced resource limits of every gateway, room worker and preparation worker |
| Traffic and storage | Gateway HTTP and WebSocket addresses reachable from the generator, a dedicated empty PostgreSQL database and role, and a dedicated private S3-compatible bucket. Supply credentials through the staging secret store. |
| Lifecycle and fault control | Use the deployment controller to start a replacement, drain a named gateway and kill the exact room worker that reports the expected fault stage. Associate each signal with the run, replica instance and action ID. The synthetic preload needs a local launcher that can relay its IPC signals. Keep fault controls on the staging control path. |
| Readiness and telemetry | Gateway readiness responses, room-worker startup and preparation claim signals, per-replica memory and event-loop measurements, database pool and host pressure, object-store latency, and generator timing. Keep the data collected before and after each replacement. |

Rehearse with distinct gateway and worker replicas on the staging network before seeding the reference workload. Verify access to the intended database and bucket, confirm the planned placements, then run a small deterministic workload with a gateway drain and both worker fault stages. Capture the pending receipt before each worker kill, the higher ownership epoch and completed receipt after recovery, and one committed patch for the staged effect. Keep the paced operation, replica and raw fault measurements in the same report.

Use the reference deployment and workload above for capacity sign-off. A smaller rehearsal and the local generator's reference profile can verify their workload and recovery evidence. Deployment limits, network behavior and the separately approved live BYOK run still need their own measurements.

### Target workload entry point

Use a sealed target manifest and an external secret file on the generator. The target CLI requires `STAGING_PROFILE=target`, `STAGING_TARGET_APPROVED=1`, `STAGING_TARGET_RUNTIME=1`, `STAGING_TARGET_MANIFEST`, and `STAGING_TARGET_SECRET_FILE`. Set `STAGING_REPORT` to a new output file. The CLI reserves the report before contacting any target. It exits 2 for an unapproved or invalid manifest and 3 when runtime configuration is missing or conflicts with the manifest. The generator takes the seed, replica counts, and 15-second lease from the manifest. Other workload settings default to the reference profile and use the existing `STAGING_*` overrides.

- The secret file is a restricted JSON object mapping the manifest's `secret://` references to strings. Use the staging JWT signing key as the value of `secrets.jwtSecretRef`, JSON strings containing `{"token":"?"}` for controller and telemetry tokens, and PEM for CA references. Provision PostgreSQL and S3 credentials using the dependency contract above. Use a run-specific signing key and keep the file outside the checkout.
- Set `secrets.faultRelaySecretRef` to the secret containing a JSON object with `host`, `port`, `cert`, `key`, and `credentials`. The host and port bind the generator's private relay listener. The certificate must cover the hostname the replicas use. Each credential contains `replicaId`, `instanceId`, and a unique `token` of 16?512 printable ASCII characters. Supply one credential for every initial replica and one distinct standby credential for the first gateway and each room worker. The controller must use those standby instance IDs on replacement.
- Launch each replica with the synthetic Keeper preload and `MOCK_AI=1`, `AIKP_SYNTHETIC_CHILD=1`, `AIKP_FAULT_TRANSPORT=relay`, `AIKP_TARGET_CAUSAL_ACK=1`, `AIKP_FAULT_RELAY_HOST`, `AIKP_FAULT_RELAY_PORT`, and `AIKP_FAULT_RELAY_CA_FILE`. Supply that replica's token via `AIKP_FAULT_RELAY_TOKEN` and identity via `AIKP_RUN_ID`, `AIKP_ROLE`, `AIKP_REPLICA_ID`, `AIKP_INSTANCE_ID`, and `AIKP_REVISION`. Use the manifest's seed for `AIKP_FIXTURE_SEED`. Start the replicas when the relay becomes reachable. Use the same authorized database, S3 bucket and key prefix across all three roles. The controller must retain one inventory entry per manifest replica through shutdown, including inactive entries. Disable automatic restarts during shutdown.

  Keep a private Node.js IPC channel connected between each replica and its trusted parent process. Use that channel for the causal challenge and acknowledgement exchange and to deliver `{ type: 'drain', notice }` to a gateway.
- The telemetry endpoint receives `runId`, `deploymentSha`, and the generator's exact UTC `phases` as query parameters. An empty phase array checks authorization and run binding before seeding. Return normalized samples for the requested windows. Gateway process samples can include integer `openSockets` and `roomSubscriptions` for the sustained occupancy scorecard. The runner uses controller results for replacement evidence and measures the generator locally.
- Uploads and traffic run only after fixture ownership, emptiness, controller inventory, Keeper relay identities, and telemetry authorization pass. Closing the relay signals the synthetic replicas to exit. Cleanup waits for the authenticated controller to report every replica inactive. This check also runs when the relay starts and setup fails or is cancelled before seeding. If quiescence cannot be verified, the report records incomplete cleanup and leaves the fixture data for the controller operator. Retain the report's fixture proof, timeline, and attribution with the deployment SHA. Complete the separately approved reference workload to measure target acceptance.

## Distributed runner placement and lifecycle contract

The target profile of `e2e/staging-load.mjs` requires explicit approval and runtime enablement. The default room-worker lease remains 15 seconds and the per-gateway room-subscription cap remains 1,024.

- `e2e/staging/placement.mjs` maps a connected gateway origin to the exact controller replica identity (`replicaId`, `instanceId`, `revision`) from an explicit gateway inventory. Origins must be canonical `http(s)://host[:port]` origins without credentials, paths, queries, or fragments. Duplicate replica or instance IDs fail inventory validation, duplicate origins fail closed at resolution (`ORIGIN_AMBIGUOUS`), and revision mismatches and inactive or not-ready replicas fail closed; array position is never replica identity.
- The placement planner keeps multiplayer peers on different gateways, avoids draining gateways, and enforces the 1,024 room-subscription cap per gateway. When no distinct surviving gateway is available during a drain, `allowSameGatewayPeer: true` records the explicit `SAME_GATEWAY_PEER_DURING_DRAIN` constraint exception with the peer and draining gateway sets instead of silently relaxing placement.
- `e2e/staging/target-lifecycle.mjs` adapts the lifecycle controller to an HTTPS deployment endpoint: `GET /control/v1/replicas` and `POST /control/v1/actions`. It verifies run ID, deployment SHA, exact replica role, replica ID and instance ID, UTC timestamps, response envelopes, CA trust, HTTP status, body-size bounds, and timeouts. Actions are `drainGateway`, `replaceGateway`, `replaceWorker`, and `stopWorker`; controller-side idempotency by `actionId` is required and conflicting replays fail closed.
- `gatewayOccupancyScorecard` in `e2e/staging/workload.mjs` checks sampled client-confirmed cross-gateway multiplayer rooms and peak room subscriptions against placement policy. Sustained occupancy is evaluated only from complete per-gateway telemetry covering every expected gateway and the warmup, paced, and recovery phases. Without that telemetry, sustained occupancy remains `unmeasured`; sampled checks alone cannot pass capacity acceptance.
- `e2e/staging/preflight-runner.mjs` runs the standalone two-gateway preflight in a child process, injects synthetic credentials only through child environment variables, preserves the raw JSON output, and validates exit codes 0, 1, and 2 plus room ID, revision, exact A/B gateway identity, and gateway/cross-gateway status consistency. It does not operate the controller; pair it with lifecycle records and explicit gateway instance identities.

### External target controller v2 causal-proof contract

External target controller support for v2 `causalProof` and structured direct-IPC drain notices remains unimplemented and unverified. Loopback mock runs verify only client, preload, capture, and attribution wiring. They do not verify an external staging controller.

- `TARGET_LIFECYCLE_VERSION` remains `1` for `GET /control/v1/replicas`, request envelopes, and `replaceGateway` or `replaceWorker` responses. Only `drainGateway` and `stopWorker` exit responses use `schemaVersion: 2`.
- Each v2 exit response includes `causalProof` with exact fields `schemaVersion` (`1`), `kind` (`'child-ipc-ack'`), `controllerEpoch`, `request`, `challengeId`, `acceptedSeq`, `acknowledgement`, `exitObservedSeq`, and `exitedAt`. The `acknowledgement` object has exact fields `seq`, `challengeId`, `controllerEpoch`, `runId`, `actionId`, `replicaId`, and `instanceId`.
- The proof echoes the complete action request, including its parameters. The acknowledgement binds the same run, action, replica, instance, controller epoch, and one-time challenge. The controller reserves the exact instance for this action before sending the challenge.
- `controllerEpoch` stays constant across actions for one controller process and rotates when that controller restarts.
- Sequence numbers must be positive safe integers in strict order `acceptedSeq < acknowledgement.seq < exitObservedSeq`.
- `exit.exitedAt`, `replica.exitedAt`, and `causalProof.exitedAt` must carry the exact same raw UTC ISO string. That timestamp must stay within `[-5000, +5000]` milliseconds of the request and response clock window (`TARGET_LIFECYCLE_WINDOW_SKEW_MS`).
- Replaying an identical `actionId` and request returns HTTP `200` with the original v2 exit receipt, including its replica, exit status, and `causalProof`. JSON object key order may change. Reusing an `actionId` with different parameters returns HTTP `409`. If the original receipt cannot be recovered after a restart, the controller must reject the replay.
- Requests targeting in-flight, stale, already-exited, or unacknowledged replicas return HTTP `409`.
- `stopWorker` requests accept only `'SIGTERM'` or `'SIGKILL'` for `killSignal`. Observed `exit.signal` on responses still allows `SIGNAL_PATTERN`.
- For non-mock processes, the controller must obtain live private challenge and acknowledgement evidence or runtime epoch evidence that a pre-action exit cannot satisfy.
- In `e2e/staging/diagnostics.mjs`, `worker_stop` with a validated v2 `causalProof` attributes from the generator-local causal sequence (`worker_stop_requested`, `worker_stop_completed`, `reconnect_started`, `client_closed`, and `reconnect_completed` or `reconnect_failed`, plus `worker_stop_completed.at <= observedCompletedAt` when present). It supports cross-gateway failover connections, preserves remote `exitedAt` verbatim, and never compares remote `exitedAt` against local timestamps.
- In `e2e/staging/diagnostics.mjs`, `gateway_drain` with a validated v2 `causalProof` attributes only when a matching `gateway_drain_notice` record from a `room:drain` frame precedes an observed `close(1001, 'gateway_drain')` on the same WebSocket after `gateway_drain_requested`, and `gateway_drain_completed.at <= observedCompletedAt` when `observedCompletedAt` is present. Missing, malformed, foreign-binding, duplicate, mismatched, out-of-order, or abnormal-close evidence stays fail-closed as `unclassified` (or `ambiguous` for competing closes). `e2e/staging-load.mjs` records `room:drain` frames via `recordGatewayDrainNotice` and observed WebSocket close code and reason via `normalizeObservedWsClose` only on real `close` events.
- `e2e/staging/keeper.mjs` accepts `{ type: 'drain', notice }` only over direct IPC for a gateway child process and passes the parsed notice to `requestGatewayDrain`. In relay mode, the handler requires `AIKP_TARGET_CAUSAL_ACK=1`, an active direct IPC channel, and exact equality against `relayTransport.identity` for `runId`, `deploymentSha` (`revision`), `replicaId`, and `instanceId`. Invalid notices, extra keys, and non-gateway children fail closed without emitting `SIGTERM` or sending `room:drain`. Callers must not pass `notice: undefined` over Node's default JSON IPC because JSON serialization strips keys with value `undefined`, turning the message into plain `{ type: 'drain' }`. The fault relay rejects `notice` on `drain` commands. Plain `'drain'` and `SIGTERM` still send only `close(1001, 'gateway_drain')` without a `room:drain` frame.

Use `e2e/staging/target-controller-conformance.mjs` to check the HTTPS controller contract. The probe verifies v1 replica inventory and v2 drain and stop receipts with `causalProof`. It checks that identical replays return the original receipt and that the controller rejects conflicting replays and requests for stale or already-exited instances.

The probe drains a gateway and stops a worker. Use a dedicated disposable fixture deployment. In `probe.json`, set `endpoint` to the controller base URL (for example, `https://controller.staging.example.test/control`), `runId` and `deploymentSha` to the exact fixture deployment, and `replicaId` and `instanceId` for each of the following three distinct replicas.

| Config entry | Fixture instance |
|---|---|
| `drainTarget` | A running gateway. Optional `reason` overrides the fixture drain reason. |
| `stopTarget` | A running room or preparation worker. Optional `killSignal` defaults to `SIGTERM`. |
| `staleStopTarget` | A separate room or preparation worker that has been replaced. Set `instanceId` to the previous instance, which must be absent from inventory while the replacement is active under the same `replicaId`. |

The probe generates action IDs unless the config supplies them. It checks that the previous instance in `staleStopTarget` and a new action for the just-stopped `stopTarget` each get HTTP `409`. The operator provisions and cleans up the fixtures. Use `--require-all` for a full report and provide the token through a file or the environment.

```powershell
node e2e/staging/target-controller-conformance.mjs --config probe.json --ca-file ca.pem --token-file controller.token --output conformance.json --require-all
```

If you omit `--token-file`, the probe reads `AIKP_CONTROLLER_TOKEN`. Omit `--ca-file` to use `config.caFile` or the system trust store. `timeoutMs` bounds each HTTPS request, including reception of its response. The report's `observedSkewMs` is the raw difference between remote `exitedAt` and the local request time. It includes transport and action time.

Exit `0` means `summary.overall` is `'passed'`. With `--require-all`, every check must pass. Without it, the report can include skipped checks and still pass if a live v2 exit passes and no check fails. Exit `1` means the checks did not meet those conditions. Exit `2` means setup or report output failed.

Run `e2e/staging-load.mjs` from a separate client host to verify the deployed gateway's WebSocket drain. For a drain with validated v2 `causalProof`, confirm that `gateway_drain_requested` precedes one `gateway_drain_notice` from a real `room:drain` frame. Match the frame's `runId`, `deploymentSha`, `actionId`, `replicaId`, `instanceId`, and `controllerEpoch` to the proof. Require a subsequent observed close with code `1001` and reason `gateway_drain` on the same WebSocket. Archive the timeline and the report showing `gateway_drain` attribution.

### Local HTTPS/WSS placement fixture

Run the single-machine placement rehearsal with a local Docker context, OpenSSL (or the default Git for Windows path; set `AIKP_OPENSSL` to override), Node 24, and installed dependencies:

```powershell
$output = Join-Path $env:TEMP ('aikp-target-placement-' + [guid]::NewGuid().ToString('N').Substring(0, 8))
node e2e/staging/target-placement-local.mjs --output $output
$LASTEXITCODE
```

The fixture creates a disposable loopback PostgreSQL 16 container, a temporary CA, two gateway processes, one room worker, two rooms with four WebSocket clients, and a mock Keeper preload. It exercises real HTTPS and WSS through loopback TLS edges and a loopback HTTPS controller implementing the replica and action endpoints. It places peers on opposite gateways, runs preflight with both up (exit `0`), drains `gateway-1`, verifies its two sockets close while the two on `gateway-0` remain open, runs preflight while B is down (exit `1`, B `http_readiness`), reconnects the affected clients to surviving `gateway-0` with the explicit same-gateway peer exception, replaces `gateway-1` with a new instance on the same public origin, reconnects those clients back to the new `gateway-1`, verifies final occupancy, reruns preflight (exit `0`), samples RSS, event-loop p99, and Keeper pressure, and verifies cleanup.

The output directory contains `verification.json`, `telemetry.json`, and the three raw `preflight-*.json` files. The fixture scans artifacts for secret leakage, removes its own PostgreSQL container and temporary scratch directory, and exits nonzero if any assertion, cleanup proof, or secret scan fails. This is a placement and service-discovery rehearsal, not a capacity test: sustained gateway occupancy remains `unmeasured`, and no target or live provider is contacted.
