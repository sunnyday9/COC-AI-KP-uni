import fs from "node:fs"
import path from "node:path"
import { api, cleanup, getLlmConfig, registerUser, ROOT, saveAiSettings, startServices } from "../../../../test-agent/lib/common.mjs"
const rows = fs.readFileSync(process.env.KP_REPLAY_TRACE, "utf8").trim().split(/\r?\n/).map(line => JSON.parse(line))
const row = rows.find(value => value.processRole === "server" && value.error && value.request.body?.max_tokens === 200)
if (!row) throw new Error("No failed 200-token server request found in trace")
const llm = getLlmConfig()
let tempRoot
try {
  const started = await startServices(3302, 5302, { web: false })
  tempRoot = started.tmpRoot
  const token = await registerUser(started.apiBase, "uploadq_" + Date.now(), "KP-Eval-Session-20260929!")
  await saveAiSettings(started.apiBase, llm, token)
  const storyDir = path.join(ROOT, "AI-COC-KP Story Document", "stories")
  const storyPath = path.join(storyDir, fs.readdirSync(storyDir).find(name => name.endsWith("20220810.pdf")))
  const form = new FormData()
  form.append("file", new Blob([fs.readFileSync(storyPath)]), path.basename(storyPath))
  const upload = await fetch(started.apiBase + "/api/stories/upload", {
    method: "POST",
    headers: { Authorization: "Bearer " + token },
    body: form,
    signal: AbortSignal.timeout(180000)
  })
  const uploadText = await upload.text()
  const result = await api(started.apiBase, "POST", "/api/ai/chat", {
    messages: row.request.body.messages,
    temperature: row.request.body.temperature,
    maxTokens: row.request.body.max_tokens
  }, token)
  fs.writeFileSync(process.env.KP_REPORT_PATH, JSON.stringify({
    endpointHost: new URL(llm.baseUrl).hostname,
    model: llm.model,
    uploadStatus: upload.status,
    uploadOk: upload.ok,
    chatStatus: result.status,
    contentChars: result.json?.content?.length ?? null,
    error: result.json?.error ?? null,
    uploadResponseChars: uploadText.length
  }, null, 2) + "\n")
} catch (error) {
  fs.writeFileSync(process.env.KP_REPORT_PATH, JSON.stringify({ failure: error?.message ?? "probe failed" }, null, 2) + "\n")
  process.exitCode = 1
} finally {
  cleanup()
  if (tempRoot) { try { fs.rmSync(tempRoot, { recursive: true, force: true }) } catch {} }
}