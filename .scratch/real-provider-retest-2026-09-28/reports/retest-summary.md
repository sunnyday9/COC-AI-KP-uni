# Real-provider retest summary — 2026-09-28

## What passed

- `npm run test:all`: **1,108 passed, 2 skipped, 0 failed** across server, client, training, and training evaluation tests. The server suite reported 89 passing files and one skipped file.
- Client and training TypeScript checks, the server build, H5 build, and WeChat mini-program build all passed.
- Mock test-agent room protocol passed 10 checks.
- Mock Playwright journeys: H5 **15/15** on retry, rooms **14/14**, multiroom **14/14**. Stress checks passed for 50 rooms, 25 WebSocket subscriptions, and 25 broadcasts (p95 6 ms, max 6 ms).
- The real BYOK Playwright/API test passed: settings save, key non-disclosure on settings GET, live model listing, and a real chat response (`HTTP 200`, `OK`). The screenshot and sanitized browser event trace are saved.
- The complete real-provider golden evaluation judged **57/57** cases with no unresolved endpoint errors. It scored **43/57 format checks (75.4%)** and **35/57 expected tool decisions (61.4%)**; all **24/24** tools have sample coverage. There were 22 behavior failures: 8 `bad_args`, 7 `wrong_tool`, 5 `no_tool_call`, and 2 `text_dice`.

## Still unresolved

1. **Real room gameplay does not get past dossier generation.** The available DeepSeek V4 Flash endpoint returned an empty completion with `finish_reason=length`; the server's RAG LLM call timed out at 240 seconds. The protocol journey was tried three times, including an isolated copy with a 300-second dossier-step wait. This leaves actual in-game room actions under a live model unverified. The real settings-page chat did work.
2. **The Windows live-test runtime has a native dependency mismatch.** RAG indexing returned HTTP 200, but rerank prefetch warned that `sharp` could not load the `win32-x64` runtime from this checkout's Linux-installed dependencies.
3. **The H5 journey was flaky once.** Its first attempt failed while locating the dossier action; the same journey passed 15/15 on retry. The captured first-run screenshot shows the dossier button's label/state differs when a dossier already exists, so the fixture/state and selector should be made deterministic.
4. **Model tool behavior needs improvement if the target requires higher accuracy.** Weak spots include all three `inspiration_check` examples (0/3), `chase_turn` (0/3), `first_aid` (0/2), and `adjust_mp` (0/1). Full per-case details are in the golden evaluation report.
5. The other locally configured providers were unavailable for this run: OpenCode Go required an entitlement, and DeepSeek V4 Pro ran out of balance (with additional reasoning-mode compatibility errors). The EdgeFn DeepSeek V4 Flash endpoint was used for the complete evaluation and live BYOK Playwright check.

## Test-mode boundary

The unit/evaluation suites and the full H5/rooms/multiroom/stress journeys use deterministic mocks by design. The runs that actually called a real LLM were the golden evaluation, the BYOK smoke/Playwright connection flow, and the real room-protocol attempt. The latter stopped at dossier generation. Therefore this is **not** evidence that a full real-model gameplay journey passed in Playwright.

## Evidence

- [Run manifest](reports/retest-manifest.json)
- [Golden evaluation analysis](reports/evaluation-analysis.md)
- [Golden aggregate report](reports/golden-eval.json) and [per-case results](reports/golden-eval-cases.json)
- [Live BYOK/Playwright report](reports/live-byok-playwright.json)
- [H5 journey log](logs/h5-mock-journey.log), [rooms journey log](logs/rooms-mock-journey.log), [multiroom log](logs/multiroom-mock.log), [stress log](logs/room-stress-mock.log)
- [Initial golden HTTP trace](traces/golden-eval-initial-http.jsonl) and [retry HTTP trace](traces/golden-eval-resume-http.jsonl)
- [Playwright live events](traces/playwright-live-events.jsonl) and [screenshot](screenshots/live-settings-connection.png)
- Real room traces and logs are listed in the manifest. Request headers, API credentials, password/JWT fields, and provider reasoning payloads were redacted; visible request/response content and evaluation results remain available.

## Snapshot

Tested dirty worktree: branch `main`, HEAD `5e231ae4f6dcb4d80539c86a369c904b4e54b626`. The checkout had 240 modified and 99 untracked status entries after artifact creation. No commit, push, or GitHub CI run was performed for this local dirty snapshot. All test artifacts and temporary test helpers are under `.scratch/real-provider-retest-2026-09-28/`.
