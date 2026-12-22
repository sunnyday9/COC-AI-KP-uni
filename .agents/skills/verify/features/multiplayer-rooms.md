# Multiplayer rooms

Two players create and join a room by 6-character invite code, connect over WebSocket (including two devices on one account), isolate lobby chat from Keeper turns, enforce start gates, batch concurrent messages inside `turnWindowMs` (D4), synchronize Keeper turns and retries, and catch up via `room:sync`.

## Sub-features

- `rooms.invite` creates a room via `POST /api/rooms` returning `[A-Z0-9]{6}` `inviteCode` (ambiguity-free alphabet), and joins via `POST /api/rooms/join`.
- `rooms.fanout` broadcasts `message_appended` with identical `seq` across users A, B, and a second socket for user A.
- `rooms.lobby-gate` broadcasts lobby chat without starting a Keeper turn (ADR-0005 decision 2).
- `rooms.start-gate` returns HTTP `409` for `ended` rooms, missing `storyId`, unindexed `rag` stories, missing/degraded dossiers or invalid `gaps` spoiler anchors, unbound members (`未绑定角色卡`), and non-owner starts (`only the owner`). `ready` is a soft signal. Once all checks pass, it broadcasts `room_meta` (`phase: "playing"`).
- `rooms.turn-and-sync` broadcasts the playing Keeper turn and `侦查检定` dice message with identical `seq`, merges messages sent inside `DEFAULT_TURN_WINDOW_MS` (`5000 ms`) into one Keeper turn (D4), serves full snapshot fallback (`room:sync` `lastSeq: 0`), and serves incremental replay ending in `room:sync:done`.
- `rooms.ui-and-governance` covers `/#/pages/game/rooms/room?roomId=...`, story picker, `去建卡` (`?mode=multi&roomId=...`), `就绪`, owner governance (kick, transfer, dissolve, owner-leave confirmation), `routeWebSocket` fault-injection retry/reconnect reusing `actionId`, reload, and `MemberSwitcher` dossier switching.

## How to get to it (user POV)

- H5 routes: `/#/pages/game/rooms/index` -> `/#/pages/game/rooms/room?roomId=<id>` -> `/#/pages/character/occupation/index?mode=multi&roomId=<id>` -> `/#/pages/game/index?roomId=<id>&storyName=<encoded>` -> `/#/pages/game/game-end/index`.
- REST APIs (`server/src/routes/rooms.routes.ts`): `POST/GET /api/rooms`, `POST/GET /api/rooms/solo`, `POST /api/rooms/join`, `GET /api/rooms/:id`, `GET /api/rooms/:id/history`, `POST /api/rooms/:id/start`, `POST /api/rooms/:id/end`, `POST /api/rooms/:id/character`, `POST /api/rooms/:id/ready`, `POST /api/rooms/:id/leave`, `DELETE /api/rooms/:id/members/:userId`, `POST /api/rooms/:id/transfer`, `DELETE /api/rooms/:id`, and `ws://127.0.0.1:<port>/ws?token=<jwt>`.

## Driving it with control-aikp.mjs and e2e journeys

Preconditions: for the protocol journey, `control-aikp.mjs launch` and `doctor` succeeded and `$baseUrl` is set. For `rooms.journey.mjs`, Edge/Chrome is installed and `127.0.0.1:5175` is free.

- **Protocol journey:** set `$env:E2E_API_BASE = $baseUrl` and run `node e2e/multiroom.journey.mjs`. Capture stdout and exit `0` into `--evidence-dir`; verify all 14 `[PASS]` lines including `[A-Z0-9]{6}` invite, A/A2/B `seq` equality, 6 s lobby no-KP gate, `room:sync` full snapshot (`lastSeq: 0`), `409` start gates, `room_meta` (`phase: "playing"`), `侦查检定`, incremental `room:sync:done`, D4 single merged KP reply for two messages 300 ms apart, and `room:leave` cleanup.
- **Browser dual-context journey:** set `$env:E2E_API_BASE = $baseUrl` (with `5175` free) and run `node e2e/rooms.journey.mjs`. Confirm `[PASS]` for A binding before B joins via REST, lobby `room_busy` -> `重试发送`, story picker + `409` + disabled `start-game-btn`, B `去建卡` + `就绪`, `侦查检定` + `（测试模式）` on both contexts, game `room:error` -> `重新连接`, reload, and `MemberSwitcher` dossier switch.

## Gotchas

- Both `e2e/multiroom.journey.mjs` and `e2e/rooms.journey.mjs` omit `DOSSIER_DATA_DIR` when self-spawning (`multiroom.journey.mjs` also omits `JWT_SECRET`). Launch via `control-aikp.mjs` and pass `E2E_API_BASE` to keep all scratch files isolated.
- `rooms.journey.mjs` intentionally joins B via REST and navigates directly to `?roomId=` (not via the lobby join input), and only asserts `bName.length > 0` on the dossier switch.
- Opening `/#/pages/game/rooms/room` without `?roomId=` redirects to home.
- Node 24's built-in `WebSocket` has reported `1006` failures on Windows `ws://`; use `ws` (from `server`) targeting `127.0.0.1`.
- Skipping the opening Keeper turn when lobby messages already exist applies to `direct`/non-leased mode; in `workerLease` failover mode, `startRoom` sets `openingRequired: true`.
