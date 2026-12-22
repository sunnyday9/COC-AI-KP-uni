# Solo investigation

A single player configures AI settings, imports and indexes a story, generates the dossier and spoiler anchors, selects an occupation and investigator sheet, enters a solo room (`turnWindowMs: 0`), plays Keeper turns with skill checks and HP loss, reloads to resume from server state, and revisits the room through the investigation hub.

## Sub-features

- `solo.story` uploads a story (`pdf`, `txt`, `md`, `markdown`, `docx`, `epub`) on `/#/pages/scripts/index`, indexes it, and generates a non-degraded dossier under `localPreparation` (`canPrepare && preparationMode !== 'durable'`).
- `solo.setup` reloads `/#/pages/home/index`, clicks a story with `canStartInvestigation === true`, completes the 3-step wizard (`选择职业` -> `创建角色` with 4 interest skills -> `下一步：确认调查员` -> `确认角色并进入游戏`), and calls `POST /api/rooms/solo`.
- `solo.play` delivers the opening turn, runs a `侦查` turn (`skill_check` and `grant_clue` adding `书架后的暗格里藏着一把铜钥匙` in `.left-rail .clue-card`), and runs a `战斗` turn lowering HP by `2` (`hpAfter === hpBefore - 2` from randomized starting HP `Math.floor((con + siz) / 10)` in `5..18`).
- `solo.resume` reloads `/#/pages/game/index?roomId=...` to restore messages and HP from the server snapshot, and revisits via `游戏` -> `/#/pages/game/hub` (`进行中的调查`) -> `.investigation-card` (`demo-story.txt`).
- `solo.exit-and-end` provides `.game-exit` (`退出` -> `ConfirmModal` `离开房间` -> home), `重新连接` / `KP 暂停中` banners, and redirect to `/#/pages/game/game-end/index` when `phase === 'ended'`.

## How to get to it (user POV)

- H5 routes: `/#/pages/home/index` -> `/#/pages/settings/index` -> `/#/pages/scripts/index` -> `/#/pages/home/index` -> `/#/pages/character/occupation/index?storyId=...&storyName=...` -> `/#/pages/game/index?roomId=...&storyName=...` -> `/#/pages/game/hub` (sidebar `游戏` at `>=768px`, bottom nav at `<768px`) -> `/#/pages/game/game-end/index`.

## Driving it with e2e/h5.journey.mjs

Preconditions: Microsoft Edge or Chrome is installed, Node 24 dependencies are installed (`npm ci`), and `127.0.0.1:5175` is free (plus `localhost:3100` if self-spawning, or pass `E2E_API_BASE=$baseUrl` from `control-aikp.mjs launch`).

- **Run full solo journey:** set `$env:E2E_API_BASE = $baseUrl` (or leave unset if `3100` is free) and run `npm run test:e2e:h5` from the repo root. Optional `--keep` retains `tmpRoot` data dirs (not log files).
- **Observe pass criteria:** exit `0`, `[PASS]` for all 15 steps through `screenshot output`, `POST /api/dossier/:scriptId/generate` returns `200` (`ok: true`, `degraded !== true`), combat HP equals `hpBefore - 2`, and `e2e/screenshots/final-game.png` is written.
- **Archive proof:** copy `e2e/screenshots/final-game.png` and full stdout into `--evidence-dir`.

## Gotchas

- `client/vite.config.js` binds `127.0.0.1:5175` (always use `127.0.0.1`, not `localhost`, to avoid IPv6 `::1` issues on Windows). When `VITE_API_BASE` is unset, Vite proxies `/api` and `/ws` to port `3000`.
- Plain RAG `checkStartGate` requires an index, a non-degraded dossier (`POST /api/dossier/:scriptId/generate`), a current-version `.gaps.json` sidecar with matching `sourceRevision`, and valid `revealScene` anchors. Under `SHARED_ROOM_CATALOG_ENABLED`, `selectPlayableStory` applies instead.
- `索引`, `已索引故事`, and `生成守秘人档案` render only when `localPreparation` is active (`durable` mode shows `准备剧本`/`重新准备`/`取消准备`/`重试准备`).
- `.sidebar-nav .nav-item` (`游戏`) renders at `>=768px`; mobile uses `.bottom-nav .bottom-nav-item` and mobile `档案`/`线索` sheets. In DOM order, `h5.journey.mjs` `.stat-current .nth(1)` reads the hidden mobile `PlayerStatsBar`, not `.right-rail`.
- Home shows `demo-story` (extension stripped) while hub shows `demo-story.txt` (`room.storyId`) and drops `storyName` on navigation. Reloading `/#/pages/game/index` without `?roomId=` or `/#/pages/game/game-end/index` (which drops `?roomId=` and relies on in-memory `roomStore.roomId`) redirects to home.
- `h5.journey.mjs` Step 13 asserts `hp > 0` (not exact `hpAfter`) and Step 14 only waits for `描述你的行动...`. Do not run `h5.journey.mjs` and `rooms.journey.mjs` concurrently on default port `5175`.
