process.env.MODELS_DIR = process.env.MODELS_DIR || 'server/data/models'
const { rerank, RERANK_MODEL_ID } = await import('../server/src/rag/reranker.ts')
const t0 = Date.now()
const query = '祭坛上刻着什么样的纹样？'
const passages = [
  '钟楼地下室的门被木板钉死，墙上有六道抓痕。',
  '祭坛边缘的石座上刻着三颗眼状纹样，香炉里积着黑色的灰。',
  '旅馆前台的登记簿上有三个名字被划掉了。',
]
console.log('model:', RERANK_MODEL_ID, '| 加载并打分中…')
const res = await rerank(query, passages)
console.log('耗时', ((Date.now() - t0) / 1000).toFixed(1) + 's')
console.log('ok', res.ok, 'error', res.error, 'source', res.source)
if (res.ranked) {
  for (const r of res.ranked) console.log(`  #${r.index} score=${r.score.toFixed(4)} "${passages[r.index].slice(0, 28)}"`)
  console.log('排序正确（相关段第一）:', res.ranked[0]?.index === 1)
  console.log('分数非全等（sigmoid 生效，非 softmax 静默 1.0）:', new Set(res.ranked.map((r) => r.score)).size > 1)
}
