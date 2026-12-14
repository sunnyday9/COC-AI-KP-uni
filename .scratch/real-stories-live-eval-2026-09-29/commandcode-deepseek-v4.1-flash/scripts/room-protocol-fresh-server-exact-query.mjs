import fs from "node:fs"
import { api, cleanup, getLlmConfig, registerUser, saveAiSettings, startServices } from "../../../../test-agent/lib/common.mjs"
const root = process.env.KP_ARTIFACT_ROOT
const rows = fs.readFileSync(process.env.KP_REPLAY_TRACE, "utf8").trim().split(/\r?\n/).map(line => JSON.parse(line))
const row = rows.find(value => value.processRole === "server" && value.error && value.request.body?.max_tokens === 200)
if (!row) throw new Error("No failed 200-token server request found in trace")
const llm = getLlmConfig()
let tempRoot
try {
  const started = await startServices(3288, 5298, { web: false })
  tempRoot = started.tmpRoot
  const token = await registerUser(started.apiBase, "freshq_" + Date.now(), "KP-Eval-Session-20260929!")
  await saveAiSettings(started.apiBase, llm, token)
  const result = await api(started.apiBase, "POST", "/api/ai/chat", {
    messages: row.request.body.messages,
    temperature: row.request.body.temperature,
    maxTokens: row.request.body.max_tokens
  }, token)
  const report = {
    endpointHost: new URL(llm.baseUrl).hostname,
    model: llm.model,
    status: result.status,
    contentChars: result.json?.content?.length ?? null,
    error: result.json?.error ?? null
  }
  fs.writeFileSync(process.env.KP_REPORT_PATH, JSON.stringify(report, null, 2) + "\n")
  console.log(JSON.stringify(report))
} catch (error) {
  const report = { failure: error?.message ?? "probe failed" }
  fs.writeFileSync(process.env.KP_REPORT_PATH, JSON.stringify(report, null, 2) + "\n")
  process.exitCode = 1
} finally {
  cleanup()
  if (tempRoot) { try { fs.rmSync(tempRoot, { recursive: true, force: true }) } catch {} }
}