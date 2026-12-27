/**
 * Google Gemini 适配器（generateContent / streamGenerateContent）— 迁移自
 * `services/aiService.ts` doGoogle（原始 aiHandlers.cjs doGoogle）。
 * 协议私有转换：system → systemInstruction；函数调用 ↔ functionCall；
 * `_thoughtSignature` 双向透传（request passthrough + response capture，
 * 恢复原始 aiHandlers.cjs 行为）。
 */
import type { AIProviderConfig } from '../../../../shared/constants/providers.js'
import { BadRequestError } from '../../utils/errors.js'
import { safeOutboundFetch } from '../../utils/safeOutboundFetch.js'
import { pairToolBatch, parseObjectArgs, readSseData, toolCallId } from './toolCalls.js'
import type { ChatMessage, ChatTool, LLMCallParams, LLMResult, ToolCallResult } from './types.js'

interface GeminiPart {
  text?: string
  functionCall?: { id?: string; name?: string; args?: unknown }
  thoughtSignature?: unknown
}

function toGeminiToolCall(part: GeminiPart): ToolCallResult {
  const fc = part.functionCall!
  const tc: ToolCallResult = {
    id: toolCallId(fc.id),
    name: fc.name ?? '',
    arguments: JSON.stringify(parseObjectArgs(fc.args)),
  }
  if (part.thoughtSignature) tc._thoughtSignature = String(part.thoughtSignature)
  return tc
}

function toGeminiTools(openaiTools?: ChatTool[]): unknown[] | null {
  if (!openaiTools?.length) return null

  function toGeminiSchema(schema: Record<string, unknown>): Record<string, unknown> {
    const t = (String(schema?.type ?? 'string')).toLowerCase()
    const base: Record<string, unknown> = {
      type: t === 'object' ? 'OBJECT' : t === 'array' ? 'ARRAY' : t === 'integer' ? 'INTEGER' : t === 'number' ? 'NUMBER' : t === 'boolean' ? 'BOOLEAN' : 'STRING',
      description: String(schema?.description ?? ''),
    }

    if (t === 'array') {
      const itemSchema = (schema?.items as Record<string, unknown>) ?? { type: 'string' }
      base.items = toGeminiSchema(itemSchema)
      return base
    }

    if (t === 'object') {
      const props = (schema?.properties as Record<string, Record<string, unknown>>) ?? {}
      const required = (schema?.required as string[]) ?? []
      const out: Record<string, unknown> = { ...base, properties: {}, required }
      for (const [k, v] of Object.entries(props)) {
        ;(out.properties as Record<string, unknown>)[k] = toGeminiSchema(v)
      }
      return out
    }

    if (Array.isArray(schema?.enum)) {
      base.enum = schema.enum
    }

    return base
  }

  interface GeminiToolDeclaration {
    name: string
    description: string
    parameters: Record<string, unknown>
  }
  const declarations = openaiTools
    .map((t) => {
      const fn = t.function
      if (!fn) return null
      const params = (fn.parameters ?? { type: 'object', properties: {}, required: [] }) as Record<string, unknown>
      const geminiParams = toGeminiSchema(params)
      return {
        name: fn.name,
        description: fn.description ?? '',
        parameters: geminiParams,
      }
    })
    .filter((x): x is GeminiToolDeclaration => x !== null)
  return declarations.length ? [{ functionDeclarations: declarations }] : null
}

export async function googleAdapter(config: AIProviderConfig, params: LLMCallParams): Promise<LLMResult> {
  const { messages, tools, onChunk, temperature, maxTokens, stream } = params
  const apiKey = config.apiKey
  if (!apiKey) throw new BadRequestError('Google API 需要 API Key')
  let model = (config.model || '').trim()
  if (!model) throw new BadRequestError('请先在设置中选择或输入模型名称')
  model = model.replace(/^models\//, '')

  const baseURL = (config.baseUrl || 'https://generativelanguage.googleapis.com').replace(/\/$/, '')

  const systemTexts = messages.filter((m) => m.role === 'system' && m.content).map((m) => m.content)
  const other = messages.filter((m) => m.role !== 'system')
  const contents: { role: string; parts: Record<string, unknown>[] }[] = []
  for (let i = 0; i < other.length; i++) {
    const m = other[i]
    if (m.role === 'assistant' && m.tool_calls?.length) {
      const modelParts: Record<string, unknown>[] = []
      if (m.content) modelParts.push({ text: m.content })
      for (const tc of m.tool_calls) {
        const partObj: Record<string, unknown> = {
          functionCall: {
            name: tc.function?.name ?? '',
            args: parseObjectArgs(tc.function?.arguments),
          },
        }
        if (tc._thoughtSignature) partObj.thoughtSignature = tc._thoughtSignature
        modelParts.push(partObj)
      }
      contents.push({ role: 'model', parts: modelParts })

      const toolMsgs: ChatMessage[] = []
      while (i + 1 < other.length && other[i + 1].role === 'tool') {
        toolMsgs.push(other[++i])
      }
      if (toolMsgs.length > 0) {
        const { results } = pairToolBatch(m.tool_calls, toolMsgs)
        const ordered = results
          .map((pair, idx) => ({ pair, msg: toolMsgs[idx] }))
          .filter((entry) => entry.pair.callIndex >= 0)
          .sort((a, b) => a.pair.callIndex - b.pair.callIndex)
        const extras = results
          .map((pair, idx) => ({ pair, msg: toolMsgs[idx] }))
          .filter((entry) => entry.pair.callIndex < 0)
        const responseParts = [...ordered, ...extras].map(({ pair, msg }) => ({
          functionResponse: {
            name: pair.name || 'unknown',
            response: { content: typeof msg.content === 'string' ? msg.content : JSON.stringify(msg.content ?? '') },
          },
        }))
        contents.push({ role: 'user', parts: responseParts })
      }
    } else if (m.role === 'tool') {
      contents.push({
        role: 'user',
        parts: [
          {
            functionResponse: {
              name: 'unknown',
              response: { content: typeof m.content === 'string' ? m.content : JSON.stringify(m.content ?? '') },
            },
          },
        ],
      })
    } else if (m.role === 'user') {
      contents.push({ role: 'user', parts: [{ text: m.content ?? '' }] })
    } else if (m.role === 'assistant' && m.content) {
      contents.push({ role: 'model', parts: [{ text: m.content }] })
    }
  }

  const body: Record<string, unknown> = {
    contents,
    generationConfig: {
      temperature: temperature ?? 0.7,
      maxOutputTokens: maxTokens ?? 2048,
    },
  }
  if (systemTexts.length > 0) {
    body.systemInstruction = { parts: [{ text: systemTexts.join('\n\n') }] }
  }
  const geminiTools = toGeminiTools(tools)
  if (geminiTools) body.tools = geminiTools

  const endpoint = stream ? 'streamGenerateContent' : 'generateContent'
  const altParam = stream ? '&alt=sse' : ''
  const url = `${baseURL}/v1beta/models/${model}:${endpoint}?key=${apiKey}${altParam}`

  const res = await safeOutboundFetch(url, {
    method: 'POST',
    ...(params.signal ? { signal: params.signal } : {}),
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  })

  if (!res.ok) {
    if (params.signal && (res.status === 429 || res.status === 503)) {
      await res.body?.cancel().catch(() => {})
      throw Object.assign(new Error('Provider temporarily unavailable'), { status: res.status, headers: res.headers })
    }
    const text = await res.text()
    const msg = res.status === 404
      ? `Google: 404 模型不存在或已下线 (当前: ${model})`
      : `Google: ${res.status} ${text}`
    throw new Error(msg)
  }

  if (stream) {
    const chunks: string[] = []
    let fullText = ''
    const geminiToolCalls: ToolCallResult[] = []
    if (!res.body) return { stream: true, chunks, content: fullText }
    for await (const raw of readSseData(res.body)) {
      let obj: { candidates?: { content?: { parts?: GeminiPart[] } | { parts?: GeminiPart[] }[] }[] }
      try {
        obj = JSON.parse(raw)
      } catch {
        continue
      }
      const content = obj.candidates?.[0]?.content
      const contentObj = Array.isArray(content) ? content[0] : content
      for (const part of contentObj?.parts ?? []) {
        if (part.text) {
          fullText += part.text
          chunks.push(part.text)
          if (onChunk) onChunk(part.text)
        }
        if (part.functionCall) {
          geminiToolCalls.push(toGeminiToolCall(part))
        }
      }
    }
    return {
      stream: true,
      chunks,
      content: fullText,
      toolCalls: geminiToolCalls.length > 0 ? geminiToolCalls : undefined,
    }
  }

  const data = (await res.json()) as {
    candidates?: { content?: { parts?: GeminiPart[] } | { parts?: GeminiPart[] }[] }[]
  }
  const content = data.candidates?.[0]?.content
  const contentObj = Array.isArray(content) ? content[0] : content
  const parts = contentObj?.parts ?? []
  let text = ''
  const geminiToolCalls: ToolCallResult[] = []
  for (const part of parts) {
    if (part.text) text += part.text
    if (part.functionCall) {
      geminiToolCalls.push(toGeminiToolCall(part))
    }
  }
  return {
    stream: false,
    content: text,
    toolCalls: geminiToolCalls.length > 0 ? geminiToolCalls : undefined,
  }
}
