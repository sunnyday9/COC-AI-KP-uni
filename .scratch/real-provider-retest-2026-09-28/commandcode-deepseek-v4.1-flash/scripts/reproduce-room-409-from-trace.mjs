import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const here = path.dirname(fileURLToPath(import.meta.url))
const root = path.resolve(here, '../../../../')
const artifact = path.resolve(here, '..')
const [
  { parseDossierJson, resolveRefs, assessDossier },
  { mergeDossierParts },
  { computeCoverageGaps, normalizeText },
  { hasUsableSpoilerMetadata },
  { findScene },
] = await Promise.all([
  import(pathToFileURL(path.join(root, 'server/src/rag/dossier/schema.ts')).href),
  import(pathToFileURL(path.join(root, 'server/src/rag/dossier/prompts.ts')).href),
  import(pathToFileURL(path.join(root, 'server/src/rag/dossier/coverageGaps.ts')).href),
  import(pathToFileURL(path.join(root, 'server/src/rag/supplementAssembly.ts')).href),
  import(pathToFileURL(path.join(root, 'server/src/rag/dossier/sceneLookup.ts')).href),
])

const traceRows = fs.readFileSync(path.join(artifact, 'traces/room-http.jsonl'), 'utf8')
  .trim().split('\n').map((line) => JSON.parse(line))
const providerRow = traceRows.find((row) => row.processRole === 'server'
  && row.request?.url?.includes('/chat/completions') && row.response?.status === 200)
const createRow = traceRows.find((row) => row.request?.url?.endsWith('/api/rooms/solo'))
if (!providerRow || !createRow) throw new Error('Captured provider completion or solo-create request missing')

const content = providerRow.response.body.choices?.[0]?.message?.content
const parsed = parseDossierJson(typeof content === 'string' ? content : '')
if (!parsed) throw new Error('Captured model response no longer parses as a dossier')
const dossier = resolveRefs(mergeDossierParts([parsed]))
const story = fs.readFileSync(path.join(root, 'test-agent/fixtures/black-campus.txt'), 'utf8')
const gaps = computeCoverageGaps(story, dossier.scenes)
const truths = dossier.truths ?? []
const truthAnchorResults = truths.map((truth, index) => {
  const target = String(truth.revealScene ?? '').trim()
  const scene = findScene(dossier, target)
  const sceneIndex = scene ? dossier.scenes.indexOf(scene) + 1 : null
  const candidates = new Set([target.toLowerCase(), scene?.name.toLowerCase(), scene?.id.toLowerCase()].filter(Boolean))
  const anchor = gaps.sceneAnchors.find((item) => candidates.has(String(item.id ?? '').toLowerCase())
    || candidates.has(String(item.name ?? '').toLowerCase()))
  const validStarts = (anchor?.starts ?? []).filter((start) => Number.isFinite(start) && start >= 0 && start < gaps.storyChars)
  return { truthIndex: index + 1, sceneIndex, normalizedSceneTextChars: scene ? normalizeText(scene.sceneText ?? '').length : 0, sceneResolved: Boolean(scene), sourceAnchorMatched: Boolean(anchor?.matched), validSourceOffsets: validStarts.length > 0 }
})
const quality = assessDossier(dossier, story.length)
const usable = hasUsableSpoilerMetadata(gaps, dossier)
const workflow = createRow.request.body?.workflow ?? 'rag (default)'
const output = {
  capturedSoloCreateStatus: createRow.response.status,
  capturedErrorMatchesAnchorGate: createRow.response.body?.error === '该剧本缺少可用的剧透保护锚点，请先重新生成档案并完成索引后再开局',
  workflowRequested: createRow.request.body?.workflow ?? null,
  workflowEffectiveByDefault: workflow,
  storyChars: story.length,
  sceneCount: dossier.scenes.length,
  scenesWithMatchedSourceAnchor: gaps.sceneAnchors.filter((anchor) => anchor.matched && (anchor.starts?.length ?? 0) > 0).length,
  totalAnchors: gaps.sceneAnchors.length,
  sceneAnchorChecks: dossier.scenes.map((scene, index) => ({ sceneIndex: index + 1, normalizedSceneTextChars: normalizeText(scene.sceneText ?? '').length, sourceAnchorMatched: gaps.sceneAnchors[index]?.matched ?? false })),
  truthCount: truths.length,
  truthsWithUsableSourceAnchor: truthAnchorResults.filter((result) => result.sceneResolved && result.sourceAnchorMatched && result.validSourceOffsets).length,
  truthAnchorChecks: truthAnchorResults,
  computedGapPct: gaps.gapPct,
  computedCoveragePct: quality.coveragePct,
  dossierDegraded: quality.degraded,
  hasUsableSpoilerMetadata: usable,
}
console.log(JSON.stringify(output, null, 2))
if (!output.capturedErrorMatchesAnchorGate || usable || output.truthsWithUsableSourceAnchor !== 1) process.exitCode = 1
