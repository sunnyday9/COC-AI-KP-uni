import fs from "node:fs"
import { api, cleanup, getLlmConfig, registerUser, saveAiSettings, startServices } from "../../../../test-agent/lib/common.mjs"
const rows = fs.readFileSync(process.env.KP_REPLAY_TRACE, "utf8").trim().split(/\r?\n/).map(line => JSON.parse(line))
const row = rows.find(value => value.processRole === "server" && value.error && value.request.body?.max_tokens === 200)
if (!row) throw new Error("No failed 200-token server request found in trace")
const llm = getLlmConfig()
let tempRoot
const results = []
try {
  const started = await startServices(3291, 5299, { web: false })
  tempRoot = started.tmpRoot
  const token = await registerUser(started.apiBase, "repeatq_" + Date.now(), "KP-Eval-Session-20260929!")
  await saveAiSettings(started.apiBase, llm, token)
  for (let i=1;i<=4;i++) {
    const result = await api(started.apiBase, "POST", "/api/ai/chat", {
      messages: row.request.body.messages,
      temperature: row.request.body.temperature,
      maxTokens: row.request.body.max_tokens
    }, token)
    results.push({ attempt:i,status:result.status,contentChars:result.json?.content?.length ?? null,error:result.json?.error ?? null })
  }
  fs.writeFileSync(process.env.KP_REPORT_PATH, JSON.stringify({
    endpointHost:new URL(llm.baseUrl).hostname,model:llm.model,results
  },null,2)+"\n")
} catch (error) {
  fs.writeFileSync(process.env.KP_REPORT_PATH, JSON.stringify({results,failure:error?.message ?? "probe failed"},null,2)+"\n")
  process.exitCode=1
} finally {
  cleanup()
  if (tempRoot) { try { fs.rmSync(tempRoot,{recursive:true,force:true}) } catch {} }
}