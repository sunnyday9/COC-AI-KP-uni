import OpenAI from 'openai'
import type { AIProviderConfig } from '../../../../shared/constants/providers.js'
import type { ChatMessage, ChatTool, LLMCallParams, LLMResult, ToolCallResult } from './types.js'
import { resolveOpencodeSessionHeader } from './opencodeSession.js'
import { normalizeJsonArgs, pairToolBatch, toolCallId } from './toolCalls.js'
import { safeOutboundFetch } from '../../utils/safeOutboundFetch.js'

function toResponsesTools(tools?: ChatTool[]): unknown[] | undefined {
  if (!tools?.length) return undefined
  const out: unknown[] = []
  for (const t of tools) {
    const fn = t.function
    if (!fn) continue
    out.push({
      type: 'function',
      name: fn.name,
      description: fn.description ?? '',
      parameters: fn.parameters ?? { type: 'object', properties: {} },
    })
  }
  return out.length > 0 ? out : undefined
}

function toResponsesInput(messages: ChatMessage[]): { input: unknown[]; instructions?: string } {
  const system: string[] = []
  const nonSystem: ChatMessage[] = []
  for (const m of messages) {
    if (m.role === 'system') system.push(m.content || '')
    else nonSystem.push(m)
  }

  const input: unknown[] = []
  for (let i = 0; i < nonSystem.length; i++) {
    const m = nonSystem[i]
    if (m.role === 'user') {
      input.push({ role: 'user', content: m.content || '' })
    } else if (m.role === 'assistant') {
      if (m.content) {
        input.push({
          type: 'message',
          role: 'assistant',
          content: [{ type: 'output_text', text: m.content }],
        })
      }
      const calls = m.tool_calls ?? []
      if (calls.length > 0) {
        const toolMsgs: ChatMessage[] = []
        while (i + 1 < nonSystem.length && nonSystem[i + 1].role === 'tool') {
          toolMsgs.push(nonSystem[++i])
        }
        const { resolved, results } = pairToolBatch(calls, toolMsgs)
        for (let j = 0; j < calls.length; j++) {
          input.push({
            type: 'function_call',
            call_id: resolved[j].id,
            name: resolved[j].name,
            arguments: normalizeJsonArgs(calls[j].function?.arguments),
          })
        }
        for (let j = 0; j < toolMsgs.length; j++) {
          input.push({
            type: 'function_call_output',
            call_id: results[j].id,
            output: typeof toolMsgs[j].content === 'string' ? toolMsgs[j].content : JSON.stringify(toolMsgs[j].content ?? ''),
          })
        }
      }
    } else if (m.role === 'tool') {
      input.push({
        type: 'function_call_output',
        call_id: toolCallId(m.tool_call_id),
        output: typeof m.content === 'string' ? m.content : JSON.stringify(m.content ?? ''),
      })
    }
  }

  return { input, instructions: system.length > 0 ? system.join('\n\n') : undefined }
}

export async function openaiResponsesAdapter(
  config: AIProviderConfig,
  params: LLMCallParams,
): Promise<LLMResult> {
  const { messages, tools, onChunk, temperature, maxTokens, stream } = params
  const defaultHeaders = resolveOpencodeSessionHeader(config.baseUrl, params.sessionKey)
  const client = new OpenAI({
    baseURL: config.baseUrl,
    apiKey: config.apiKey || 'not-needed',
    defaultHeaders,
    fetch: safeOutboundFetch as unknown as NonNullable<ConstructorParameters<typeof OpenAI>[0]>['fetch'],
  })

  const { input, instructions } = toResponsesInput(messages)
  const body: Record<string, unknown> = {
    model: config.model,
    input,
    max_output_tokens: maxTokens ?? 2048,
    temperature: temperature ?? 0.7,
    stream: !!stream,
  }
  if (instructions) body.instructions = instructions
  const responsesTools = toResponsesTools(tools)
  if (responsesTools?.length) body.tools = responsesTools

  const res = (await client.responses.create(
    body as unknown as Parameters<OpenAI['responses']['create']>[0],
    ...(params.signal ? [{ signal: params.signal, maxRetries: 0 }] : []),
  )) as unknown as {
    output?: {
      type?: string
      content?: { type?: string; text?: string }[]
      name?: string
      arguments?: string
      call_id?: string
    }[]
  } & AsyncIterable<{
    type?: string
    delta?: string
    item?: {
      type?: string
      call_id?: string
      name?: string
      arguments?: string
      status?: string
    }
  }>

  if (stream) {
    const chunks: string[] = []
    let fullText = ''
    const toolCalls: ToolCallResult[] = []
    for await (const evt of res as AsyncIterable<{
      type?: string
      delta?: string
      item?: { type?: string; call_id?: string; name?: string; arguments?: string; status?: string }
    }>) {
      if (evt.type === 'response.output_text.delta' && evt.delta) {
        fullText += evt.delta
        chunks.push(evt.delta)
        if (onChunk) onChunk(evt.delta)
      }
      if (evt.type === 'response.output_item.done' && evt.item?.type === 'function_call') {
        toolCalls.push({
          id: toolCallId(evt.item.call_id),
          name: evt.item.name || '',
          arguments: normalizeJsonArgs(evt.item.arguments),
        })
      }
    }
    return {
      stream: true,
      chunks,
      content: fullText,
      toolCalls: toolCalls.length > 0 ? toolCalls : undefined,
    }
  }

  const output = (res as { output?: { type?: string; content?: { type?: string; text?: string }[]; name?: string; arguments?: string; call_id?: string }[] }).output ?? []
  let text = ''
  const toolCalls: ToolCallResult[] = []
  for (const item of output) {
    if (item.type === 'message') {
      for (const part of item.content ?? []) {
        if (part.type === 'output_text' && part.text) text += part.text
      }
    }
    if (item.type === 'function_call') {
      toolCalls.push({
        id: toolCallId(item.call_id),
        name: item.name ?? '',
        arguments: normalizeJsonArgs(item.arguments),
      })
    }
  }
  return {
    stream: false,
    content: text,
    toolCalls: toolCalls.length > 0 ? toolCalls : undefined,
  }
}
