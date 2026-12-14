import fs from "node:fs"
import { api, getLlmConfig, registerUser, saveAiSettings } from "../../../../test-agent/lib/common.mjs"
const root = process.env.KP_ARTIFACT_ROOT
const tracePath = process.env.KP_REPLAY_TRACE
const rows = fs.readFileSync(tracePath, "utf8").trim().split(/\r?\n/).map(line => JSON.parse(line))
const row = rows.find(value => value.processRole === "server" && value.error && value.request.body?.max_tokens === 200)
if (!row) throw new Error("No failed 200-token server request found in trace")
const apiBase = "http://localhost:3217"
const llm = getLlmConfig()
const token = await registerUser(apiBase, "live_same_server_" + Date.now(), "KP-Eval-Session-20260929!")
await saveAiSettings(apiBase, llm, token)
const startedAt = new Date().toISOString()
const result = await api(apiBase, "POST", "/api/ai/chat", {
  messages: row.request.body.messages,
  temperature: row.request.body.temperature,
  maxTokens: row.request.body.max_tokens
}, token)
const report = {
  startedAt,
  endpointHost: new URL(llm.baseUrl).hostname,
  model: llm.model,
  loginAndSettingsSaved: true,
  status: result.status,
  contentChars: result.json?.content?.length ?? null,
  error: result.json?.error ?? null
}
fs.writeFileSync(process.env.KP_REPORT_PATH, JSON.stringify(report, null, 2) + "\n")
console.log(JSON.stringify(report))