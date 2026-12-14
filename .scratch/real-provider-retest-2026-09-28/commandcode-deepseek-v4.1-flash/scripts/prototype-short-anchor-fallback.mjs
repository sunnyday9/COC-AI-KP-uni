import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const here = path.dirname(fileURLToPath(import.meta.url))
const root = path.resolve(here, '../../../../')
const artifact = path.resolve(here, '..')
const [{ parseDossierJson, resolveRefs }, { mergeDossierParts }, { computeCoverageGaps, normalizeText }, { hasUsableSpoilerMetadata }] = await Promise.all([
  import(pathToFileURL(path.join(root, 'server/src/rag/dossier/schema.ts')).href),
  import(pathToFileURL(path.join(root, 'server/src/rag/dossier/prompts.ts')).href),
  import(pathToFileURL(path.join(root, 'server/src/rag/dossier/coverageGaps.ts')).href),
  import(pathToFileURL(path.join(root, 'server/src/rag/supplementAssembly.ts')).href),
])
const rows = fs.readFileSync(path.join(artifact, 'traces/room-http.jsonl'), 'utf8').trim().split('\n').map(JSON.parse)
const rawContent = rows.find((row) => row.processRole === 'server' && row.request?.url?.includes('/chat/completions'))?.response?.body?.choices?.[0]?.message?.content
const parsed = parseDossierJson(typeof rawContent === 'string' ? rawContent : '')
if (!parsed) throw new Error('Captured dossier response did not parse')
const dossier = resolveRefs(mergeDossierParts([parsed]))
const sourceText = fs.readFileSync(path.join(root, 'test-agent/fixtures/black-campus.txt'), 'utf8')
const source = normalizeText(sourceText)
const gaps = computeCoverageGaps(sourceText, dossier.scenes)
const simulated = structuredClone(gaps)
const acceptedShortQuotes = []
function rawOffsetForNormalizedIndex(raw, targetIndex) {
  let normalizedIndex = 0
  for (let rawIndex = 0; rawIndex < raw.length; rawIndex++) {
    if (/\s/.test(raw[rawIndex])) continue
    if (normalizedIndex === targetIndex) return rawIndex
    normalizedIndex++
  }
  return -1
}
function occurrenceCount(text, needle) {
  let count = 0; let from = 0
  while ((from = text.indexOf(needle, from)) >= 0) { count++; from += needle.length }
  return count
}
for (const scene of dossier.scenes) {
  const quote = normalizeText(scene.sceneText ?? '')
  const anchor = simulated.sceneAnchors.find((entry) => entry.id === scene.id || entry.name === scene.name)
  if (anchor?.matched || quote.length < 24 || quote.length >= 40) continue
  const first = source.indexOf(quote)
  if (first < 0 || occurrenceCount(source, quote) !== 1) continue
  const rawStart = rawOffsetForNormalizedIndex(sourceText, first)
  if (rawStart < 0) continue
  anchor.matched = true
  anchor.starts = [rawStart]
  acceptedShortQuotes.push({ sceneIndex: dossier.scenes.indexOf(scene) + 1, normalizedChars: quote.length })
}
const ambiguousSource = `${sourceText}\n${sourceText}`
const shortQuotes = dossier.scenes.map((scene) => normalizeText(scene.sceneText ?? ''))
  .filter((quote) => quote.length >= 24 && quote.length < 40)
const ambiguousNormalizedSource = normalizeText(ambiguousSource)
const ambiguousAccepted = shortQuotes.filter((quote) => occurrenceCount(ambiguousNormalizedSource, quote) === 1).length
console.log(JSON.stringify({
  currentValidatorPasses: hasUsableSpoilerMetadata(gaps, dossier),
  simulatedUniqueShortQuotesAccepted: acceptedShortQuotes,
  validatorPassesAfterProposedFallback: hasUsableSpoilerMetadata(simulated, dossier),
  ambiguousQuotesRejectedByUniquenessRule: shortQuotes.length - ambiguousAccepted,
}, null, 2))
