import fs from "node:fs"
import OpenAI from "openai"
import { safeOutboundFetch } from "../../../../server/src/utils/safeOutboundFetch.ts"
import { getLlmConfig } from "../../../../test-agent/lib/common.mjs"
const tracePath = process.env.KP_REPLAY_TRACE
const rows = fs.readFileSync(tracePath, "utf8").trim().split(/\r?\n/).map(line => JSON.parse(line))
const row = rows.find(value => value.processRole === "server" && value.error && value.request.body?.max_tokens === 200)
if (!row) throw new Error("No failed 200-token server request found in trace")
const llm = getLlmConfig()
const client = new OpenAI({ baseURL: llm.baseUrl, apiKey: llm.apiKey, maxRetries: 0, fetch: safeOutboundFetch })
try {
  const result = await client.chat.completions.create(row.request.body)
  console.log(JSON.stringify({
    ok: true,
    endpointHost: new URL(llm.baseUrl).hostname,
    model: result.model,
    finishReason: result.choices?.[0]?.finish_reason ?? null,
    contentChars: result.choices?.[0]?.message?.content?.length ?? 0,
    toolCalls: result.choices?.[0]?.message?.tool_calls?.length ?? 0
  }))
} catch (error) {
  console.log(JSON.stringify({
    ok: false,
    endpointHost: new URL(llm.baseUrl).hostname,
    error: error?.message ?? "request failed",
    code: error?.cause?.code ?? error?.code ?? null,
    cause: error?.cause?.message ?? null
  }))
  process.exitCode = 1
}