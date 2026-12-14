# Real-provider golden evaluation analysis

Generated: 2026-09-28T06:37:57.865Z
Worktree: branch `main` at `5e231ae4f6dc` plus the local modifications present during this run.

## Result

- Model: `DeepSeek-V4-Flash-0731` via `api.edgefn.net`; mock mode was disabled for all requests in this evaluation.
- Cases judged: **57/57**; unresolved endpoint errors: **0**.
- Format compliance: **43/57 (75.4%)**.
- Expected tool decision: **35/57 (61.4%)**.
- Golden-set tool coverage: **24/24** tools have expectation coverage.
- Usage: 482,302 prompt tokens and 31,274 completion tokens; elapsed 17.8 minutes.

The first concurrent pass hit provider throttling. The sequential retry pass recovered all pending cases. Both the initial and retry request/response traces are retained; transient 502 and timeout attempts are visible in the retry trace, but every case eventually received a response and was judged.

## Failure breakdown

- **bad_args (8)**: `roll-damage-10`, `multi-two-actions-54`, `opposed-counter-19`, `opposed-assist-22`, `melee-impale-24`, `ranged-npc-28`, `scene-transition-32`, `chase-start-45`
- **wrong_tool (7)**: `chase-attack-47`, `opposed-dodge-20`, `inspiration-regular-36`, `inspiration-hard-37`, `inspiration-extreme-38`, `cast-repeat-40`, `tome-consult-44`
- **no_tool_call (5)**: `chase-hazard-46`, `adjust-hp-12`, `first-aid-15`, `clue-obvious-29`, `adjust-mp-41`
- **text_dice (2)**: `major-wound-13`, `first-aid-fail-16`

## Patterns to resolve

- **Tool selection or omission (12 cases):** five expected tool calls were omitted and seven cases chose another tool. Chase and inspiration scenarios were especially weak; all three `inspiration_check` cases failed, and `chase_turn` scored 0/3.
- **Argument adherence (8 cases):** examples include omitted `characterId`/`sceneId`, mismatched opposed-check tie breakers, a wrong ranged skill label, and a malformed chase state. These are format-valid calls but fail the expected decision check.
- **Narrative dice (2 cases):** the model narrated a dice result directly instead of using a tool.
- **Strong areas in this set:** `environment_damage` 4/4, `san_check` 3/3, and `skill_check` 8/9 verdict passes. `adjust_mp` (0/1), `first_aid` (0/2), and `inspiration_check` (0/3) need focused follow-up.

## Method and limits

- The run loaded all 57 cases and current character data with the repository golden-sample loader, built prompts with the project request builder, then used the same `judgeSample` and `toolCoverage` logic as the project evaluator.
- Request settings: temperature 0.7, max tokens 2048, serial retries for endpoint failures. The trace wrapper recorded sanitized request and response bodies; it omits authorization headers and redacts credential-like fields.
- The sample set and repository were locally modified at the time of the run. Treat this report as evidence for that worktree snapshot; it is not a clean-branch or CI result.
- Tool coverage means each tool appears in at least one expected sample; it does not prove all argument combinations or runtime consequences are correct.

## Artifacts

- Aggregate report: `reports/golden-eval.json`
- Per-case results: `reports/golden-eval-cases.json`
- Initial concurrent request/response history: `traces/golden-eval-initial-http.jsonl`
- Sequential recovery request/response history: `traces/golden-eval-resume-http.jsonl`
- Initial/retry console logs: `logs/edgefn-eval-initial.log`, `logs/golden-eval-resume.log`
