import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { api, cleanup, getLlmConfig, registerUser, saveAiSettings, startServices } from '../../../../test-agent/lib/common.mjs'
process.env.MOCK_AI = '0'
const llm = getLlmConfig()
let tempRoot
try {
  const started = await startServices(3277, 5297, { web: false })
  tempRoot = started.tmpRoot
  const token = await registerUser(started.apiBase, 'llm_probe_' + Date.now(), 'KP-Eval-Session-20260929!')
  await saveAiSettings(started.apiBase, llm, token)
  const result = await api(started.apiBase, 'POST', '/api/ai/chat', { messages: [{ role: 'user', content: '请只回复 OK。' }], temperature: 0, maxTokens: 16384 }, token)
  console.log(JSON.stringify({ status: result.status, content: result.json?.content, responseError: result.json?.error }, null, 2))
} catch (error) {
  console.error('SERVER_CHAT_PROBE_FAILURE', error?.message ?? String(error))
  process.exitCode = 1
} finally {
  cleanup()
  if (tempRoot) { try { fs.rmSync(tempRoot, { recursive: true, force: true }) } catch { /* best effort */ } }
}
