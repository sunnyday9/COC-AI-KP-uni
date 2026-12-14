# HTTP 409 diagnosis: solo room start gate

## Conclusion

The 409 came from the app's RAG spoiler-protection start gate, not from Command Code or the LLM request. The provider completion returned HTTP 200, dossier generation returned HTTP 200, and `POST /api/rooms/solo` returned HTTP 409 with the start-gate message:

> 该剧本缺少可用的剧透保护锚点，请先重新生成档案并完成索引后再开局

The solo-create request omitted `workflow`; `sanitizeWorkflow(undefined)` defaults to `rag`. RAG mode requires every declared truth `revealScene` to resolve to a matched, valid original-text offset. The captured dossier had three truths, but only one reveal scene had such an anchor. The gate correctly failed closed because the other two truths could not be protected from retrieval spoilers.

## Reproduction

The original live integration run is in `../logs/room-protocol.log`: upload/index passed, dossier generation passed, then the room-create assertion failed on HTTP 409. Its captured HTTP sequence is in `../traces/room-http.jsonl`.

A fast offline replay of the exact captured Command Code response and source fixture ran through the production parser, reference resolver, `computeCoverageGaps`, and `hasUsableSpoilerMetadata`:

```sh
cd server && node --import tsx ../.scratch/real-provider-retest-2026-09-28/commandcode-deepseek-v4.1-flash/scripts/reproduce-room-409-from-trace.mjs
```

Key output (no story text or credentials printed):

```text
capturedSoloCreateStatus: 409
workflowRequested: null; workflowEffectiveByDefault: rag
sceneCount: 6; scenesWithMatchedSourceAnchor: 3
truthCount: 3; truthsWithUsableSourceAnchor: 1
hasUsableSpoilerMetadata: false
computedCoveragePct: 11.2; dossierDegraded: false
```

The replay also found that all three truth references resolve to a scene. The two unusable references point to 31- and 34-character normalized scene excerpts, each with `matched=false`; the remaining reveal scene has a valid source offset.

## Why those anchors are unusable

`computeCoverageGaps` anchors a scene by searching for exact normalized 40-character windows from its `sceneText` in the source. It samples at 120-character intervals. A scene excerpt shorter than 40 normalized characters produces no candidate window, so the 31- and 34-character excerpts cannot get source offsets. Longer text can also fail if it is paraphrased rather than copied from the source.

`hasUsableSpoilerMetadata` requires a valid reveal region for every truth, not merely one. With two of three truth reveals unanchored, it returns `false`; `ragSpoilerMetadataNotice` maps that to the observed 409 message.

The 11.2% coverage was not the direct rejection condition: this fixture is 2,340 characters, and the dossier quality gate only marks low coverage as degraded for stories over 5,000 characters. The generation response reported `degraded=false`; the RAG spoiler-anchor check then rejected it separately.

## Hypothesis check

1. **Truth reveal scenes lack matched source anchors — confirmed.** Exact trace replay reproduces `hasUsableSpoilerMetadata=false`; only one of three truth reveals has valid offsets.
2. **Scene IDs/names fail to resolve — ruled out for the captured dossier.** All three reveal references resolve to a dossier scene; two resolved scenes simply lack source anchors.
3. **Dossier/gaps loading threw — not needed to explain this response.** The exact captured content deterministically fails the pure validator. The runtime helper does catch load/validation exceptions and returns the same message, so a simultaneous I/O problem cannot be excluded from the old run because the temporary DB/files were deleted and the catch is silent.
4. **Wrong workflow selected — the request did select the RAG path by omission/default.** This matches the test's stated RAG start-gate journey. If the intended product flow was dossier mode, the caller must explicitly request that workflow; changing workflows would be a different start policy, not a repair for invalid RAG spoiler metadata.

## Code path

`POST /api/rooms/solo` calls `createSoloRoom`, which calls `checkStartGate`. With the omitted workflow, the gate selects RAG, confirms the story is indexed and the dossier is present/not degraded, then calls `hasUsableSpoilerMetadata`. That last check fails because not every truth has a valid reveal anchor. The server returns the conflict before creating a playing room.

No tracked application code was changed for this diagnosis. The replay script and this report are local test artifacts.
