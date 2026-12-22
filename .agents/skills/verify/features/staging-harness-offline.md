# Staging harness offline contracts

Operators and agents verify the distributed staging runner modules offline without Docker, Codespaces, target credentials, or live BYOK requests.

## Sub-features

- `staging.placement` binds canonical gateway origins to exact controller replica/instance identities, enforces the 1,024 room-subscription cap and cross-gateway peer policy, and tests `preflight-runner.mjs` (`e2e/staging/placement.test.mjs`).
- `staging.telemetry` validates run/SHA/phase scoping, rejects post-exit samples (`SAMPLE_AFTER_INSTANCE_EXIT`), and orders same-ms process samples via `sampleSeq`.
- `staging.diagnostics` validates append-only timelines, attributes `client_closed` events under local and positive-skew target failover, and leaves cross-clock `evidence.causalProof` closes `unclassified` (`causal_time_order_mismatch`).
- `staging.target-v2` keeps `TARGET_LIFECYCLE_VERSION = 1` and accepts `schemaVersion: 2` only on `drainGateway`/`stopWorker` exit responses (not `GET /v1/replicas` or `replaceGateway`/`replaceWorker`), exercising `requestChildCausalAck`, opt-in `keeper.mjs` (`AIKP_TARGET_CAUSAL_ACK === '1'` over direct IPC), `validTargetExitProof`, and a loopback HTTPS v2 mock controller under `-25 ms` skew and `20 ms` op delay (replay, `409` conflicts, stale-child rejection).

## How to get to it (user POV)

- CLI from repository root (matches `.github/workflows/ci.yml` step `Staging harness tests`, `timeout-minutes: 5`): `node --test "e2e/staging/*.test.mjs"`. Optionally add `--test-timeout=30000` locally when debugging hangs.
- Offline manifest validator CLI: `node e2e/staging-target-manifest.mjs <manifest.json>` (also accepts `-m`/`--manifest` or `STAGING_TARGET_MANIFEST`).

## Driving it with node --test

Preconditions: Node 24+, installed workspace dependencies (`npm ci`), OpenSSL available (`AIKP_OPENSSL`, `C:/Program Files/Git/usr/bin/openssl.exe` on `win32`, or `openssl` on `PATH`), and ambient `KEEPER_ENV` variables cleared (`AIKP_FAULT_TRANSPORT`, `AIKP_FAULT_RELAY_HOST`, `AIKP_FAULT_RELAY_PORT`, `AIKP_FAULT_RELAY_TOKEN`, `AIKP_FAULT_RELAY_CA_FILE`, `AIKP_RUN_ID`, `AIKP_ROLE`, `AIKP_REPLICA_ID`, `AIKP_INSTANCE_ID`, `AIKP_REVISION`, plus `AIKP_TARGET_CAUSAL_ACK` and `ROOM_RUNTIME`). No Docker, PostgreSQL, S3, or network access required.

- **Run full offline staging suite:** run `node --test "e2e/staging/*.test.mjs"` from the repo root. Observe exit `0`, `0` failed, and `0` skipped tests (baseline at `06d0c50` is `234` passed on Windows and Linux CI), confirming `v2 mock controller` and `a physically exited child cannot confirm` executed.
- **Check lease default:** confirm `server/src/config.ts` keeps `ROOM_WORKER_LEASE_MS` default at `15_000`.
- **Archive proof:** save stdout summary and exit code into `--evidence-dir`.

## Gotchas

- Without OpenSSL, 14 TLS/controller/v2 tests in `e2e/staging/target-lifecycle.test.mjs` skip instead of failing; outside `win32`/`linux`, the physical-exit probe in `e2e/staging/target-causal-ack.test.mjs` skips.
- Passing offline tests proves only in-repo contracts and loopback mocks; it never proves external target controller v2 support, cross-host `client_closed` ordering, Codespaces/target capacity, or live BYOK behavior.
- On Windows Node v24.14.1, waiting for child `'close'` after `child.disconnect()` hangs when `stdio` includes `'ipc'`; IPC test helpers wait for `'exit'`/`'error'`.
- `startMockCausalChild` (`e2e/staging/target-lifecycle.test.mjs`) deletes only five `AIKP_FAULT_*` keys; any ambient non-transport `KEEPER_ENV` key (`AIKP_RUN_ID`, `AIKP_ROLE`, `AIKP_REPLICA_ID`, `AIKP_INSTANCE_ID`, `AIKP_REVISION`) triggers `RELAY_CONFIG_INVALID` at `AIKP_FAULT_TRANSPORT`.
- Run Docker/Codespaces/target/BYOK entry points (`staging:docker`, `staging:docker:worker-takeover`, `staging:target-fixture:local`, `e2e/staging/target-placement-local.mjs`, `staging:byok --live`) only with explicit approval for that run.
