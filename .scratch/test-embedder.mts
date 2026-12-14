process.env.MODELS_DIR = process.env.MODELS_DIR || 'server/data/models'
const { createBuiltinEmbedder } = await import('../server/src/rag/embedding.ts')
const t0 = Date.now()
const embed = await createBuiltinEmbedder()
console.log('embedder created:', typeof embed, `${Date.now()-t0}ms`)
if (embed) {
  const v = await embed('祭坛上刻着三颗眼状纹样')
  console.log('vector len', Array.isArray(v) ? v.length : 'N/A', 'first3', Array.isArray(v) ? v.slice(0,3) : v, `total ${Date.now()-t0}ms`)
}
