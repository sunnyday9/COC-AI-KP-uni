# Command Code DeepSeek V4.1 Flash evaluation

## Run setup

- Provider endpoint: `https://api.commandcode.ai/provider/v1/chat/completions`.
- Model ID: `deepseek/deepseek-v4.1-flash`.
- Dataset: 57 golden samples; temperature 0.7; max output 2048 tokens.
- The API key was read from the local provider settings and is not present in the report or traces. Provider reasoning fields are redacted in retained traces.

## Results

- API model discovery: 200; requested model was listed.
- Direct Chat Completions probe: 200; returned the expected marker when given sufficient output budget.
- Golden cases judged: 57/57; endpoint errors: 0.
- Format checks passed: 43/57 (75.4%).
- Expected-tool/behavior verdicts passed: 35/57 (61.4%).
- Sample coverage: 24/24 tools occur in the dataset.
- Provider-reported usage: 479,613 prompt tokens and 28,904 completion tokens; wall time 492.4 seconds.

Failure categories:

| Category | Cases |
| --- | ---: |
| `bad_args` | 7 |
| `no_tool_call` | 8 |
| `wrong_tool` | 7 |

### Failed cases

| Case | Category | Judge detail |
| --- | --- | --- |
| `adjust-hp-12` | `no_tool_call` | 应调用工具但未调用任何工具（期望其一: adjust_hp） |
| `major-wound-dying-14` | `no_tool_call` | 应调用工具但未调用任何工具（期望其一: apply_major_wound） |
| `first-aid-15` | `no_tool_call` | 应调用工具但未调用任何工具（期望其一: first_aid） |
| `first-aid-fail-16` | `no_tool_call` | 应调用工具但未调用任何工具（期望其一: first_aid） |
| `medicine-17` | `no_tool_call` | 应调用工具但未调用任何工具（期望其一: medicine） |
| `opposed-dodge-20` | `wrong_tool` | 调用的工具不在期望集合内（实际: melee_attack；期望其一: opposed_check） |
| `opposed-social-21` | `bad_args` | 工具已调用但参数不匹配期望。期望 opposed_check: {"sideAValue":55,"sideBValue":40,"tieBreaker":"attacker"}；差异: tieBreaker: 期望 "attacker" 实际 "defender" |
| `opposed-assist-22` | `bad_args` | 工具已调用但参数不匹配期望。期望 opposed_check: {"sideAValue":65,"sideABonusDice":1,"sideBValue":40,"tieBreaker":"attacker"}；差异: sideAValue: 期望 65 实际 60；缺参数 sideABonusDice；tieBreaker: 期望 "attacker" 实际 "defender" |
| `ranged-long-27` | `bad_args` | 工具已调用但参数不匹配期望。期望 ranged_attack: {"skillName":"步枪","skillValue":45,"difficulty":"hard","damageExpr":"2d6","targetIsInvestigator":false,"isImpaling":true}；差异: difficulty: 期望 "hard" 实际 "regular" |
| `ranged-npc-28` | `bad_args` | 工具已调用但参数不匹配期望。期望 ranged_attack: {"skillName":"手枪","skillValue":45,"damageExpr":"1d8","targetIsInvestigator":true}；差异: skillName: 期望 "手枪" 实际 "射击" |
| `clue-freeform-31` | `wrong_tool` | 调用的工具不在期望集合内（实际: skill_check；期望其一: grant_clue） |
| `inspiration-hard-37` | `no_tool_call` | 应调用工具但未调用任何工具（期望其一: inspiration_check） |
| `inspiration-extreme-38` | `wrong_tool` | 调用的工具不在期望集合内（实际: skill_check；期望其一: inspiration_check） |
| `cast-repeat-40` | `wrong_tool` | 调用的工具不在期望集合内（实际: adjust_mp, adjust_san；期望其一: cast_spell） |
| `adjust-mp-41` | `no_tool_call` | 应调用工具但未调用任何工具（期望其一: adjust_mp） |
| `chase-start-45` | `bad_args` | 工具已调用但参数不匹配期望。期望 chase_turn: {"participants":[{"name":"林逸","mov":8},{"name":"教徒","mov":7}],"map":[{"id":"鱼市"}],"actions":[{"name":"林逸","action":"move"}],"speedChecksDone":true}；差异: participants: 期望 [{"name":"林逸","mov":8},{"name":"教徒","mov":7}] 实际 [{"name":"林逸","mov":8,"dex":70,"actionPoints":1,"location":"悬崖小径"},{"name":"教徒","mov":8,"dex":55,"actionPoints":1,"location":"鱼市"}] |
| `chase-hazard-46` | `wrong_tool` | 调用的工具不在期望集合内（实际: skill_check；期望其一: chase_turn） |
| `chase-attack-47` | `wrong_tool` | 调用的工具不在期望集合内（实际: melee_attack；期望其一: chase_turn） |
| `env-fire-49` | `no_tool_call` | 应调用工具但未调用任何工具（期望其一: environment_damage） |
| `multi-characterId-53` | `bad_args` | 工具已调用但参数不匹配期望。期望 skill_check: {"skillName":"侦查","skillValue":65,"characterId":"char_lin"}；差异: 缺参数 characterId |
| `multi-two-actions-54` | `bad_args` | 工具已调用但参数不匹配期望。期望 skill_check: {"skillName":"侦查","skillValue":65,"characterId":"char_lin"}；差异: 缺参数 characterId |
| `narr-routine-55` | `wrong_tool` | 纯叙事情境不应调用工具，实际调用了: skill_check |

## Comparison to the earlier real-provider run

The earlier run used `DeepSeek-V4-Flash-0731` on `api.edgefn.net` with the same 57-sample evaluator. It scored 43/57 format checks (75.4%) and 35/57 behavior verdicts (61.4%). This run scored 43/57 and 35/57 respectively. Aggregate pass counts are identical; the failing cases and category mix differ. The provider/model change alone therefore did not improve the aggregate score on this evaluation.
The previous run took 1066.6 seconds versus 492.4 seconds here. Treat this as an observed run-time difference, not a stable latency benchmark: this was one sequential run per provider and model.

## Evaluation interpretation

The Command Code endpoint and model are operational for this account: model discovery and a real completion succeeded, and the complete golden run produced no endpoint errors. Evaluation quality remains the main unresolved model-side issue: 22/57 cases missed the expected tool/behavior verdict. The most common gaps are omitted tool calls, choosing the wrong tool, and argument mismatches. All tools have sample coverage, but that means the dataset contains each tool; it does not imply that every tool was successfully selected in the run.

Trace request/response records are in `../traces/golden-eval-http.jsonl`; per-case judgments are in `golden-eval-cases.json`; machine-readable aggregate results are in `golden-eval.json`. The HTTP trace contains retries as separate rows where applicable.
