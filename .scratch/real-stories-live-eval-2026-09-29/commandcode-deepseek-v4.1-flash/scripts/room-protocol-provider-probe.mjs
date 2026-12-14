import OpenAI from 'openai'
import { safeOutboundFetch } from '../../../../server/src/utils/safeOutboundFetch.ts'
import { getLlmConfig } from '../../../../test-agent/lib/common.mjs'
const llm = getLlmConfig()
console.log('Direct SDK probe', new URL(llm.baseUrl).host, llm.model)
const client = new OpenAI({ baseURL: llm.baseUrl, apiKey: llm.apiKey, fetch: safeOutboundFetch })
try {
  const r = await client.chat.completions.create({ model: llm.model, messages: [{ role: 'user', content: 'Answer exactly OK.' }], max_tokens: 256, temperature: 0 })
  console.log(JSON.stringify({ status: 'success', model: r.model, finishReason: r.choices?.[0]?.finish_reason, contentLength: r.choices?.[0]?.message?.content?.length ?? 0 }))
} catch (error) {
  console.error('SDK_PROBE_ERROR', error?.message, error?.cause?.code, error?.cause?.message, error?.stack)
  process.exitCode = 1
}
