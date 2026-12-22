# Auth and settings

Users register an account (auto-logged-in), log in to an existing account, verify their active session, manage AI protocol/model and embedding settings, and log out client-side.

## Sub-features

- `auth.guard` rejects unauthenticated `GET /api/auth/me` (plus `/api/settings` and `/api/ai/*`) with HTTP `401`.
- `auth.register` validates username (`3-32` chars) and password (`>= 6`), creates a user via `POST /api/auth/register` returning HTTP `200` with `{ token, user }` directly (`400` invalid, `409` duplicate).
- `auth.login` authenticates an existing user via `POST /api/auth/login` returning HTTP `200` with `{ token, user }` (`401` wrong password).
- `auth.me` returns the authenticated user via `GET /api/auth/me` (`401` if user row is missing).
- `settings.api` persists per-user settings via `PUT /api/settings` (`{ ok: true }`, encrypting non-empty `apiKey` except `'***'`) and reads them back via `GET /api/settings` with `ai.apiKey` omitted.
- `ai.mock` serves `GET /api/ai/models?purpose=chat` (including `mock-model`) and `POST /api/ai/chat` deterministically under `MOCK_AI=1` in `DEPLOYMENT_MODE=local`.
- `settings.ui` renders auth tabs (`登录` default, `注册` with `确认密码` and `注册并登录`), 4 protocol cards (`OpenAI Chat`, `OpenAI Responses`, `Anthropic Messages`, `Gemini`), `mock-model` in `.picker-value`, `保存设置`, `测试连接` (`连接正常`), collapsible `服务配置` (RAG builtin/api + `测试嵌入连接` + `保存`), and client-only `退出登录` (`ConfirmModal`).

## How to get to it (user POV)

- H5 route `/#/pages/settings/index` via global nav `设置`, Home unauthenticated `.login-hint` banner, or room owner `打开 AI 设置` button on a paused game room.
- REST APIs: `POST /api/auth/register`, `POST /api/auth/login`, `GET /api/auth/me`, `GET /api/settings`, `PUT /api/settings`, plus local-mode `GET /api/ai/models?purpose=chat|embeddings` and `POST /api/ai/chat`.

## Driving it with control-aikp.mjs, HTTP, and e2e/h5.journey.mjs

Preconditions: `control-aikp.mjs launch` and `doctor` succeeded for `$runDir`, and `$baseUrl` is read from `$runDir/state.json`. For the browser step, Edge/Chrome is installed and `127.0.0.1:5175` is free.

- **Unauthenticated guard:** `GET $baseUrl/api/auth/me` without `Authorization` -> expect HTTP `401`.
- **Register, duplicate, login, me:** `POST /api/auth/register` with `{"username":"verify_<id>","password":"<synthetic>=6+"}` -> `200` + `token` + matching `user.username`; repeat -> `409`; `POST /api/auth/login` wrong password -> `401`; valid password -> `200` + `token`; `GET /api/auth/me` with bearer token -> `200` + matching `user.username`.
- **Settings and mock AI round-trip:** `PUT /api/settings` with `{"ai":{"protocol":"anthropic_messages","model":"mock-model","apiKey":"<synthetic>"}}` -> `200` `{"ok":true}`; `GET /api/settings` -> `200` with `ai.protocol === "anthropic_messages"`, `ai.model === "mock-model"`, and `!("apiKey" in ai)`; `GET /api/ai/models?purpose=chat` -> `200` containing `mock-model`; `POST /api/ai/chat` `{"messages":[{"role":"user","content":"ping"}],"stream":false}` -> `200` with mock content.
- **Browser settings flow:** set `$env:E2E_API_BASE = $baseUrl` and run `npm run test:e2e:h5`; confirm `[PASS] settings page + register` and `[PASS] settings AI form (protocol card + mock model + save)`. This executes all 15 solo steps.

## Gotchas

- `POST /api/auth/register` logs the user in directly (`{ token, user }`); omitting `E2E_API_BASE` makes `npm run test:e2e:h5` ignore `$baseUrl` and self-spawn a second backend on `localhost:3100`.
- First unauthenticated load of `/#/pages/settings/index` calls `settingsStore.me()` unconditionally, producing an expected `401` and toast `请先登录`.
- `.auth-tabs` is the container and `注册` is text on `.auth-tab` itself (`pLoc('.auth-tab').filter({ hasText: '注册' })`).
- `uni-h5` keeps hidden picker options in the DOM; assert `.picker-value` text rather than option nodes. `uni-input` hosts default to `1.4em` height; `h5.journey.mjs` checks native `<input>` height is at least its font size.
- UI constrains `Max Tokens` to `256..32768`, while the server accepts `1..1000000`. `/api/ai/*` is not mounted in `DEPLOYMENT_MODE=shared-accounts`.
- Persist redacted HTTP proof JSON without bearer tokens in `--evidence-dir`.
