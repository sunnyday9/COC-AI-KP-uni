import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const here = path.dirname(fileURLToPath(import.meta.url))
const root = path.resolve(here, '../../../../')
const artifact = path.resolve(here, '..')
const [{ parseDossierJson, resolveRefs }, { mergeDossierParts }, { normalizeText }] = await Promise.all([
  import(pathToFileURL(path.join(root, 'server/src/rag/dossier/schema.ts')).href),
  import(pathToFileURL(path.join(root, 'server/src/rag/dossier/prompts.ts')).href),
  import(pathToFileURL(path.join(root, 'server/src/rag/dossier/coverageGaps.ts')).href),
])
const rows = fs.readFileSync(path.join(artifact, 'traces/room-http.jsonl'), 'utf8').trim().split('\n').map(JSON.parse)
const provider = rows.find((row) => row.processRole === 'server' && row.request?.url?.includes('/chat/completions'))
const raw = provider?.response?.body?.choices?.[0]?.message?.content
const parsed = parseDossierJson(typeof raw === 'string' ? raw : '')
if (!parsed) throw new Error('Captured dossier response did not parse')
const dossier = resolveRefs(mergeDossierParts([parsed]))
const source = normalizeText(fs.readFileSync(path.join(root, 'test-agent/fixtures/black-campus.txt'), 'utf8'))
const truths = dossier.truths ?? []
const results = truths.map((truth, index) => {
  const scene = dossier.scenes.find((item) => item.id === truth.revealScene || item.name === truth.revealScene)
  const text = normalizeText(scene?.sceneText ?? '')
  const uniqueWindows = {}
  for (const width of [40, 32, 24, 20, 16]) {
    let unique = 0
    for (let start = 0; start + width <= text.length; start += Math.max(1, Math.floor(width / 4))) {
      const candidate = text.slice(start, start + width)
      const first = source.indexOf(candidate)
      if (first >= 0 && source.indexOf(candidate, first + 1) < 0) unique++
    }
    uniqueWindows[String(width)] = unique
  }
  return {
    truthIndex: index + 1,
    sceneIndex: scene ? dossier.scenes.indexOf(scene) + 1 : null,
    normalizedSceneTextChars: text.length,
    wholeSceneTextExactAndUnique: text.length > 0 && source.includes(text) && source.indexOf(text) === source.lastIndexOf(text),
    sampledUniqueWindows: uniqueWindows,
  }
})
console.log(JSON.stringify(results, null, 2))
