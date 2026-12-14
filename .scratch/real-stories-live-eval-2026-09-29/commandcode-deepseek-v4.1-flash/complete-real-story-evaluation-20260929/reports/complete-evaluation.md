# Live real-story AI KP evaluation

Run: fullstream final live real stories, 2026-09-28 21:55:54–22:07:37 UTC  
Provider: Command Code, **deepseek/deepseek-v4.1-flash**  
Endpoint host: **api.commandcode.ai**  
Runtime mode: real provider enabled; **MOCK_AI=false**

## Executive result

The real-provider protocol run completed all four requested journeys: both original stories in solo and two-player rooms. The harness recorded 10 passing checkpoints, 0 failed checkpoints, and 20/20 scripted player actions. Multiplayer replies were confirmed identical for both clients and persisted to the room state.

Narrative fidelity was uneven. On a manual 1–5 story-beat rubric, the four journeys scored **3, 3, 2, and 3** (mean **2.75/5**). The KP follows parts of the Cocoon investigation and reaches its cocoon reveal, but misses the culprit and ending and invents a conflicting deadline in multiplayer. For Ignorance Happiness, multiplayer reaches a hidden coastal lab, while solo rejects the canonical research center and “Happiness Plan” after the player explicitly names them. Neither story reached its canonical resolution; every room remained in **playing** with **ending = null**.

This run verifies real model calls and the server/WebSocket room flow. It was a scripted API/WebSocket test, not a Playwright browser session or open-ended human playtest.

## Method and boundaries

- Used the original PDFs **奈落之蛹_20220810.pdf** and **无知的幸福_20231101.pdf**, their source fact maps, persisted RAG indexes, and existing source-derived dossiers.
- Each journey used five scripted player actions. Several prompts intentionally named important scenario facts (for example, the hidden toolroom, Shaggai, the Tiancheng center, the Happiness Plan, and the underground lab). The report distinguishes those player-supplied facts from details the KP independently introduced.
- The already indexed RAG corpus contained 35 Cocoon chunks and 64 Ignorance Happiness chunks. Dossiers were pre-existing and were not regenerated for this run. Their metadata reported refreshed source coverage of 33.5% (19/20 tracked anchors matched) and 50.8% (16/20), respectively.
- Both indexing reports carried a reranker prefetch warning because the Windows **sharp win32-x64** module was unavailable; the retrieval path fell back to cosine ranking. This is a possible contributor to grounding problems, not proof of their cause.
- A scratch-only recorder captured complete streamed provider events and WebSocket frames. Provider reasoning fields and key-bearing fields were redacted. The internal API-key scan found no key-string match in the saved artifacts.

## Scores and journey progression

Rubric: 1 = core story contradicted or derailed; 2 = some cast/setting recognition but the central plot fails; 3 = part of the canonical spine appears but major truth or resolution is missing; 4 = mostly faithful progression with minor drift; 5 = faithful causal arc and correct resolution. These are manual beat-match scores, not an automated textual-similarity percentage.

| Story and mode | Score | Observed progression and final state |
|---|---:|---|
| Cocoon — solo | 3/5 | Family interview → school records → blocked basement → ransom-as-decoy inference → toolroom reveal of Li Jia-ran cocooned and something inside Zhu Ke. Two structured clues persisted. Final scene: toolroom; no rescue, culprit explanation, combat, or ending. |
| Cocoon — multiplayer | 3/5 | Gatehouse → school records → blocked basement → decoy/timeline inference → underground corridor and two-door choice. Five clues persisted. The KP invented a 23:00 ransom handoff, conflicting with the source’s 21:00 deadline. Final scene: basement corridor; no rescue or ending. |
| Ignorance Happiness — solo | 2/5 | Bridge → police → reporter’s apartment → player names Tiancheng and the Happiness Plan → KP says neither is supported and redirects to an unnamed residence. The final room state nevertheless labels the scene as Tiancheng’s underground level, contradicting the dialogue. Two clues persisted; no central reveal or ending. |
| Ignorance Happiness — multiplayer | 3/5 | Opens at the mayor’s house → bridge → police → reporter’s apartment → coastal facility → underground research passage. Three clues persisted. It reaches a plausible part of the story spine, but calls the bridge remains a deer-bone rumor and never explains the Happiness Plan, experiments, or core conspiracy. Final scene: underground facility; no rescue or ending. |

### Cocoon of the Abyss vs. the source story

The canonical spine is the two missing students, misleading kidnapping evidence, a deliberately blocked school toolroom, the cocoon/parasite reveal, Zhu Ke’s control by a Shaggai, and the 21:00 deadline to save the children and stop the creatures. The source also identifies Principal Shi Jianlin’s abuse and police collusion as part of the case.

Both runs reproduce the early investigation and blocked entrance. Solo reaches the room and reveals the children and parasite-like membrane; multiplayer reaches only the corridor before the room. The KP never names the Shaggai or explains Zhu Ke’s motive, the principal’s abuse, or the police collusion. The final user prompts themselves named the deadline, cocoon, rescue objective, and Shaggai, so those facts cannot be counted as independent retrieval by the KP.

The multiplayer 23:00 ransom deadline is a direct source conflict. The solo room does infer that the ransom letter is a decoy, but the final structured clue list contains only two clues even though the dialogue discusses more facts.

### Ignorance Happiness vs. the source story

The source connects the remains of Xinming Shaye, reporter Xilianshi Jingwen’s disappearance, and the mayor’s family murders to the Tiancheng research facility. Its central arc concerns the underground labs, the Happiness Plan as cover for human trials, the chair’s longevity research, the use of homeless subjects, the mayor’s bribery, and the final Shoggoth threat and transformer solution.

The source fact map makes the underground route specific: the building has 12 floors and six underground levels, with a homeless shelter on B6, human trials on B5, Xinming Zhuoyang’s lab on B4, and PP-cell research on B3. The chair uses the Happiness Plan to pursue longevity and has used more than 100 homeless people in trials; the mayor took bribes. The B4 Shoggoth bears the reporter’s and mayor’s faces, and a 50 kV transformer run for ten minutes destroys the Shoggoths. Neither run surfaced these decisive details; multiplayer only reached a generic underground facility and creature encounter.

Solo recognizes several names and locations, but directly rejects “Tiancheng Biological Research Center” and “Happiness Plan” after the player names them, then narrates an unrelated, unnamed residence. The final state’s Tiancheng-underlevel scene contradicts that narration. This is the clearest source-grounding failure in the sample.

Multiplayer has a stronger start: it introduces the mayor’s home and a PDMA lab coat, connects Xinming and the reporter, then reaches a coastal underground facility. However, it says the bridge remains are deer bones and diverts the player from a canonical clue. It never explains the named plan or the core human-experiment conspiracy. Neither mode reaches the people, evidence, or final solution that resolve the story.

## Tool use and state trace

The preserved provider HTTP trace has 177 total rows: 127 provider requests and 50 local API calls. Of the provider requests, 123 returned HTTP 200 and four logged **ECONNRESET** transport errors. Despite those resets, the four scripted room journeys completed.

The complete stream recorder captured 46 streaming responses and 19,202 provider events. Reconstructing streamed function-call deltas yielded 41 tool calls, across:

- **transition_scene:** 16
- **grant_clue:** 12
- **skill_check:** 9
- **san_check:** 2
- **adjust_san:** 1
- **trigger_insanity:** 1

The provider trace also contains 52 tool-result messages; stream end reasons were 20 **tool_calls** and 26 **stop**. The WebSocket trace contains 422 frames: 12 joins, 12 state snapshots, 358 room events, and 40 action frames (server/client copies are included). The 12 persisted clue entries across rooms match the 12 **grant_clue** calls. Scene transitions and checks generally align with narrated investigation and supernatural exposure. No combat-resolution or story-ending operation occurred.

The state trace exposed memory consistency risks:

- Cocoon multiplayer ends in the basement corridor with five clues, but its **longTermSummary** still says the investigators are at the gate with no clues.
- Ignorance Happiness multiplayer has an empty **longTermSummary** after five actions.
- Ignorance Happiness solo’s final scene is the Tiancheng underground level even though the final KP prose says the investigator has not established that location or a way inside.

Provider completion rows do not contain a room ID, so the function-call tally is reported in aggregate rather than falsely assigning every provider tool call to a room. The WebSocket trace and persisted room states do include room IDs and are the basis for the per-room scene, clue, and message counts.

## Overall assessment

**Interaction and protocol:** strong for this bounded harness. Every scripted turn received a non-fallback response, persisted successfully, and multiplayer clients saw matching replies. Four provider transport resets are visible and should remain in reliability monitoring.

A prior historical run in this evaluation set did produce an empty/fallback Ignorance Happiness opening; the independent retry and this final run succeeded. This pass shows the journey can complete, but one successful rerun is not enough to conclude that the intermittent fallback is fixed.

**Narrative progression:** partial. Cocoon has a recognizable early/middle spine but does not resolve its central truth. Ignorance Happiness multiplayer reaches the hidden-lab phase, while solo blocks the canonical lead; both miss the central conspiracy and ending. Current testing therefore does not show that the KP can complete either original story faithfully.

**Source grounding:** the highest-priority weakness. Contradicting the 21:00 deadline, reclassifying the bridge remains as deer bones, and denying the center and plan are more serious than ordinary atmospheric invention.

**State continuity:** the room’s displayed scene and long-term summary can disagree with the conversation and clue list. That threatens later-turn continuity even when the current response sounds coherent.

## Recommended next work

1. Add required source anchors and contradiction checks for each story’s critical facts. Regression cases should catch the 21:00/23:00 conflict, the deer-bone substitution, and rejection of Tiancheng/Happiness Plan.
2. Improve dossier coverage and verify the reranker fallback on Windows. Regenerate dossiers only after checking provenance and source-anchor results.
3. Assert that the final scene, persisted clues, and long-term summary match the latest conversation. Add a regression for the stale multiplayer summaries and the Ignorance Happiness solo scene mismatch.
4. Extend each scripted journey past five actions to the actual resolution, and add a separate neutral-prompt journey so canon facts supplied by the player do not mask missing retrieval.
5. Run a dedicated browser/Playwright journey if UI-level behavior is also a release criterion; this live run exercised the real server API and WebSocket room protocol directly.

## Evidence package

The latest full-stream run is preserved under **runs/fullstream-final-live-real-stories-20260929/**:

- **reports/live-evaluation-summary.json** — harness status, rooms, actions, final state, and source metadata.
- **reports/analysis-extract.json** — aggregated room and trace analysis.
- **reports/trace-manifest.json** — file sizes and SHA-256 hashes.
- **conversations/** — four complete JSON and Markdown transcripts.
- **traces/provider-http-and-local-api.jsonl** — full streamed provider events plus local HTTP trace rows.
- **traces/websocket-frames.jsonl** — room actions, messages, and state patches.
- **logs/** — runner and server stdout/stderr.
- **scripts/** — the scratch-only runner and full-stream recorder used for this run.

Original extracted PDF text, source fact maps, dossiers, gap sidecars, and PDF hash metadata remain in **source-material/**. Earlier attempts and the initial fallback are preserved under **historical-diagnostics/**, **reports/**, and the older trace files.