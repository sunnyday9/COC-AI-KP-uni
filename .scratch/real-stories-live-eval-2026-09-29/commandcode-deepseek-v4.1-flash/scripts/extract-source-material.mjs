import fs from 'node:fs'
import path from 'node:path'
import { createHash } from 'node:crypto'
import { createRequire } from 'node:module'

const repo = 'F:/zcode-harness/AI-COC-KP'
const require = createRequire(import.meta.url)
const geometry = require(path.resolve(repo, 'node_modules/@napi-rs/canvas/geometry.js'))
globalThis.DOMMatrix ??= geometry.DOMMatrix
globalThis.DOMPoint ??= geometry.DOMPoint
globalThis.DOMRect ??= geometry.DOMRect
const { PDFParse } = await import('pdf-parse')
const out = 'F:/zcode-harness/AI-COC-KP/.scratch/real-stories-live-eval-2026-09-29/commandcode-deepseek-v4.1-flash/complete-real-story-evaluation-20260929/source-material'
const sources = [
  { key: 'cocoon-of-abyss', pdf: 'AI-COC-KP Story Document/stories/奈落之蛹_20220810.pdf' },
  { key: 'ignorance-happiness', pdf: 'AI-COC-KP Story Document/stories/无知的幸福_20231101.pdf' },
]
const manifest = []
for (const source of sources) {
  const bytes = fs.readFileSync(path.join(repo, source.pdf))
  const parser = new PDFParse({ data: bytes })
  const parsed = await parser.getText()
  await parser.destroy?.()
  const textPath = path.join(out, source.key + '-original-pdf.txt')
  fs.writeFileSync(textPath, parsed.text, 'utf8')
  manifest.push({
    key: source.key,
    originalPdf: source.pdf,
    sha256: createHash('sha256').update(bytes).digest('hex'),
    pdfBytes: bytes.length,
    extractedTextFile: path.basename(textPath),
    extractedCharacters: parsed.text.length,
    pageCount: parsed.total ?? parsed.numpages ?? null,
  })
}
fs.writeFileSync(path.join(out, 'source-extraction-manifest.json'), JSON.stringify(manifest, null, 2) + '\n', 'utf8')