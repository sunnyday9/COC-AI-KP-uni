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
  const { requests, end, samples } = await play<GeminiRequest>('google_compatible', [
    geminiSse({ functionCall: { name: 'roll_dice', args: { sides: 6 } }, thoughtSignature: 'fixture-signature-first' }),
    geminiSse({ functionCall: { name: 'roll_dice', args: { sides: 8 } }, thoughtSignature: 'fixture-signature-second' }),
    geminiSse({ text: '雨声渐停。' }),
  ])

  expect(requests).toHaveLength(3)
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
  const { requests, end } = await play<ChatRequest>('openai_chat', [
    chatSse(
      { tool_calls: [
        { index: 0, id: 'call_given', function: { name: 'roll_dice', arguments: '{"sides":' } },
        { index: 1, id: '', function: { name: 'roll_dice', arguments: '{"sides":8}' } },
      ] },
      { tool_calls: [{ index: 0, id: '', function: { name: '', arguments: '6}' } }] },
    ),
    chatSse({ tool_calls: [{ index: 0, function: { name: 'roll_dice', arguments: '{}' } }] }),
    chatSse({ content: '风停了。' }),
  ])
  expect(requests).toHaveLength(3)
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
