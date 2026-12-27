import { afterEach, expect, it, vi } from 'vitest'
import type { AIProviderConfig } from '../../../../shared/constants/providers.js'
import { anthropicMessagesAdapter } from './anthropicMessages.js'
import type { ChatMessage } from './types.js'

const config: AIProviderConfig = {
  protocol: 'anthropic_messages',
  baseUrl: 'https://keeper.example.test',
  model: 'fixture-model',
  apiKey: 'fixture-key',
}
const player: ChatMessage = { role: 'user', content: '检查书桌。' }

type AnthropicBody = {
  system?: string
  messages: { role: string; content: unknown }[]
}

function mockAnthropic(response: () => Response) {
  const requests: AnthropicBody[] = []
  vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    requests.push(await new Request(input, init).json() as AnthropicBody)
    return response()
  }))
  return requests
}

afterEach(() => vi.unstubAllGlobals())

it('pairs missing IDs consistently across tool_use and tool_result and normalizes non-object args', async () => {
  const requests = mockAnthropic(() => Response.json({ content: [{ type: 'text', text: '完毕。' }] }))
  await anthropicMessagesAdapter(config, {
    messages: [
      player,
      {
        role: 'assistant',
        content: '',
        tool_calls: [
          { id: '', function: { name: 'roll_dice', arguments: '[]' } },
          { id: 'explicit_id', function: { name: 'grant_clue', arguments: 'null' } },
          { id: '', function: { name: 'roll_dice', arguments: '' } },
        ],
      },
      { role: 'tool', tool_call_id: '', content: '骰点四' },
      { role: 'tool', tool_call_id: 'explicit_id', content: '找到纸条' },
      { role: 'tool', tool_call_id: '', content: '骰点二' },
    ],
  })

  const assistantBlocks = requests[0].messages[1].content as { type: string; id: string; name: string; input: unknown }[]
  const userBlocks = requests[0].messages[2].content as { type: string; tool_use_id: string; content: string }[]
  expect(assistantBlocks.map((b) => b.id)).toEqual(userBlocks.map((b) => b.tool_use_id))
  expect(assistantBlocks[0].id).toMatch(/\S/)
  expect(assistantBlocks[1].id).toBe('explicit_id')
  expect(assistantBlocks[2].id).toMatch(/\S/)
  expect(new Set(assistantBlocks.map((b) => b.id)).size).toBe(3)
  expect(assistantBlocks.map((b) => b.input)).toEqual([{}, {}, {}])
})

it('does not let a blank tool result steal the explicit ID in the same batch', async () => {
  const requests = mockAnthropic(() => Response.json({ content: [{ type: 'text', text: '完毕。' }] }))
  await anthropicMessagesAdapter(config, {
    messages: [
      player,
      {
        role: 'assistant',
        content: '',
        tool_calls: [
          { id: 'first_id', function: { name: 'roll_dice', arguments: '{}' } },
          { id: '', function: { name: 'grant_clue', arguments: '{}' } },
        ],
      },
      { role: 'tool', tool_call_id: '', content: '找到纸条' },
      { role: 'tool', tool_call_id: 'first_id', content: '骰点六' },
    ],
  })

  const assistantBlocks = requests[0].messages[1].content as { id: string }[]
  const userBlocks = requests[0].messages[2].content as { tool_use_id: string; content: string }[]
  expect(userBlocks[0].tool_use_id).toBe(assistantBlocks[1].id)
  expect(userBlocks[1].tool_use_id).toBe('first_id')
  expect(assistantBlocks[1].id).toMatch(/\S/)
})

it('handles interleaved evt.index blocks, no-space SSE, UTF-8 splits and unterminated tail events', async () => {
  const events = [
    'data:' + JSON.stringify({ type: 'content_block_start', index: 0, content_block: { type: 'tool_use', id: '', name: 'roll_dice' } }) + '\r\n\r\n',
    'data: ' + JSON.stringify({ type: 'content_block_start', index: 1, content_block: { type: 'tool_use', id: 'blk_1', name: 'grant_clue' } }) + '\n\n',
    'data:' + JSON.stringify({ type: 'content_block_delta', index: 0, delta: { type: 'input_json_delta', partial_json: '{"sides":' } }) + '\n\n',
    'data:' + JSON.stringify({ type: 'content_block_delta', index: 1, delta: { type: 'input_json_delta', partial_json: '{"description":"钥' } }) + '\n\n',
    'data:' + JSON.stringify({ type: 'content_block_delta', index: 0, delta: { type: 'input_json_delta', partial_json: '6}' } }) + '\n\n',
    'data:' + JSON.stringify({ type: 'content_block_delta', index: 1, delta: { type: 'input_json_delta', partial_json: '匙"}' } }) + '\n\n',
    'data:' + JSON.stringify({ type: 'content_block_delta', index: 2, delta: { type: 'text_delta', text: '雨停。' } }) + '\n\n',
    'data:' + JSON.stringify({ type: 'content_block_stop', index: 0 }) + '\n\n',
    'data:' + JSON.stringify({ type: 'content_block_stop', index: 1 }),
  ].join('')
  const bytes = new TextEncoder().encode(events)
  const split = new TextEncoder().encode(events.slice(0, events.indexOf('钥'))).length + 1
  mockAnthropic(() => new Response(new ReadableStream({
    start(controller) {
      controller.enqueue(bytes.slice(0, split))
      controller.enqueue(bytes.slice(split))
      controller.close()
    },
  })))

  const onChunk = vi.fn()
  const result = await anthropicMessagesAdapter(config, { messages: [player], stream: true, onChunk })
  expect(result.content).toBe('雨停。')
  expect(onChunk.mock.calls.flat()).toEqual(['雨停。'])
  expect(result.toolCalls).toEqual([
    { id: expect.stringMatching(/\S/), name: 'roll_dice', arguments: '{"sides":6}' },
    { id: 'blk_1', name: 'grant_clue', arguments: '{"description":"钥匙"}' },
  ])
})

it('normalizes empty and non-object JSON arguments in streaming and non-streaming responses', async () => {
  mockAnthropic(() => new Response(
    'data:' + JSON.stringify({ type: 'content_block_start', index: 0, content_block: { type: 'tool_use', id: '', name: 'roll_dice' } }) + '\n\n' +
    'data:' + JSON.stringify({ type: 'content_block_delta', index: 0, delta: { type: 'input_json_delta', partial_json: '"bad"' } }) + '\n\n' +
    'data:' + JSON.stringify({ type: 'content_block_stop', index: 0 }),
  ))
  const streamed = await anthropicMessagesAdapter(config, { messages: [player], stream: true })
  expect(streamed.toolCalls).toEqual([{ id: expect.stringMatching(/\S/), name: 'roll_dice', arguments: '{}' }])

  mockAnthropic(() => Response.json({
    content: [{ type: 'tool_use', id: '', name: 'roll_dice', input: ['bad'] }],
  }))
  const first = await anthropicMessagesAdapter(config, { messages: [player] })
  const second = await anthropicMessagesAdapter(config, { messages: [player] })
  expect(first.toolCalls).toEqual([{ id: expect.stringMatching(/\S/), name: 'roll_dice', arguments: '{}' }])
  expect(first.toolCalls?.[0].id).not.toBe(second.toolCalls?.[0].id)
})
