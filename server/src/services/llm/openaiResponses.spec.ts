import { afterEach, expect, it, vi } from 'vitest'
import type { AIProviderConfig } from '../../../../shared/constants/providers.js'
import { openaiResponsesAdapter } from './openaiResponses.js'
import type { ChatMessage } from './types.js'

const config: AIProviderConfig = {
  protocol: 'openai_responses',
  baseUrl: 'https://keeper.example.test/v1',
  model: 'fixture-model',
  apiKey: 'fixture-key',
}
const player: ChatMessage = { role: 'user', content: '翻看抽屉。' }

type ResponsesBody = {
  input: { type?: string; role?: string; call_id?: string; name?: string; arguments?: string; output?: string }[]
}

function mockResponses(response: () => Response) {
  const requests: ResponsesBody[] = []
  vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    requests.push(await new Request(input, init).json() as ResponsesBody)
    return response()
  }))
  return requests
}

const sse = (...events: object[]) => new Response(events.map((e) => 'data: ' + JSON.stringify(e) + '\n\n').join(''), {
  headers: { 'content-type': 'text/event-stream' },
})

afterEach(() => vi.unstubAllGlobals())

it('pairs missing IDs consistently across function_call and function_call_output and normalizes non-object args', async () => {
  const requests = mockResponses(() => Response.json({ output: [{ type: 'message', content: [{ type: 'output_text', text: '完毕。' }] }] }))
  await openaiResponsesAdapter(config, {
    messages: [
      player,
      {
        role: 'assistant',
        content: '',
        tool_calls: [
          { id: '', function: { name: 'roll_dice', arguments: '' } },
          { id: 'explicit_fc', function: { name: 'grant_clue', arguments: '[1,2]' } },
          { id: '', function: { name: 'roll_dice', arguments: '42' } },
        ],
      },
      { role: 'tool', tool_call_id: '', content: '骰点一' },
      { role: 'tool', tool_call_id: 'explicit_fc', content: '拿到钥匙' },
      { role: 'tool', tool_call_id: '', content: '骰点五' },
    ],
  })

  const calls = requests[0].input.filter((item) => item.type === 'function_call')
  const outputs = requests[0].input.filter((item) => item.type === 'function_call_output')
  expect(calls.map((c) => c.call_id)).toEqual(outputs.map((o) => o.call_id))
  expect(calls[0].call_id).toMatch(/\S/)
  expect(calls[1].call_id).toBe('explicit_fc')
  expect(calls[2].call_id).toMatch(/\S/)
  expect(new Set(calls.map((c) => c.call_id)).size).toBe(3)
  expect(calls.map((c) => c.arguments)).toEqual(['{}', '{}', '{}'])
})

it('uses output_item.done only, generates unique fallback call IDs, and normalizes arguments', async () => {
  mockResponses(() => sse(
    { type: 'response.function_call_arguments.delta', item_id: 'ignored', delta: '{"sides":99}' },
    { type: 'response.output_text.delta', delta: '风停。' },
    { type: 'response.output_item.done', item: { type: 'function_call', call_id: '', name: 'roll_dice', arguments: '' } },
    { type: 'response.output_item.done', item: { type: 'function_call', call_id: 'native_fc', name: 'grant_clue', arguments: 'null' } },
  ))
  const first = await openaiResponsesAdapter(config, { messages: [player], stream: true })
  expect(first.content).toBe('风停。')
  expect(first.toolCalls).toEqual([
    { id: expect.stringMatching(/\S/), name: 'roll_dice', arguments: '{}' },
    { id: 'native_fc', name: 'grant_clue', arguments: '{}' },
  ])

  mockResponses(() => Response.json({
    output: [{ type: 'function_call', call_id: '', name: 'roll_dice', arguments: 'null' }],
  }))
  const nonStreamA = await openaiResponsesAdapter(config, { messages: [player] })
  const nonStreamB = await openaiResponsesAdapter(config, { messages: [player] })
  expect(nonStreamA.toolCalls).toEqual([{ id: expect.stringMatching(/\S/), name: 'roll_dice', arguments: '{}' }])
  expect(nonStreamA.toolCalls?.[0].id).not.toBe(first.toolCalls?.[0].id)
  expect(nonStreamA.toolCalls?.[0].id).not.toBe(nonStreamB.toolCalls?.[0].id)
})
