import { afterEach, expect, it, vi } from 'vitest'
import type { LLMProtocol } from '../../../../shared/constants/providers.js'
import { listWireSamplesForRoom } from '../wireSampleService.js'
import { register } from '../authService.js'
import { saveSettings } from '../settingsService.js'
import { runKpTurn, type KpTurnHandlers } from '../kpTurnService.js'
import { createCharacterMutatorFactory } from '../../rule-engine/characterMutators.js'

afterEach(() => {
  vi.unstubAllEnvs()
  vi.unstubAllGlobals()
})

function sse(events: object[]): Response {
  return new Response(events.map(event => 'data: ' + JSON.stringify(event) + '\n\n').join(''), {
    headers: { 'content-type': 'text/event-stream' },
  })
}

async function play<T>(protocol: LLMProtocol, responses: Response[]) {
  vi.stubEnv('MOCK_AI', '0')
  vi.stubEnv('KP_WIRE_SAMPLING', '1')
  const { user } = await register(`kp_${protocol}`, 'fixture-password')
  const roomId = 'provider-' + protocol
  const baseUrl = 'https://keeper.example.test'
  saveSettings(user.id, { ai: { protocol, model: 'fixture-model', baseUrl, apiKey: 'fixture-key' } })
  const requests: T[] = []
  vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const request = new Request(input, init)
    expect(new URL(request.url).origin).toBe(baseUrl)
    const response = responses[requests.length]
    requests.push(await request.json() as T)
    if (!response) throw new Error('Unexpected provider request')
    return response
  }))
  const onEnd = vi.fn<KpTurnHandlers['onEnd']>()
  const onError = vi.fn<KpTurnHandlers['onError']>()
  const onChunk = vi.fn<KpTurnHandlers['onChunk']>()
  await runKpTurn(user.id, { messages: [
    { role: 'system', content: '你是守密人。' },
    { role: 'user', content: '查看随机事件表' },
  ] }, {
    characters: null,
    activeCharacterId: null,
    mutatorFactory: createCharacterMutatorFactory({ resolveSheet: () => null }),
    sampling: { roomId, storyId: null, ragContext: '' },
    handlers: { onEnd, onError, onChunk },
  })
  expect(onError).not.toHaveBeenCalled()
  expect(onEnd).toHaveBeenCalledTimes(1)
  return { requests, end: onEnd.mock.calls[0][0], chunks: onChunk.mock.calls.flat(), samples: listWireSamplesForRoom(roomId) }
}

type GeminiRequest = { contents: { role: string; parts: Record<string, unknown>[] }[] }
const geminiSse = (...parts: Record<string, unknown>[]) => sse([{ candidates: [{ content: { parts } }] }])

it('echoes each Gemini signature on its original call across two tool rounds', async () => {
  const { requests, end, samples } = await play<GeminiRequest & { tools?: unknown[] }>('google_compatible', [
    geminiSse({ functionCall: { name: 'roll_dice', args: { sides: 6 } }, thoughtSignature: 'fixture-signature-first' }),
    geminiSse({ functionCall: { name: 'roll_dice', args: { sides: 8 } }, thoughtSignature: 'fixture-signature-second' }),
    geminiSse({ text: '规划结束。' }),
    Response.json({ candidates: [{ content: { parts: [{ text: '雨声渐停。' }] } }] }),
  ])

  expect(requests).toHaveLength(4)
  expect(requests[3].tools).toBeUndefined()
  for (const request of [requests[1], requests[2]]) {
    const calls = request.contents.flatMap(turn => turn.parts).filter(part => part.functionCall)
    expect(calls[0]).toMatchObject({ functionCall: { args: { sides: 6 } }, thoughtSignature: 'fixture-signature-first' })
  }
  const lastCalls = requests[2].contents.flatMap(turn => turn.parts).filter(part => part.functionCall)
  expect(lastCalls[1]).toMatchObject({ functionCall: { args: { sides: 8 } }, thoughtSignature: 'fixture-signature-second' })
  expect(end.content).toBe('雨声渐停。')
  expect(end.toolCalls.map(call => call.name)).toEqual(['roll_dice', 'roll_dice'])
  expect(samples).toHaveLength(1)
  expect(JSON.stringify({ end, samples })).not.toContain('fixture-signature-')
}, 30_000)

type ChatRequest = {
  messages: { role: string; tool_call_id?: string; tool_calls?: { id: string; function: { name: string; arguments: string } }[] }[]
}
const chatSse = (...deltas: object[]) => sse(deltas.map(delta => ({ choices: [{ index: 0, delta }] })))

it('preserves OpenAI Chat call IDs and names across blank SSE fragments', async () => {
  const { requests, end } = await play<ChatRequest & { tools?: unknown[] }>('openai_chat', [
    chatSse(
      { tool_calls: [
        { index: 0, id: 'call_given', function: { name: 'roll_dice', arguments: '{"sides":' } },
        { index: 1, id: '', function: { name: 'roll_dice', arguments: '{"sides":8}' } },
      ] },
      { tool_calls: [{ index: 0, id: '', function: { name: '', arguments: '6}' } }] },
    ),
    chatSse({ tool_calls: [{ index: 0, function: { name: 'roll_dice', arguments: '{}' } }] }),
    chatSse({ content: '规划结束。' }),
    Response.json({ choices: [{ index: 0, message: { role: 'assistant', content: '风停了。' } }] }),
  ])
  expect(requests).toHaveLength(4)
  expect(requests[3].tools).toBeUndefined()
  expect(end.content).toBe('风停了。')
  expect(end.toolCalls).toEqual([
    { id: 'call_given', name: 'roll_dice', arguments: '{"sides":6}' },
    { id: expect.stringMatching(/\S/), name: 'roll_dice', arguments: '{"sides":8}' },
    { id: expect.stringMatching(/\S/), name: 'roll_dice', arguments: '{}' },
  ])
  const ids = end.toolCalls.map(call => call.id)
  expect(new Set(ids).size).toBe(3)
  expect(requests[1].messages.flatMap(message => message.tool_calls?.map(call => call.id) ?? [])).toEqual(ids.slice(0, 2))
  expect(requests[2].messages.filter(message => message.role === 'tool').map(message => message.tool_call_id)).toEqual(ids)
}, 30_000)

type AnthropicRequest = {
  messages: { role: string; content: unknown }[]
}
const anthropicSse = (...events: object[]) => sse(events)

it('pairs Anthropic tool blocks across two rounds when IDs are omitted and events interleave', async () => {
  const { requests, end } = await play<AnthropicRequest & { tools?: unknown[] }>('anthropic_messages', [
    anthropicSse(
      { type: 'content_block_start', index: 0, content_block: { type: 'tool_use', id: '', name: 'roll_dice' } },
      { type: 'content_block_start', index: 1, content_block: { type: 'tool_use', id: '', name: 'roll_dice' } },
      { type: 'content_block_delta', index: 0, delta: { type: 'input_json_delta', partial_json: '{"sides":6}' } },
      { type: 'content_block_delta', index: 1, delta: { type: 'input_json_delta', partial_json: '{"sides":8}' } },
      { type: 'content_block_stop', index: 0 },
      { type: 'content_block_stop', index: 1 },
    ),
    anthropicSse(
      { type: 'content_block_start', index: 0, content_block: { type: 'tool_use', id: '', name: 'roll_dice' } },
      { type: 'content_block_delta', index: 0, delta: { type: 'input_json_delta', partial_json: '' } },
      { type: 'content_block_stop', index: 0 },
    ),
    anthropicSse(
      { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: '规划结束。' } },
    ),
    Response.json({ content: [{ type: 'text', text: '钟声落定。' }] }),
  ])
  expect(requests).toHaveLength(4)
  expect(requests[3].tools).toBeUndefined()
  expect(end.content).toBe('钟声落定。')
  expect(end.toolCalls.map((call) => call.name)).toEqual(['roll_dice', 'roll_dice', 'roll_dice'])
  expect(end.toolCalls.map((call) => call.arguments)).toEqual(['{"sides":6}', '{"sides":8}', '{}'])
  const ids = end.toolCalls.map((call) => call.id)
  expect(ids.every((id) => id.trim().length > 0)).toBe(true)
  expect(new Set(ids).size).toBe(3)
  const round2Uses = (requests[2].messages
    .flatMap((m) => Array.isArray(m.content) ? m.content : []) as { type?: string; id?: string }[])
    .filter((b) => b.type === 'tool_use')
    .map((b) => b.id)
  const round2Results = (requests[2].messages
    .flatMap((m) => Array.isArray(m.content) ? m.content : []) as { type?: string; tool_use_id?: string }[])
    .filter((b) => b.type === 'tool_result')
    .map((b) => b.tool_use_id)
  expect(round2Uses).toEqual(ids)
  expect(round2Results).toEqual(ids)
}, 30_000)

type ResponsesRequest = {
  input: { type?: string; call_id?: string; arguments?: string }[]
}

it('pairs Responses tool calls across two rounds when call IDs are missing', async () => {
  const { requests, end } = await play<ResponsesRequest & { tools?: unknown[] }>('openai_responses', [
    sse([{ type: 'response.output_item.done', item: { type: 'function_call', call_id: '', name: 'roll_dice', arguments: '{"sides":6}' } }]),
    sse([{ type: 'response.output_item.done', item: { type: 'function_call', call_id: '', name: 'roll_dice', arguments: '' } }]),
    sse([{ type: 'response.output_text.delta', delta: '规划结束。' }]),
    Response.json({ output: [{ type: 'message', content: [{ type: 'output_text', text: '烛火摇曳。' }] }] }),
  ])
  expect(requests).toHaveLength(4)
  expect(requests[3].tools).toBeUndefined()
  expect(end.content).toBe('烛火摇曳。')
  expect(end.toolCalls.map((call) => call.name)).toEqual(['roll_dice', 'roll_dice'])
  expect(end.toolCalls[1].arguments).toBe('{}')
  const ids = end.toolCalls.map((call) => call.id)
  expect(ids.every((id) => id.trim().length > 0)).toBe(true)
  expect(new Set(ids).size).toBe(2)
  expect(requests[2].input.filter((item) => item.type === 'function_call').map((item) => item.call_id)).toEqual(ids)
  expect(requests[2].input.filter((item) => item.type === 'function_call_output').map((item) => item.call_id)).toEqual(ids)
}, 30_000)
