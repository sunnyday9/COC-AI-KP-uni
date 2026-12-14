import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { safeOutboundFetch } from '../../../../server/src/utils/safeOutboundFetch.ts'

const scriptDir = path.dirname(fileURLToPath(import.meta.url))
const root = path.resolve(scriptDir, '../../../../')
const config = JSON.parse(fs.readFileSync(path.resolve(root, '..', 'appdata', '.zcode', 'v2', 'config.json'), 'utf8'))
const provider = Object.values(config.provider ?? {}).find((p) => {
  try { return new URL(p?.options?.baseURL ?? p?.options?.baseUrl ?? '').hostname === 'api.commandcode.ai' && Boolean(p?.options?.apiKey) }
  catch { return false }
})
if (!provider) throw new Error('Configured provider missing')
const options = provider.options
const baseUrl = String(options.baseURL ?? options.baseUrl).replace(/\/+$/, '').replace(/\/chat\/completions$/i, '')
const url = baseUrl.endsWith('/v1') ? `${baseUrl}/models` : `${baseUrl}/v1/models`
try {
  const response = await safeOutboundFetch(url, { headers: { Authorization: `Bearer ${options.apiKey}` } })
  const body = await response.json().catch(() => ({}))
  const ids = Array.isArray(body?.data) ? body.data.map((item) => item?.id).filter(Boolean) : []
  console.log(JSON.stringify({ status: response.status, count: ids.length, targetListed: ids.includes('deepseek/deepseek-v4.1-flash') }, null, 2))
} catch (error) {
  console.log(JSON.stringify({ failed: true, errorName: error?.name ?? 'Error', errorMessage: String(error?.message ?? error).slice(0, 600), errorCode: error?.cause?.code ?? null }, null, 2))
}
