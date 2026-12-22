# COC AI Keeper verification map

This directory is the maintained source for verifying user-facing behavior in COC AI Keeper. Read this index first, then follow the matching feature file.

## Baseline preconditions

- Launch an isolated local backend with `control-aikp.mjs launch --run-dir "$runDir" --evidence-dir "$evidenceDir" --port 0` (`MOCK_AI=1`, `DEPLOYMENT_MODE=local`, `ROOM_RUNTIME=direct`, disposable SQLite and artifact directories under `$runDir/scratch`).
- Run `control-aikp.mjs doctor --run-dir "$runDir"` and require `status: "ok"` before driving HTTP or WebSocket features.
- For browser journeys, confirm Microsoft Edge or Google Chrome is installed (`playwright-core` does not download browsers) and confirm `127.0.0.1:5175` is free.
- Keep `ROOM_WORKER_LEASE_MS` at its default `15_000`.
- Never drive an instance that was not started by the current verification run.

## Driving conventions

- Start each recipe from a fresh disposable backend or clean synthetic user accounts.
- Prefer route hashes (`/#/pages/home/index`, `/#/pages/settings/index`, `/#/pages/scripts/index`), `.msg-wrap`, `.provider-card`, `.picker-value`, and `uni-button` text filters from `e2e/lib/harness.mjs` over coordinates or tab order.
- Use the `ws` package from `server` when opening WebSockets from Node 24 on Windows (explicitly target `127.0.0.1`, not `localhost`).
- Keep proof artifacts in `--evidence-dir` outside `$runDir/scratch` so `stop` never removes them.
- Treat every command as literal. Run `control-aikp.mjs stop --run-dir "$runDir"` even after failures.

## Proof and skip reporting

- Capture both the user action and the resulting state, not only the final screen.
- HTTP/WS proof records method, path, status, response body (redact bearer tokens if persisting), ordered WS `seq`/`eventType` frames, and exit code.
- Mutation proof includes a second read-only view of persisted state (for example `GET /api/rooms/:id`, `GET /api/auth/me`, `GET /api/settings`, or `room:sync` with `lastSeq: 0`).
- Browser proof includes step timings and screenshots from `e2e/screenshots/`.
- Report any unreachable path with the attempted command and unmet precondition. Do not mark Docker, Codespaces, target controller, live dual-gateway `e2e/staging-preflight.mjs`, or live BYOK journeys as verified through local `MOCK_AI=1` runs.

## Feature entry contract

Each feature file starts with an H1 title and one paragraph describing the user-visible behavior, followed by exactly four H2 sections in order:

1. `Sub-features` lists short IDs with one line per behavior.
2. `How to get to it (user POV)` lists every user entry point.
3. `Driving it with <harness>` starts with `Preconditions:` and pairs each action with a literal command and observable result.
4. `Gotchas` lists real traps that can waste or invalidate a run.

## Features

- [Auth and settings](./auth-and-settings.md) covers registration, login, session checks, negative auth errors, `GET`/`PUT /api/settings`, local mock AI endpoints, and H5 settings UI.
- [Solo investigation](./solo-investigation.md) covers H5 browser solo play from story import, indexing, and dossier generation through randomized HP turns, reload resume, and hub revisit.
- [Multiplayer rooms](./multiplayer-rooms.md) covers invite join, dual-WS and dual-browser collaboration, lobby phase gate, start gates, D4 turn batching, KP turns, `routeWebSocket` retries, and `room:sync` replay.
- [Dossier and spoiler gate](./dossier-and-spoiler-gate.md) covers dossier generation, `gaps`/anchor start gates, REST-only `workflow: 'dossier'` rooms, and deterministic `MOCK_AI=1` lookup replies.
- [Staging harness offline contracts](./staging-harness-offline.md) covers offline verification of placement, `preflight-runner.mjs`, telemetry `sampleSeq`, diagnostics attribution, and v2 child-IPC causal exit proofs.

Unmapped optional or approval-gated surfaces: H5-only `/#/pages/rag-inspector/index` (`client/src/pages/rag-inspector/index.vue`), live dual-gateway `e2e/staging-preflight.mjs`, Docker rehearsals, Codespaces, distributed target runs, and live BYOK.
