# Real-provider retest: Command Code DeepSeek V4.1 Flash

Date: 2026-09-28  
Provider: Command Code (`https://api.commandcode.ai/provider/v1`)  
Model: `deepseek/deepseek-v4.1-flash`

The endpoint and a configured API key were found in the local ZCode provider settings. The key was used for this run, but was not copied into the repository artifacts, reports, browser screenshot, or retained traces.

## Results

| Area | Result | Evidence |
| --- | --- | --- |
| Provider model discovery | Pass: HTTP 200, 82 models, requested model present | `reports/provider-probe.json`, `traces/provider-probe.jsonl` |
| Direct real completion | Pass with sufficient output budget. The initial 32-token call ended at `finish_reason=length` with all completion tokens spent on reasoning; the 2,048-token retry returned the expected marker. | `reports/provider-probe*.json`, `traces/provider-probe*.jsonl` |
| App BYOK API flow | Pass: settings saved, readback omitted the key, model list returned 82 entries, and a real chat completion returned HTTP 200. Full smoke rerun passed 4/4 checks. | `reports/app-byok-probe.json`, `reports/playwright-byok-setup.json`, `logs/byok-api-smoke.log` |
| Playwright browser flow | Pass: logged into an isolated test account, confirmed the endpoint/model in Settings, selected **Test connection**, and saw “Connection OK”; its `/api/ai/chat` call returned HTTP 200. | `screenshots/byok-connection.png`, `logs/playwright-*.log`, `traces/playwright-cli/` |
| Golden tool-use evaluation | Completed 57/57 cases with no endpoint errors. Format checks: 43/57 (75.4%). Expected tool/behavior verdicts: 35/57 (61.4%). All 24 tools appeared in the dataset. | `reports/evaluation-analysis.md`, `reports/golden-eval.json`, `reports/golden-eval-cases.json`, `traces/golden-eval-http.jsonl`, `logs/golden-eval.log` |
| Live room protocol | Partial: screenplay upload/index and dossier generation passed; room creation was rejected by the start gate (HTTP 409), so gameplay/WebSocket steps were not reached. | `logs/room-protocol.log`, `logs/room-server-real.log`, `traces/room-http.jsonl` |
| Repository `test:all` | Pass: command exited 0. Server: 921 passed, 2 skipped; client: 115 passed; training: 49 passed; training eval: 23 passed. Total: 1,108 passed, 3 skipped. This local suite uses mocks/local fixtures and is not real-provider evidence. | `logs/test-all.log` |

### Golden evaluation failures

Of the 22 behavior misses, 8 omitted a required tool call, 7 selected the wrong tool, and 7 supplied incorrect arguments. The detailed case-by-case verdicts and comparison with the earlier EdgeFn DeepSeek run are in `evaluation-analysis.md`. Both runs scored 43/57 on format checks and 35/57 on behavior; this single comparison does not establish a stable latency or model-quality ranking.

### Remaining issues

1. **Tool-use quality needs improvement.** The model completed the full dataset, but 22/57 cases missed the expected action or arguments. Review the system prompt/tool descriptions and keep this eval as a regression gate before adopting the model for game-master turns.
2. **Real room start is blocked by dossier source anchors.** The dossier generator reported 11.2% coverage and 89.4% gap coverage. Two of its three truth reveal scenes had no exact matched source anchor. The server correctly rejected room creation rather than starting without spoiler protection. Improve or validate source-grounded dossier generation, then rerun the room journey.
3. **Intermittent model-list response observed once.** One early app probe returned an empty list; the following app probe and full BYOK smoke both returned 82 models. The cause was not established, so treat it as an intermittent observation to monitor rather than a resolved root cause.
4. **Optional Sharp native-module warning.** The Windows server logged that the optional `sharp-win32-x64` module was unavailable during rerank prefetch. Indexing still returned success; reranking prefetch was not verified.

## Trace and secret handling

- Provider/evaluation HTTP traces redact API keys and provider reasoning fields.
- Playwright CLI event and network traces are retained in sanitized form. Authorization/JWT values and temporary login credentials are redacted. The 2,454 generated screencast frames were omitted to avoid keeping a 116 MB image sequence; the final Settings screenshot is retained.
- The isolated browser test database and temporary servers were removed after the run. The full local test suite also completed successfully: server 89 test files passed and 1 was skipped; client 10 files passed; training 2 files passed; evaluation harness 23 tests passed.
- The retained artifact directory was scanned against the non-empty API keys in local ZCode settings; no configured key, temporary test password, or session JWT was found.

## Artifact map

- `reports/`: aggregate and per-case evaluation outputs, provider probes, BYOK results, and this summary.
- `traces/`: provider probes, all 57 evaluation HTTP cases including retries, room HTTP trace, and sanitized Playwright traces plus referenced response bodies.
- `logs/`: smoke, browser, room, and repository-suite output.
- `screenshots/byok-connection.png`: final browser state after connection check.
- `scripts/`: one-off harnesses used for this provider retest; they are retained for audit/reproduction and do not modify tracked application code.
