# Recommended fix: accept safe short scene anchors

## Bug classification

Treat this as a false-negative anchor-generation bug. The fail-closed start gate is doing its job, but `computeCoverageGaps` cannot anchor a valid, short, exact scene excerpt because its scene-anchor sampler only searches 40-character windows.

The captured dossier's two failed truth excerpts are 31 and 34 normalized characters. A source probe found each complete excerpt exactly once in the 2,340-character fixture. A throwaway simulation that anchored unique short excerpts made `hasUsableSpoilerMetadata` pass; duplicating the source made all three short excerpts ambiguous and the uniqueness rule reject them.

## Recommendation

Keep `hasUsableSpoilerMetadata` requiring every truth reveal to be evaluable. Add a conservative short-excerpt fallback inside `computeCoverageGaps`' anchor builder:

1. Keep the existing 40-character sampled-window behavior for longer scene text.
2. For normalized scene text in a bounded short range (recommend starting with 24–39 characters), search for the **entire** normalized `sceneText` in normalized source text.
3. Accept a short anchor only if the entire excerpt appears exactly once. Map that normalized match back to its original source offset.
4. Leave absent or repeated matches as `matched=false`, preserving the existing fail-closed behavior for paraphrases and ambiguity.

This addresses the observed 31/34-character excerpts without weakening the spoiler rule or trusting model-supplied offsets. A future adjustment to the 24-character lower bound should be based on ambiguous-match tests and real dossier examples.

## Validation to add before implementation

- Regression fixture: the captured failure shape—three truth reveals, two unique exact excerpts of 31 and 34 characters, and one 72-character excerpt—should compute three usable anchors and allow the RAG start gate.
- Ambiguity test: repeat a short excerpt in the source; its anchor must remain unusable and the room must still be rejected.
- Paraphrase test: a short scene description that is not present verbatim must remain unusable.
- Preserve existing tests for missing sidecars, unresolved scenes, invalid offsets, and empty truth metadata; all should continue to fail closed.
- Route-level assertion: a rejected solo create must not persist a room; the corrected unique-short-anchor fixture must pass the same gate.

A local prototype on the captured response produced:

```text
current validator: false
unique short excerpts anchored by fallback: scenes 2, 3, 4
validator after fallback simulation: true
short excerpts rejected after duplicating source: 3
```

The third short scene is not a truth reveal, but anchoring it is safe under the same unique-exact-match rule. Only truth-referenced anchors affect this start gate.

## Error reporting and recovery

Also split the current generic failure into distinguishable internal reasons: missing dossier, missing/stale gaps, unresolved truth scene, no exact source match, ambiguous short match, and artifact-loading exception. Keep the client-facing response spoiler-safe, but log the reason and show the KP a useful instruction. In the captured case, re-indexing would not create the missing anchors; the gaps sidecar is computed during dossier generation. After deploying the fix, regenerate the dossier to recompute its sidecar. The existing 409 message's instruction to re-index is misleading for this specific failure.

## Avoid

Do not change the rule from “every truth needs an anchor” to “at least one truth has an anchor,” and do not let `matched=false` pass. Those changes would conceal the missing safety proof instead of fixing the anchor false negative.
