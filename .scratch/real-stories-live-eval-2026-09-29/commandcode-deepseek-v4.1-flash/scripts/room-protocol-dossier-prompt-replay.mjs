import fs from 'node:fs'
import { api, cleanup, getLlmConfig, registerUser, saveAiSettings, startServices } from '../../../../test-agent/lib/common.mjs'
process.env.MOCK_AI = '0'
const llm = getLlmConfig()
let tempRoot
try {
  const tracePath = new URL('../traces/attempt-2-provider-transport-http.jsonl', import.meta.url)
  const rows = fs.readFileSync(tracePath, 'utf8').trim().split(/\r?\n/).map(x => JSON.parse(x))
  const failed = rows.filter(x => x.processRole === 'server' && x.request?.url?.includes('api.commandcode.ai') && x.request?.body?.messages?.length).at(-1)
  if (!failed) throw new Error('No failed dossier prompt was retained')
  const started = await startServices(3217, 5197, { web: false })
  tempRoot = started.tmpRoot
  const token = await registerUser(started.apiBase, 'prompt_replay_' + Date.now(), 'KP-Eval-Session-20260929!')
  await saveAiSettings(started.apiBase, llm, token)
  const result = await api(started.apiBase, 'POST', '/api/ai/chat', { messages: failed.request.body.messages, temperature: 0, maxTokens: 16384 }, token)
  console.log(JSON.stringify({ status: result.status, promptCharacters: JSON.stringify(failed.request.body.messages).length, responseCharacters: result.json?.content?.length ?? 0, error: result.json?.error }, null, 2))
} catch (error) {
  console.error('PROMPT_REPLAY_FAILURE', error?.message ?? String(error))
  process.exitCode = 1
} finally {
  cleanup()
  if (tempRoot) { try { fs.rmSync(tempRoot, { recursive: true, force: true }) } catch { /* best effort */ } }
}
