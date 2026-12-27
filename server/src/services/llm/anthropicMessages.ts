import type { AIProviderConfig } from '../../../../shared/constants/providers.js'
import { BadRequestError } from '../../utils/errors.js'
import { safeOutboundFetch } from '../../utils/safeOutboundFetch.js'
import { normalizeJsonArgs, pairToolBatch, parseObjectArgs, readSseData, toolCallId } from './toolCalls.js'
import type { ChatMessage, ChatTool, LLMCallParams, LLMResult, ToolCallResult } from './types.js'

function toAnthropicTools(openaiTools?: ChatTool[]): unknown[] | undefined {
  if (!openaiTools?.length) return undefined
  interface AnthropicTool {
    name: string
    description: string
    input_schema: Record<string, unknown>
  }
  return openaiTools
    .map((t) => {
      const fn = t.function
      if (!fn) return null
      return {
        name: fn.name,
        description: fn.description ?? '',
        input_schema: fn.parameters ?? { type: 'object', properties: {} },
      }
    })
    .filter((x): x is AnthropicTool => x !== null)
}

function toAnthropicMessages(messages: ChatMessage[]): {
  system: string
  messages: unknown[]
} {
  const system: string[] = []
  const nonSystem: ChatMessage[] = []
  for (const m of messages) {
    if (m.role === 'system') system.push(m.content || '')
    else nonSystem.push(m)
  }

  const raw: { role: string; content: unknown }[] = []
  for (let i = 0; i < nonSystem.length; i++) {
    const m = nonSystem[i]
    if (m.role === 'user') {
      raw.push({ role: 'user', content: m.content || '' })
    } else if (m.role === 'assistant') {
      const blocks: unknown[] = []
      if (m.content) blocks.push({ type: 'text', text: m.content })
      const calls = m.tool_calls ?? []
      const toolMsgs: ChatMessage[] = []
      if (calls.length > 0) {
        while (i + 1 < nonSystem.length && nonSystem[i + 1].role === 'tool') {
          toolMsgs.push(nonSystem[++i])
        }
        const { resolved, results } = pairToolBatch(calls, toolMsgs)
        for (let j = 0; j < calls.length; j++) {
          blocks.push({
            type: 'tool_use',
            id: resolved[j].id,
            name: resolved[j].name,
            input: parseObjectArgs(calls[j].function?.arguments),
          })
        }
        if (blocks.length > 0) raw.push({ role: 'assistant', content: blocks })
        if (toolMsgs.length > 0) {
          raw.push({
            role: 'user',
            content: toolMsgs.map((tm, j) => ({
              type: 'tool_result',
              tool_use_id: results[j].id,
              content: tm.content || '',
            })),
          })
        }
      } else if (blocks.length > 0) {
        raw.push({ role: 'assistant', content: blocks })
      }
    } else if (m.role === 'tool') {
      const last = raw[raw.length - 1]
      const result = {
        type: 'tool_result',
        tool_use_id: toolCallId(m.tool_call_id),
        content: m.content || '',
      }
      if (last && last.role === 'user' && Array.isArray(last.content)) {
        ;(last.content as unknown[]).push(result)
      } else {
        raw.push({ role: 'user', content: [result] })
      }
    }
  }

  const msgs: { role: string; content: unknown }[] = []
  for (const m of raw) {
    const prev = msgs[msgs.length - 1]
    if (prev && prev.role === m.role) {
      const prevBlocks = Array.isArray(prev.content) ? prev.content : [{ type: 'text', text: prev.content || '' }]
      const curBlocks = Array.isArray(m.content) ? m.content : [{ type: 'text', text: m.content || '' }]
      prev.content = (prevBlocks as unknown[]).concat(curBlocks as unknown[])
    } else {
      msgs.push({ ...m })
    }
  }

  if (msgs.length > 0 && msgs[0].role !== 'user') {
    msgs.unshift({ role: 'user', content: '（继续）' })
  }

  return { system: system.join('\n\n'), messages: msgs }
}

export async function anthropicMessagesAdapter(
  config: AIProviderConfig,
  params: LLMCallParams,
): Promise<LLMResult> {
  const { messages, tools, onChunk, temperature, maxTokens, stream } = params
  const apiKey = config.apiKey
  if (!apiKey) throw new BadRequestError('Anthropic 需要 API Key')
  // 兼容两种 baseUrl 语义：`https://api.anthropic.com`（官方）与
  // `https://.../v1`（中转站常带 /v1）；统一拼到 /v1/messages。
  const baseURL = (config.baseUrl || 'https://api.anthropic.com').replace(/\/$/, '')
  const messagesUrl = baseURL.endsWith('/v1') ? `${baseURL}/messages` : `${baseURL}/v1/messages`

  const { system, messages: anthropicMsgs } = toAnthropicMessages(messages)
  const anthropicTools = toAnthropicTools(tools)

  const body: Record<string, unknown> = {
    model: config.model,
    messages: anthropicMsgs,
    max_tokens: maxTokens ?? 2048,
    temperature: temperature ?? 0.7,
    stream: !!stream,
  }
  if (system) body.system = system
  if (anthropicTools?.length) body.tools = anthropicTools

  const res = await safeOutboundFetch(messagesUrl, {
    method: 'POST',
    ...(params.signal ? { signal: params.signal } : {}),
    headers: {
      'Content-Type': 'application/json',
      'x-api-key': apiKey,
      'anthropic-version': '2023-06-01',
    },
    body: JSON.stringify(body),
  })

  if (!res.ok) {
    if (params.signal && (res.status === 429 || res.status === 503)) {
      await res.body?.cancel().catch(() => {})
      throw Object.assign(new Error('Provider temporarily unavailable'), { status: res.status, headers: res.headers })
    }
    const errText = await res.text()
    throw new Error(`Anthropic: ${res.status} ${errText}`)
  }

  if (stream) {
    const chunks: string[] = []
    let fullText = ''
    const toolBlocks: ToolCallResult[] = []
    const activeTools = new Map<number, { id: string; name: string; input: string }>()

    if (!res.body) return { stream: true, chunks, content: fullText }
    for await (const raw of readSseData(res.body)) {
      let evt: {
        type?: string
        index?: number
        content_block?: { type?: string; id?: string; name?: string }
        delta?: { type?: string; text?: string; partial_json?: string }
      }
      try {
        evt = JSON.parse(raw)
      } catch {
        continue
      }
      const idx = evt.index ?? 0

      if (evt.type === 'content_block_start') {
        const block = evt.content_block ?? {}
        if (block.type === 'tool_use') {
          activeTools.set(idx, {
            id: toolCallId(block.id),
            name: block.name || '',
            input: '',
          })
        }
      } else if (evt.type === 'content_block_delta') {
        const delta = evt.delta ?? {}
        if (delta.type === 'text_delta' && delta.text) {
          fullText += delta.text
          chunks.push(delta.text)
          if (onChunk) onChunk(delta.text)
        } else if (delta.type === 'input_json_delta' && delta.partial_json) {
          const active = activeTools.get(idx)
          if (active) active.input += delta.partial_json
        }
      } else if (evt.type === 'content_block_stop') {
        const active = activeTools.get(idx)
        activeTools.delete(idx)
        if (active?.name) {
          toolBlocks.push({
            id: active.id,
            name: active.name,
            arguments: normalizeJsonArgs(active.input),
          })
        }
      }
    }

    return {
      stream: true,
      chunks,
      content: fullText,
      toolCalls: toolBlocks.length > 0 ? toolBlocks : undefined,
    }
  }

  const data = (await res.json()) as {
    content?: { type: string; text?: string; id?: string; name?: string; input?: unknown }[]
  }
  let text = ''
  const toolCalls: ToolCallResult[] = []
  for (const block of data.content ?? []) {
    if (block.type === 'text') text += block.text ?? ''
    if (block.type === 'tool_use') {
      toolCalls.push({
        id: toolCallId(block.id),
        name: block.name ?? '',
        arguments: normalizeJsonArgs(block.input),
      })
    }
  }
  return {
    stream: false,
    content: text,
    toolCalls: toolCalls.length > 0 ? toolCalls : undefined,
  }
}
