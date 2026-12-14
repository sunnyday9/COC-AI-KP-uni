import OpenAI from 'openai'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { COC_KP_TOOLS, COC_TOOL_NAMES } from '../../../../shared/tools/cocTools.js'
import { loadSamples, toolCoverage } from '../../../../training/eval/lib/runner.ts'
import { normalizeEndpointBaseUrl } from '../../../../training/eval/lib/client.ts'
import { buildTurnRequest } from '../../../../training/eval/lib/request.ts'
import { judgeSample } from '../../../../training/eval/lib/judge.ts'

const SCRIPT_DIR = path.dirname(fileURLToPath(import.meta.url))
const ARTIFACT_DIR = path.resolve(SCRIPT_DIR, '..')
const ROOT = path.resolve(SCRIPT_DIR, '../../../../')
const configPath = path.resolve(ROOT, '..', 'appdata', '.zcode', 'v2', 'config.json')
const config = JSON.parse(fs.readFileSync(configPath, 'utf8'))
const provider = Object.entries(config.provider ?? {}).find(([, p]) => {
  const base = p?.options?.baseURL ?? p?.options?.baseUrl ?? ''
  return new URL(base).hostname === 'api.commandcode.ai' && Boolean(p?.options?.apiKey)
})
if (!provider) throw new Error('Configured DeepSeek provider is missing')

const apiKey = provider[1].options.apiKey
const baseUrl = normalizeEndpointBaseUrl(provider[1].options.baseURL ?? provider[1].options.baseUrl)
const model = 'deepseek/deepseek-v4.1-flash'
const temperature = 0.7
const maxTokens = 2048
const timeoutMs = 120_000
const resume = process.argv.includes('--resume')
const concurrency = 1
const samplesPath = path.join(ROOT, 'training', 'eval', 'golden-samples.json')
const reportPath = path.join(ARTIFACT_DIR, 'reports', 'golden-eval.json')
const initialReportPath = path.join(ARTIFACT_DIR, 'reports', 'golden-eval-initial.json')
const initialTracePath = path.join(ARTIFACT_DIR, 'traces', 'golden-eval-initial-http.jsonl')
const tracePath = path.join(ARTIFACT_DIR, 'traces', resume ? 'golden-eval-resume-http.jsonl' : 'golden-eval-http.jsonl')
const casesPath = path.join(ARTIFACT_DIR, 'reports', 'golden-eval-cases.json')
const samples = loadSamples(samplesPath)
const samplesById = new Map(samples.map((sample) => [sample.id, sample]))
const previousReport = resume ? JSON.parse(fs.readFileSync(initialReportPath, 'utf8')) : null
const previousSuccessful = new Map()
if (resume) {
  for (const line of fs.readFileSync(initialTracePath, 'utf8').split(/\r?\n/)) {
    if (!line.trim()) continue
    const row = JSON.parse(line)
    const message = row.response?.status === 200 ? row.response?.body?.choices?.[0]?.message : null
    const sample = samplesById.get(row.sampleId)
    if (!sample || !message) continue
    previousSuccessful.set(sample.id, {
      ...judgeSample(sample, {
        content: message.content ?? '',
        toolCalls: (message.tool_calls ?? []).map((call, index) => ({
          id: call.id ?? `tc_${index}`,
          name: call.function?.name ?? '',
          arguments: call.function?.arguments?.trim() ? call.function.arguments : '{}',
        })),
      }),
      tools: sample.tools,
    })
  }
  if (!previousReport || previousSuccessful.size !== previousReport.judgedCount) {
    throw new Error(`Cannot resume: trace recovered ${previousSuccessful.size} of ${previousReport?.judgedCount ?? 0} judged cases`)
  }
}
fs.writeFileSync(tracePath, '')

function scrubString(value) {
  return String(value).split(apiKey).join('[REDACTED_API_KEY]').replace(/Bearer\s+[^\s"']+/gi, 'Bearer [REDACTED]')
}

function scrub(value, key = '') {
  if (/reasoning/i.test(key)) return '[REDACTED_PROVIDER_REASONING]'
  if (/api.?key|authorization|password|secret|access.?token|refresh.?token|^token$/i.test(key)) return '[REDACTED]'
  if (typeof value === 'string') return scrubString(value)
  if (Array.isArray(value)) return value.map((item) => scrub(item))
  if (value && typeof value === 'object') {
    return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, scrub(v, k)]))
  }
  return value
}

let requestIndex = 0
const usage = previousReport ? { ...previousReport.usage } : { promptTokens: 0, completionTokens: 0 }
const judged = previousReport ? [...previousSuccessful.values()] : []
const endpointErrors = []
const coverage = toolCoverage(samples)
const pendingSamples = resume
  ? samples.filter((sample) => previousReport.endpointErrors.some((error) => error.id === sample.id))
  : samples
let cursor = 0
const startedAt = Date.now()

function writeTrace(row) {
  fs.appendFileSync(tracePath, `${JSON.stringify(scrub({ at: new Date().toISOString(), ...row }))}\n`, 'utf8')
}

async function tracedFetch(sampleId, attempt) {
  return async (input, init = {}) => {
    const requestId = ++requestIndex
    const url = new URL(typeof input === 'string' ? input : input.url)
    let rawBody = init.body
    if (rawBody == null && input instanceof Request) {
      try { rawBody = await input.clone().text() } catch { rawBody = null }
    }
    let requestBody = rawBody
    if (typeof rawBody === 'string') {
      try { requestBody = JSON.parse(rawBody) } catch { requestBody = scrubString(rawBody.slice(0, 12000)) }
    } else if (rawBody != null) {
      requestBody = `[${rawBody.constructor?.name ?? 'non-text body'}]`
    }
    const request = { method: init.method ?? 'POST', url: `${url.origin}${url.pathname}`, body: requestBody }
    try {
      const response = await fetch(input, init)
      let responseBody = null
      try {
        const raw = await response.clone().text()
        if (raw.length <= 1_000_000) {
          try { responseBody = JSON.parse(raw) } catch { responseBody = scrubString(raw.slice(0, 12000)) }
        } else responseBody = `[response omitted: ${raw.length} characters]`
      } catch { responseBody = '[response body unavailable]' }
      writeTrace({ requestId, sampleId, attempt, request, response: { status: response.status, body: responseBody } })
      return response
    } catch (error) {
      writeTrace({ requestId, sampleId, attempt, request, error: { name: error?.name ?? 'Error', code: error?.cause?.code ?? null } })
      throw error
    }
  }
}

async function runSample(sample) {
  const messages = buildTurnRequest(sample)
  let lastError
  for (let attempt = 1; attempt <= 3; attempt += 1) {
    if (resume) await new Promise((resolve) => setTimeout(resolve, attempt === 1 ? 4000 : attempt === 2 ? 10000 : 20000))
    else if (attempt > 1) await new Promise((resolve) => setTimeout(resolve, attempt === 2 ? 1000 : 3000))
    const client = new OpenAI({
      baseURL: baseUrl,
      apiKey,
      timeout: timeoutMs,
      maxRetries: 0,
      fetch: await tracedFetch(sample.id, attempt),
    })
    try {
      const response = await client.chat.completions.create({
        model,
        messages,
        tools: COC_KP_TOOLS,
        tool_choice: 'auto',
        temperature,
        max_tokens: maxTokens,
      })
      const message = response.choices?.[0]?.message ?? {}
      const result = {
        content: message.content ?? '',
        toolCalls: (message.tool_calls ?? []).map((call, index) => ({
          id: call.id ?? `tc_${index}`,
          name: call.function?.name ?? '',
          arguments: call.function?.arguments?.trim() ? call.function.arguments : '{}',
        })),
      }
      usage.promptTokens += response.usage?.prompt_tokens ?? 0
      usage.completionTokens += response.usage?.completion_tokens ?? 0
      judged.push({ ...judgeSample(sample, result), tools: sample.tools })
      console.log(JSON.stringify({ event: 'case_complete', id: sample.id, judged: judged.length, total: samples.length }))
      return
    } catch (error) {
      lastError = error
      const status = error?.status
      if (typeof status === 'number' && status < 500 && status !== 429) break
    }
  }
  endpointErrors.push({ id: sample.id, message: scrubString(String(lastError?.message ?? lastError).slice(0, 300)) })
  console.log(JSON.stringify({ event: 'case_error', id: sample.id, judged: judged.length, errors: endpointErrors.length, total: samples.length }))
}

async function worker() {
  while (cursor < pendingSamples.length) {
    const sample = pendingSamples[cursor++]
    await runSample(sample)
  }
}

await Promise.all(Array.from({ length: concurrency }, worker))

const formatPass = judged.filter((item) => item.formatOk).length
const verdictPass = judged.filter((item) => item.verdictOk).length
const failureBreakdown = {}
for (const item of judged) if (item.category !== 'pass') failureBreakdown[item.category] = (failureBreakdown[item.category] ?? 0) + 1
const perTool = [...new Set(samples.flatMap((sample) => sample.tools))].map((tool) => {
  const cases = judged.filter((item) => item.tools.includes(tool))
  return {
    tool,
    samples: cases.length,
    formatPass: cases.filter((item) => item.formatOk).length,
    verdictPass: cases.filter((item) => item.verdictOk).length,
  }
}).sort((a, b) => a.tool.localeCompare(b.tool))
const report = {
  schemaVersion: 1,
  createdAt: new Date().toISOString(),
  endpoint: { baseUrl, model, temperature, maxTokens },
  sampleCount: samples.length,
  judgedCount: judged.length,
  formatRate: judged.length ? formatPass / judged.length : 0,
  verdictRate: judged.length ? verdictPass / judged.length : 0,
  failureBreakdown,
  failures: judged.filter((item) => item.category !== 'pass').map((item) => ({
    id: item.id, category: item.category, detail: item.detail, formatOk: item.formatOk, verdictOk: item.verdictOk,
  })),
  perTool,
  toolCoverage: coverage,
  endpointErrors,
  usage,
  durationMs: (previousReport?.durationMs ?? 0) + Date.now() - startedAt,
  traceFiles: (resume ? [initialTracePath, tracePath] : [tracePath]).map((item) => path.relative(ROOT, item).replaceAll('\\', '/')),
}
fs.writeFileSync(reportPath, JSON.stringify(report, null, 2) + '\n', 'utf8')
fs.writeFileSync(casesPath, JSON.stringify({
  createdAt: report.createdAt,
  model,
  cases: judged.map(({ id, category, formatOk, verdictOk, detail, tools }) => ({ id, category, formatOk, verdictOk, detail, tools })),
}, null, 2) + '\n', 'utf8')

const pct = (value) => `${(value * 100).toFixed(1)}%`
console.log(JSON.stringify({
  model,
  providerHost: new URL(baseUrl).host,
  concurrency,
  judged: `${report.judgedCount}/${report.sampleCount}`,
  endpointErrors: report.endpointErrors.length,
  formatRate: pct(report.formatRate),
  verdictRate: pct(report.verdictRate),
  failureBreakdown,
  tokens: usage,
  durationSeconds: Math.round(report.durationMs / 1000),
  uncoveredTools: coverage.filter((item) => !item.covered).map((item) => item.tool),
  reportPath: path.relative(ROOT, reportPath).replaceAll('\\', '/'),
  tracePath: path.relative(ROOT, tracePath).replaceAll('\\', '/'),
}, null, 2))
