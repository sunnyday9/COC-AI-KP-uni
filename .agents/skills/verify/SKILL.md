---
name: verify
description: Verify COC AI Keeper (uni-app H5 web UI and Express/WebSocket Node.js backend) by launching an isolated MOCK_AI=1 local instance, running doctor checks, driving real user journeys (HTTP, WebSocket, browser), capturing durable evidence, and cleaning up without touching existing instances.
---

# Verify COC AI Keeper

Primary surface is the local full-stack app: Express/WebSocket backend (`server/src/app.ts`) with SQLite and `MOCK_AI=1`, paired with the uni-app H5 client (`client/` on `127.0.0.1:5175`). Offline staging harness tests (`e2e/staging/*.test.mjs`) cover shared-deployment contracts without Docker or cloud access.

Read [features/README.md](./features/README.md) before driving a feature.

## Helpers

Invoke [scripts/control-aikp.mjs](./scripts/control-aikp.mjs) with Node 24 from the repository root. Every run uses its own `--run-dir` and `--evidence-dir`.

```powershell
# Launch an isolated backend on a free ephemeral loopback port
node .agents/skills/verify/scripts/control-aikp.mjs launch --run-dir "$runDir" --evidence-dir "$evidenceDir" --port 0

# Read-only health, identity, auth-guard, and SQLite DB check
node .agents/skills/verify/scripts/control-aikp.mjs doctor --run-dir "$runDir"

# Kill only the recorded PID tree and remove scratch data while preserving evidenceDir
node .agents/skills/verify/scripts/control-aikp.mjs stop --run-dir "$runDir"
```

Pass `--repo <path>` when driving another checkout that shares the same lockfile and pre-installed `node_modules`. Pass `--port <1-65535>` to bind a fixed loopback port instead of `0`.

## Launch

1. Choose fresh `--run-dir` and `--evidence-dir` paths outside the checkout (for example under `%TEMP%\aikp-verify-<runId>\`).
2. Run `control-aikp.mjs launch`. It spawns `node --import tsx src/app.ts` from `<repo>/server` with `MOCK_AI=1`, an explicit per-run `JWT_SECRET`, and isolated `DATA_DIR`, `RAG_DATA_DIR`, `DOSSIER_DATA_DIR`, `UPLOADS_DIR`, and `MODELS_DIR` inside `<runDir>/scratch/`.
3. Ready means `GET /health/ready` returns HTTP `200` with `{"status":"ready"}` (which executes SQLite `SELECT 1`), not merely that the port accepts TCP connections. Launch writes `<runDir>/state.json` and `<evidenceDir>/launch.json`, and prints the JSON state including `baseUrl`, `wsUrl`, `pid`, `gitSha`, and `logPath`.
4. To verify browser journeys, let `npm run test:e2e:h5` or `node e2e/rooms.journey.mjs` start their own Vite H5 dev server on `127.0.0.1:5175`, or point `E2E_API_BASE` at the `baseUrl` from `launch` when running against an already launched backend.

Two isolated backend instances can run side by side when each has its own `--run-dir`, `--evidence-dir`, and `--port` (use `--port 0`). Do not run two default `h5.journey.mjs` or `rooms.journey.mjs` browser journeys simultaneously because both bind `127.0.0.1:5175` unless `E2E_WEB_BASE` points to separate Vite servers.

## Doctor

Run `control-aikp.mjs doctor --run-dir "$runDir"` before driving any feature and whenever a step looks off. It performs read-only checks and exits `0` only when all checks pass:

- Recorded PID in `<runDir>/state.json` is alive.
- `GET /health/live` returns HTTP `200` with `status === "ok"`.
- `GET /health/ready` returns HTTP `200` with `status === "ready"`.
- `GET /api/auth/me` returns HTTP `401` (auth guard active, no 5xx).
- `<runDir>/scratch/data` exists and contains the SQLite database file.
- Printed JSON matches the expected `gitSha`, `port`, `pid`, `runDir`, and `evidenceDir`.

## Drive

Match the feature to [features/README.md](./features/README.md) and follow its literal commands:

- HTTP and WebSocket journeys (no browser needed): drive the launched `baseUrl` / `wsUrl` directly (using `server`'s `ws` package on Windows because native Node 24 `WebSocket` has reported `1006` issues against `ws://`), or run `node e2e/multiroom.journey.mjs` / `node e2e/dossier.journey.mjs`.
- Browser H5 journeys (requires system Edge or Chrome; `playwright-core` does not download browsers): run `npm run test:e2e:h5` (solo) or `node e2e/rooms.journey.mjs` (dual browser context multiplayer). Prefer `.msg-wrap`, `.provider-card`, `.picker-value`, `uni-button` text filters, and route hashes (`/#/pages/home/index`, `/#/pages/settings/index`, `/#/pages/scripts/index`) from `e2e/lib/harness.mjs` over coordinates or tab order.
- Offline staging contracts (no Docker, cloud, or credentials): run `node --test --test-timeout=30000 "e2e/staging/*.test.mjs"`.

Never invoke `npm run staging:docker`, `npm run staging:docker:worker-takeover`, `npm run staging:target-fixture:local`, `node e2e/staging/target-placement-local.mjs`, Codespaces, or `--live` BYOK without explicit operator approval for that run.

## Evidence

Save every proof artifact inside `--evidence-dir` (outside the scratch data dir so teardown never deletes it):

- `launch.json`, `doctor.json`, `server.log`, and `teardown.json` for backend lifecycle proof.
- Action and resulting state: full HTTP status and JSON bodies (with bearer tokens redacted if persisted), WebSocket frame sequences (`seq`, `eventType`, `payload`), stdout/stderr, and exact exit codes.
- Side-effect verification: read back persisted state through a second read-only request (for example `GET /api/rooms/:roomId`, `GET /api/auth/me`, or `room:sync` with `lastSeq: 0`) rather than trusting only the mutating response.
- Browser journeys: screenshots written to `e2e/screenshots/` (copy into `--evidence-dir` when retaining) and per-step `[PASS]`/`[FAIL]` timings.
- Verify `MOCK_AI=1` skips external LLM calls by confirming deterministic mock outputs and zero external API keys in env.

## Cleanup

Run `control-aikp.mjs stop --run-dir "$runDir"` after every pass and every failed attempt. It:

- Kills only the PID tree recorded in `<runDir>/state.json` (`taskkill /PID <pid> /T /F` on Windows; process-group `SIGTERM` then `SIGKILL` fallback on POSIX). Never kill by process name.
- Waits until the PID exits and confirms `baseUrl/health/live` refuses connections.
- Deletes `<runDir>/scratch/` (temp SQLite, RAG, dossiers, uploads, models).
- Writes `<evidenceDir>/teardown.json` and leaves `<evidenceDir>` intact.

Verify after cleanup that `<evidenceDir>/launch.json`, `<evidenceDir>/doctor.json`, `<evidenceDir>/teardown.json`, and your feature proof files still exist.
