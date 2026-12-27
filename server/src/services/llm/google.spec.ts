import { afterEach, expect, it, vi } from 'vitest'
import { COC_KP_TOOLS } from '../../../../shared/tools/cocTools.js'
import type { AIProviderConfig } from '../../../../shared/constants/providers.js'
import { googleAdapter } from './google.js'
import type { ChatMessage } from './types.js'

const config: AIProviderConfig = {
  protocol: 'google_compatible', baseUrl: 'https://keeper.example.test', model: 'fixture-model', apiKey: 'fixture-key',
}
const player: ChatMessage = { role: 'user', content: '看看手边有什么。' }
const gemini = (...parts: object[]) => ({ candidates: [{ content: { parts } }] })

type GeminiSchema = { type: string; properties?: Record<string, GeminiSchema>; items?: GeminiSchema }
type GeminiBody = {
  contents: unknown[]
  systemInstruction?: { parts: { text: string }[] }
  tools?: { functionDeclarations: { name: string; parameters: GeminiSchema }[] }[]
}
function mockGoogle(response: () => Response) {
  const requests: GeminiBody[] = []
  vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    requests.push(await new Request(input, init).json() as GeminiBody)
    return response()
  }))
  return requests
}

afterEach(() => vi.unstubAllGlobals())

it('groups a parallel batch and joins tool results by ID and call order', async () => {
  const requests = mockGoogle(() => Response.json(gemini({ text: '门开了。' })))
  await googleAdapter(config, { messages: [
    { role: 'system', content: '遵守守密人规则。' },
    { role: 'system', content: '当前位于书房。' },
    player,
    { role: 'assistant', content: '你摸向门边。', tool_calls: [
      { id: 'die', function: { name: 'roll_dice', arguments: '{"sides":6}' }, _thoughtSignature: 'fixture-sig' },
      { id: 'clue', function: { name: 'grant_clue', arguments: '{"description":"地图"}' } },
    ] },
    { role: 'tool', tool_call_id: 'clue', content: '找到地图' },
    { role: 'tool', tool_call_id: 'die', content: '骰点三' },
  ] })
  expect(requests[0].systemInstruction).toEqual({ parts: [{ text: '遵守守密人规则。\n\n当前位于书房。' }] })
  expect(requests[0].contents).toMatchObject([
    { role: 'user', parts: [{ text: player.content }] },
    { role: 'model', parts: [
      { text: '你摸向门边。' },
      { functionCall: { name: 'roll_dice', args: { sides: 6 } }, thoughtSignature: 'fixture-sig' },
      { functionCall: { name: 'grant_clue', args: { description: '地图' } } },
    ] },
    { role: 'user', parts: [
      { functionResponse: { name: 'roll_dice', response: { content: '骰点三' } } },
      { functionResponse: { name: 'grant_clue', response: { content: '找到地图' } } },
    ] },
  ])
})

it('declares the chase and development array items as typed objects', async () => {
  const requests = mockGoogle(() => Response.json(gemini({ text: '继续。' })))
  await googleAdapter(config, { messages: [player], tools: COC_KP_TOOLS })
  const declarations = requests[0].tools?.[0].functionDeclarations ?? []
  const fields = (name: string) => declarations.find(tool => tool.name === name)?.parameters.properties
  const chase = fields('chase_turn')
  expect(chase?.participants?.items).toMatchObject({ type: 'OBJECT', properties: {
    name: { type: 'STRING' }, mov: { type: 'INTEGER' }, dex: { type: 'INTEGER' },
    actionPoints: { type: 'INTEGER' }, location: { type: 'INTEGER' },
  } })
  expect(chase?.map?.items).toMatchObject({ type: 'OBJECT', properties: {
    id: { type: 'INTEGER' }, hazard: { type: 'OBJECT', properties: { damageExpr: { type: 'STRING' } } },
    obstacle: { type: 'OBJECT', properties: { durability: { type: 'INTEGER' } } },
  } })
  expect(chase?.actions?.items).toMatchObject({ type: 'OBJECT', properties: {
    name: { type: 'STRING' }, action: { type: 'STRING' }, targetLocation: { type: 'INTEGER' },
  } })
  expect(fields('development_phase')?.growthSkills?.items).toMatchObject({
    type: 'OBJECT', properties: { name: { type: 'STRING' }, value: { type: 'INTEGER' } },
  })
})

it('reads no-space and unterminated Gemini events across UTF-8 chunks', async () => {
  const first = 'data:' + JSON.stringify(gemini({ text: '雨' })) + '\r\n\r\n'
  const last = 'data: ' + JSON.stringify(gemini({ text: '停了。' }, { functionCall: { name: 'roll_dice', args: {} } }))
  const bytes = new TextEncoder().encode(first + 'data:broken\n\n' + last)
  const split = new TextEncoder().encode(first.slice(0, first.indexOf('雨'))).length + 1
  mockGoogle(() => new Response(new ReadableStream({
    start(controller) {
      controller.enqueue(bytes.slice(0, split))
      controller.enqueue(bytes.slice(split))
      controller.close()
    },
  })))
  const onChunk = vi.fn()
  const result = await googleAdapter(config, { messages: [player], stream: true, onChunk })
  expect(result).toMatchObject({
    content: '雨停了。', chunks: ['雨', '停了。'],
    toolCalls: [{ id: expect.stringMatching(/\S/), name: 'roll_dice', arguments: '{}' }],
  })
  expect(onChunk.mock.calls.flat()).toEqual(['雨', '停了。'])
})

it('keeps native Gemini IDs and generates distinct fallback IDs across calls', async () => {
  mockGoogle(() => Response.json(gemini(
    { functionCall: { name: 'roll_dice', args: { sides: 6 } } },
    { functionCall: { id: 'gemini-native', name: 'roll_dice', args: { sides: 8 } } },
  )))
  const first = await googleAdapter(config, { messages: [player] })
  const second = await googleAdapter(config, { messages: [player] })
  expect(first.toolCalls?.[0].id).toMatch(/\S/)
  expect(first.toolCalls?.[0].id).not.toBe(second.toolCalls?.[0].id)
  expect(first.toolCalls?.[1].id).toBe('gemini-native')
})
