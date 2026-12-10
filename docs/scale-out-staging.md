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

Run the mock rehearsal from a clean checkout with Node 24 and the workspace dependencies installed. The runner starts an isolated application with disposable SQLite data, one synthetic player account, and a local simulated provider. It opens two solo rooms through the regular WebSocket and Keeper paths, reconnects, and alternates actions until a limit stops the run. A full rehearsal requires a Keeper reply to a new action in each room after reconnecting.

```powershell
npm run --silent staging:byok -- --report mock-byok.json
$LASTEXITCODE
```

To isolate each stopping rule, run the shortened mock scenarios with a fresh report path. The short scenarios can stop before the two-room and reconnect checkpoints.

```powershell
foreach ($scenario in 'guard-deadline', 'guard-turns', 'guard-requests', 'guard-spend') {
  npm run --silent staging:byok -- --scenario $scenario --report "$scenario.json"
  "$scenario exit code: $LASTEXITCODE"
}
```

Run `node --test e2e/lib/byok-guard.test.mjs` to check the limit arithmetic and Keeper message deduplication. To check rate-limit reporting, set `STAGING_BYOK_MOCK_429_ONCE=1` and repeat the default mock rehearsal with a fresh report path. Inspect `metrics.rateLimits` and `metrics.httpStatuses` in the JSON.

Complete these checks before the live rehearsal.

- Agree on the staging provider account, HTTPS endpoint, Chat Completions model, credential, permitted time window, and total spending cap. Choose a model that accepts streaming and tool calls with the Chat Completions `max_tokens` field. Use a restricted test key and synthetic fixtures. Verify the approved account's quotas and billing limits in its provider console.
- Have the provider account owner confirm a conservative cost bound per request for the model and the runner's request limits, including input, generated and billable reasoning tokens, and any fees. Approve a budget that can cover the intended two-room and reconnect checkpoints within the runner's limits.
- Inject `STAGING_BYOK_API_KEY` into the runner process from the staging secret store or a masked local environment prompt. Keep it out of the command line, source files, chat, and the saved report. Release or revoke the staging test key after the small run according to the account owner's policy.
- Save the aggregate JSON and exit code. Check both rooms, the reconnect, the stop reason, and any rate limits or failures before recording the result. Attach only aggregate metrics to staging sign-off.

This small rehearsal measures the approved provider and account at the sampled rate. Capacity sign-off still uses the target staging deployment and reference workload.

| Live input | What to supply |
| --- | --- |
| `STAGING_BYOK_APPROVED` | Set to `1` once the staging account owner approves the run |
| `STAGING_BYOK_PROVIDER_URL` | Approved HTTPS base URL for OpenAI-compatible Chat Completions |
| `STAGING_BYOK_MODEL` | Exact approved model ID |
| `STAGING_BYOK_API_KEY` | Restricted provider test key, injected only into the runner |
| `STAGING_BYOK_SPEND_CAP_MICROS` | Approved total cap as integer millionths of the billing currency |
| `STAGING_BYOK_REQUEST_COST_MICROS` | Approved conservative cost upper bound for one request, in the same units |
| `STAGING_BYOK_WINDOW_MS` | Optional shorter runtime ceiling in milliseconds, up to `300000` and within the approved window |

The runner limits request bodies to 256 KiB and requests up to 128 output tokens. Confirm the cost bound for the approved model under those limits. Every dispatched attempt reserves its full cost bound, including failures and retries. The relay blocks further requests once a limit is reached and aborts any in-flight request when the time window ends. Use the provider's billing console to confirm the actual charge.

During the approved window, inject the key without echoing it. This example assumes the other live inputs are already set for the runner process. The `--live` command starts provider traffic. Use a fresh report path.

```powershell
$env:STAGING_BYOK_API_KEY = Read-Host 'Staging test key' -MaskInput
try {
  npm run --silent staging:byok -- --live --report live-byok.json
  $LASTEXITCODE
} finally {
  Remove-Item Env:STAGING_BYOK_API_KEY -ErrorAction SilentlyContinue
}
```

## Sign-off

Record each budget as passed, missed, or unmeasured. Attach the migration and rollback rehearsal evidence and the deterministic and live BYOK results. A reference run is pending until staging is provisioned. See the [local measurements and raw report identifiers](scale-out-staging-results.md).

Retain the underlying counts and planned disruption gaps with the scorecard. See [#134](https://github.com/sunnyday9/COC-AI-KP-uni/issues/134) for the follow-up on shared reference targets.

## Running the synthetic load generator

This entry point runs a one-host workload with loopback PostgreSQL and object storage fixtures. Start with the local profile to confirm fixture setup, report generation and fault behavior.

Use Node 24 or later and install the workspace dependencies with `npm ci`. Provision an empty PostgreSQL database and a same-named role matching stage126_<10 lower-case hexadecimal digits>. Provision an empty private S3-compatible bucket named fixture-stage126-<10 lower-case hexadecimal digits>. Supply the PostgreSQL connection URI in `STAGING_DATABASE_URL` and the S3 fixture JSON in STAGING_S3_FIXTURE. The object contains endpoint, region, bucket, forcePathStyle and credentials as used by the shared-story integration test. Supply secrets through the environment without echoing either variable. Both endpoints must use explicit IPv4 loopback addresses and ports. Dispose of the dedicated database, role and bucket after each run.

Run `node e2e/staging-load.mjs`. Set `STAGING_REPORT` to a new file path for the JSON report. The default local profile starts two gateways, two room workers and one preparation worker. `STAGING_PROFILE`=reference selects the workload counts from this plan while keeping the generator and child processes on one host. It exercises the reference workload shape and does not qualify as the reference deployment. Collect the distributed topology and resource-limit evidence separately. With the application's default PostgreSQL pool maximum of 10, provision at least 160 connections for the reference placement or size the pools explicitly, leaving headroom for maintenance.

Set `STAGING_PACED_CHAT_RETRY=client` to compare the client's same-socket `storage_unavailable` retry policy under paced traffic. The default `single` sends each paced action once. The client mode shares the confirmation timeout and bounded backoff with the room store. It keeps the original action ID and content and stops when a receipt or player echo arrives, the original socket closes, or the retry budget is exhausted. The report records each mode and `summary.paced.clientDelivery` separately tracks first sends without a receipt, completions after retries, and durable completions without a live reply. Its latency percentiles start at the first WebSocket send. Retries never count as new paced offers or first dispatches. Both modes stop sending paced actions and scoring wire replies at the same cutoff, ten seconds after the scheduled paced window ends. The client retry confirmation window starts at each actual send and also stops at the common cutoff. Durable terminal observations can include later reconciliation. Incremental reconnect replay counts as client-observed completion for backlog age and is recorded separately from live delivery.

Individual overrides use the STAGING_ prefix. Useful controls include GATEWAYS, ROOM_WORKERS, PREP_WORKERS, ROOMS, MULTI_ROOMS, IDLE, OWNERS, METADATA, LARGE_LIBRARY, ARTIFACTS_PER_FORMAT, WARMUP_SEC, PACED_SEC, ACTIONS_PER_SEC, CATALOG_PER_SEC, IMPORTS_PER_MINUTE, IMPORT_BURST, BURST, RECONNECT, LEASE_MS, JOIN_CONCURRENCY, PG_POOL_MAX and SEED. The reference profile seeds the first 250,000 metadata records into one account and spreads remaining records across the other accounts. Metadata distinguishes equal timestamps and a mix of owner sizes. Actual prepared fixtures are spread across accounts and assigned to rooms in both workflows. Metadata-only placeholders have no source bytes.

Model responses for gameplay and dossier generation are deterministic fixtures. Gameplay exercises the application's admission queue, retry policy and persisted turn pipeline. Preparation still performs a real upload, parse or OCR, indexing, coverage calculation, artifact publication and shared storage read. DOCX fixtures contain a raster illustration. PDF fixtures have raster pages without a selectable text layer. Recorded import status identifies the preparation stage when a fixture fails. Source and artifact sizes in the reports describe these generated fixtures. They do not model a real-corpus size distribution.

The report retains action responses and codes as observed on the socket, including replies received after the generator's 2.4-second admission wait. This captures gateway retry responses that can arrive after its 2.5-second relay deadline. The report keeps sent actions with no observed response separate from received retry responses and durable receipts. It also retains observed terminal receipt timings, event comparisons, client reconnect latency, replica memory and queue sampling. HTTP catalog samples label the first observation per owner separately from repeat reads. Those labels do not establish a physically cold database cache. The database latency probe includes queue queries and network round-trip. The load report samples total client backend occupancy and groups fixture wait events by replica, wait kind and event. PostgreSQL host CPU, physical storage latency and enforced process ceilings require deployment telemetry. Provider service timings exclude internal retries' waits and worker admission queue waits. The worker metrics carry admission-wait counters separately.

Read `workload.referenceWorkload` before interpreting the diagnostic `budgets`. The scorecard compares actual catalog rows, owners and largest library, complete active prepared revisions with a nonempty source in each of TXT, DOCX and PDF, initial and paced-start occupancy, ready replica counts at paced start, measured warmup and paced window lengths, observed action and import offers, and verified client resumes to the reference targets. Gateway readiness comes from the readiness endpoint and room worker readiness comes from the worker startup signal. Each preparation worker must complete the database claim call after initialization. These startup checks count only replicas still active at paced start. A smaller run can finish successfully and pass individual diagnostic budgets while missing the reference workload. `workload.referenceAcceptance` remains unmeasured with the generator and child processes on one host and dependencies reached over loopback.

`workload.offers` reports generator intents and `workload.submissions` reports when each action reached its first WebSocket send and each import reached its first upload request. Both record totals, time between the first and last entries, and counts within each declared window on the generator's monotonic clock. The scorecard requires both offers and first dispatches at 100 actions per second and two imports per minute over the paced window, 500 actions within the declared one-second burst, and 20 imports within the extra one-minute burst. Closed sockets and imports that fail during source generation can leave an offer without a dispatch. Retries do not add to the first-dispatch count. Late attempts remain visible in the totals and their span. The diagnostic budgets separately measure admission and successful completion.

The paced action schedule counts the planned slots in `workload.offers.pacedActions.scheduled`. A known client reconnect or gateway drain can reassign an unissued action to an unaffected, verified playing room. Reassignment continues after a failed resume until the original client verifies its room subscription. Replacement rooms rotate across eligible owners. An unexpected disconnect stays with its original slot so a missing send still counts against attainment. `workload.plannedDisruptions` records affected offers, replacements sent within the window, and remaining gaps. The reference requires the full count and an average of at least 100 first sends per second. Each second of the paced window also requires at least 90 first sends, counted by actual send time, with no gap longer than one second between sends or at the window boundaries. These checks allow some timer jitter while catching gaps that later traffic could conceal. `summary.paced.allResponseCodes` and `sentWithoutResponse` describe service replies and unanswered sends separately from these gaps. The application-failure budget includes sent actions and unexpected gaps. A planned slot that never sends is covered by the workload check and the recovery budgets. If a run stops after paced traffic starts, the report retains the available window evidence and records the setup failure.

`reconnect.client_wave` reports distinct clients selected (`targeted`), clients with a recorded attempt (`attempted`), and clients that received a verified playing-room snapshot or completed room replay (`verifiedResumed`). The reference workload requires 1,000 verified resumes. Each client contributes once across retries. The separate `budgets.clientWaveRecovery` check uses distinct verified resumes within 30 seconds from the start of the wave (`verifiedResumedWithin30s`) and requires at least 99% of the configured reconnect count. The `offered`, `failed` and `within30s` fields retain attempt totals.

The occupancy evidence counts sockets open simultaneously. A room appears as playing only when at least one connected client has a verified subscription and a playing snapshot or phase event. A successful initial join requires a playing snapshot for the requested room. Reconnect replay can use the last known room phase if it carries no new phase event. The initial sample records actual and planned socket and room subscription counts per gateway and checks that both players in each multiplayer room are placed on separate gateways. Samples at phase boundaries and roughly once a second record occupancy and placement during warmup, paced traffic and any recovery extending past the paced window. The report includes ranges, the longest gap between samples, and the number of samples that observed 5,000 sockets and 2,500 playing rooms together. The scorecard verifies initial and paced-start coverage and compares the sampled peak of client-confirmed room subscriptions against the room cap. Pending subscriptions and peaks between samples require gateway telemetry. Sustained occupancy remains unmeasured through deliberate reconnects and restarts.

Run `node --test e2e/staging/*.test.mjs` to check late action replies, synthetic Keeper faults in mixed turns, and scorecard behavior for nominal, underfilled and aborted runs, late offers or submissions, missing submissions, planned disconnects, uneven paced sends, missing replica readiness, and failed, duplicate and successful reconnect attempts without provisioning services.

A worker fault is armed at an acknowledged action or after an HP change has been staged. The synthetic Keeper matches the fault action anywhere in the current turn batch, including when a paced action follows it. A replacement worker replays the staged effect after lease takeover. Interruptions use the same action ID and the harness compares the observed terminal status and supplied message IDs with the durable receipt. The generator schedules the client disconnect wave, gateway drain and first worker fault independently at 25%, 40% and 55% of the paced window. The paced overlap check requires the gateway replacement and each interrupted worker action to recover before the window ends, with an unaffected gateway or a separate room dispatching at least one paced action during each respective disruption. The gateway uses the runtime's signal handler, moves affected sockets to surviving gateways and records the room subscription peak. Its recovery check includes the replacement readiness probe and compares room, user and role before the drain and after replacement. The client wave exercises both the recent replay cursor and the bounded snapshot path. Timing and recovery samples, along with any missed fault barrier, are visible in the report.

## Preparing the distributed runner

This repository's current generator owns local child processes and communicates with the synthetic Keeper over child-process IPC. Its database and object store contacts are IPv4 loopback fixtures. A run on the target network needs an adapter for the deployment's lifecycle controls as well as the gateway addresses.

| Input | What to provide for a run |
| --- | --- |
| Placement and revision | Deployment identity, exact commit, generator placement, and the node, process or container identity and enforced resource limits of every gateway, room worker and preparation worker |
| Traffic and storage | Gateway HTTP and WebSocket addresses reachable from the generator, a dedicated empty PostgreSQL database and role, and a dedicated private S3-compatible bucket. Supply credentials through the staging secret store. |
| Lifecycle and fault control | Use the deployment controller to start a replacement, drain a named gateway and kill the exact room worker that reports the expected fault stage. Associate each signal with the run, replica instance and action ID. The synthetic preload needs a local launcher that can relay its IPC signals. Keep fault controls on the staging control path. |
| Readiness and telemetry | Gateway readiness responses, room-worker startup and preparation claim signals, per-replica memory and event-loop measurements, database pool and host pressure, object-store latency, and generator timing. Keep the data collected before and after each replacement. |

Rehearse with distinct gateway and worker replicas on the staging network before seeding the reference workload. Verify access to the intended database and bucket, confirm the planned placements, then run a small deterministic workload with a gateway drain and both worker fault stages. Capture the pending receipt before each worker kill, the higher ownership epoch and completed receipt after recovery, and one committed patch for the staged effect. Keep the paced operation, replica and raw fault measurements in the same report.

Use the reference deployment and workload above for capacity sign-off. A smaller rehearsal and the local generator's reference profile can verify their workload and recovery evidence. Deployment limits, network behavior and the separately approved live BYOK run still need their own measurements.
