# Dossier and spoiler gate

Story owners upload a story, generate a structured Keeper dossier and `.gaps.json` anchor sidecar under `DOSSIER_DATA_DIR`, pass the `checkStartGate` rules for `rag` or `dossier` workflows, and trigger deterministic dossier-backed Keeper turns under `MOCK_AI=1`.

## Sub-features

- `dossier.generate` runs `POST /api/dossier/:scriptId/generate` (`MOCK_AI=1` returns 3 scenes, 3 clues, 2 NPCs, 1 truth, 0 endings for `demo-story.txt`), persists the dossier JSON and `.gaps.json` sidecar, and lists the story under `GET /api/dossier`.
- `dossier.rag-gate` requires plain `rag` rooms to have a story index, a non-degraded dossier (`degraded !== true`), `truths.length > 0`, a matching `sourceRevision` `.gaps.json` at `gapsVersion >= 3`, `storyChars > 0`, `sceneAnchors.length > 0`, `scenes.length > 0`, and every truth's `revealScene` resolved to a matched, in-range anchor.
- `dossier.room` creates a REST-only `workflow: 'dossier'` solo room (`POST /api/rooms/solo`) that skips index/`truths`/anchor checks, injects `## 当前场景档案` on opening, and answers lookup queries (`情报确认：剧本里还有哪些地点可以去？`) via `scene_list` -> `scene_dossier` with a reply containing `档案`.

## How to get to it (user POV)

- H5 browser: `/#/pages/scripts/index` shows `生成守秘人档案` (changing to `重生成档案` after generation) only under `localPreparation`. The page has no start-room control, and `PlatformBridge.roomCreate` / `roomCreateSolo` never send `workflow`, so H5 rooms always use `workflow: 'rag'`.
- REST and WebSocket (local non-`shared-accounts` mode): `POST /api/stories/upload`, `POST /api/dossier/:scriptId/generate`, `GET /api/dossier`, `POST /api/rag/index`, `GET /api/rag/stories`, `POST /api/rooms/solo` (`workflow: 'dossier'`), `GET /api/rooms/:id`, and WS `room:join` / `room:action`.

## Driving it with e2e/dossier.journey.mjs

Preconditions: Node 24 dependencies are installed (`npm ci`) and a free loopback port is chosen. `e2e/dossier.journey.mjs` unconditionally spawns its own backend on `E2E_PORT ?? 3100` (passing `E2E_API_BASE` alone does not skip spawning).

- **Run dossier journey:** pick a free port `$p`, set `$env:E2E_PORT = "$p"` and `$env:E2E_API_BASE = "http://127.0.0.1:$p"`, and run `node e2e/dossier.journey.mjs` from the repo root.
- **Observe pass criteria:** exit `0` and all 7 `[PASS]` lines: register+upload `demo-story.txt`, `POST /api/dossier/demo-story.txt/generate` (`ok: true`, `scenes=3`, `clues=3`, `npcs=2`), `GET /api/dossier` (`sceneCount === 3`), `POST /api/rag/index` + `GET /api/rag/stories`, `POST /api/rooms/solo` (`workflow: 'dossier'`) read back via `GET /api/rooms/:id` (`phase === 'playing'`, `state.workflow === 'dossier'`), WS `room:join` opening reply (`length > 10`), and WS chat `'情报确认：剧本里还有哪些地点可以去？'` returning a KP reply containing `'档案'`.
- **Archive proof:** save stdout, stderr, and exit code into `--evidence-dir`, noting that this proves the deterministic `MOCK_AI=1` flow rather than raw prompt inspection or `kp_wire_samples` persistence.

## Gotchas

- `isKpWireSamplingEnabled()` defaults to ON in local mode (`!SHARED_ROOMS_ENABLED && process.env.KP_WIRE_SAMPLING !== '0'`), but `recordKpWireSample()` returns early when `MOCK_AI=1`, so neither `control-aikp.mjs` nor `dossier.journey.mjs` writes `kp_wire_samples`. There is no REST endpoint to read `kp_wire_samples`.
- `e2e/dossier.journey.mjs` does NOT inspect any wire side channel or `tool_executed` frames (despite its stale header comment); it only asserts reply text length and `content.includes('档案')`.
- Under `SHARED_ROOM_CATALOG_ENABLED`, `selectPlayableStory` replaces both `rag` and `dossier` local start-gate checks. `/api/stories`, `/api/rag`, and `/api/dossier` are unmounted in `shared-accounts` mode.
