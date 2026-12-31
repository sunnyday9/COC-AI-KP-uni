import { beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import request from 'supertest'
import { createApp } from '../../app.js'
import { register } from '../authService.js'
import { saveSettings } from '../settingsService.js'
import { invokeKp, invokeKpStream } from '../kpAgentService.js'
import { chatForAgent, type ToolCallResult } from '../aiService.js'
import { runKpTurn, type KpTurnHandlers } from '../kpTurnService.js'
import { createCharacterMutatorFactory } from '../../rule-engine/characterMutators.js'
import type { COCCharacterSheet } from '../../../../shared/types/character.js'
import { BadRequestError, UpstreamError } from '../../utils/errors.js'

/**
 * kpAgentService tests — the real LangGraph state machine runs, only the LLM
 * layer (aiService.chatForAgent) is mocked. Covers invoke result shape,
 * streaming event sequence (chunk → trace → end), and error paths
 * (LLM failure → UpstreamError / WS error event / REST 502).
 */

const state = vi.hoisted(() => ({
  calls: [] as {
    messages: { role: string; content: string }[]
    maxTokens?: number
    stream?: boolean
    tools?: unknown[]
  }[],
  failGenerate: false,
}))

// This suite uses the real LangGraph coordinator while mocking only the LLM
// boundary, so the first graph construction can exceed Vitest's 5s default.
const REAL_GRAPH_TIMEOUT_MS = 60_000

vi.mock('../aiService.js', () => ({
  chatForAgent: vi.fn(
    async (
      _userId: number,
      params: {
        messages: { role: string; content: string }[]
        maxTokens?: number
        stream?: boolean
        tools?: unknown[]
        onChunk?: (chunk: string) => void
      },
    ) => {
      state.calls.push({
        messages: params.messages,
        maxTokens: params.maxTokens,
        stream: params.stream,
        tools: params.tools,
      })
      const msgs = params.messages
      const first = msgs[0]
      const last = msgs[msgs.length - 1]
      // intent classifier (maxTokens 32, no tools)
      if (first?.role === 'system' && String(first.content).includes('只回复一个英文意图关键词')) {
        return { content: 'combat', toolCalls: undefined }
      }
      // force-tools call
      if (last?.role === 'user' && String(last.content).includes('请立即调用以下工具')) {
        return { content: '', toolCalls: [{ id: 't1', name: 'skill_check', arguments: '{}' }] }
      }
      // generate call
      if (state.failGenerate) {
        throw new Error('upstream boom')
      }
      params.onChunk?.('第一段')
      params.onChunk?.('第二段')
      return { content: '战斗剧情。', toolCalls: [] }
    },
  ),
}))

async function createUser(username: string): Promise<number> {
  const { user } = await register(username, 'secret123')
  return user.id
}

beforeEach(() => {
  state.calls.length = 0
  state.failGenerate = false
})

const sheet = (playerName: string): COCCharacterSheet => ({
  playerName, occupationId: 'doctor', occupationName: '医生',
  attributes: { str: 50, con: 50, siz: 50, dex: 50, app: 50, int: 50, pow: 60, edu: 50, luck: 50 },
  skills: {}, occupationSkillKeys: [], personalInterestKeys: [],
  derived: { hp: 10, hpMax: 10, mp: 12, mpMax: 12, san: 60, sanMax: 99 },
})

describe('runKpTurn force-tools recovery', () => {
  it('applies HP and SAN once per investigator and keeps independent checks', async () => {
    const userId = await createUser('kp_recovery')
    const characters: Record<string, COCCharacterSheet> = { a: sheet('甲'), b: sheet('乙'), c: sheet('丙') }
    const check = { name: 'skill_check', arguments: '{"characterId":"a","skillName":"侦查","skillValue":50,"difficulty":"regular"}' }
    const chat = vi.mocked(chatForAgent).mockClear()
    chat.mockResolvedValueOnce({ content: 'HP 降至 8 房门震动。', toolCalls: [
      { id: 'gemini_tc_0', name: 'adjust_hp', arguments: '{"delta":-2,"characterId":"a"}' },
      { id: 'san', name: 'adjust_san', arguments: '{"characterId":"a","delta":-3}' },
    ] }).mockResolvedValueOnce({ content: '', toolCalls: [
      { id: 'gemini_tc_0', ...check },
      { id: 'check2', ...check },
      { id: 'hp2', name: 'adjust_hp', arguments: '{"delta":-2,"characterId":"a"}' },
      { id: 'san2', name: 'adjust_san', arguments: '{"delta":-3,"characterId":"a"}' },
      { id: 'hp3', name: 'adjust_hp', arguments: '{"characterId":"b","delta":-2}' },
      { id: 'san3', name: 'adjust_san', arguments: '{"characterId":"b","delta":-3}' },
      { id: 'hp4', name: 'adjust_hp', arguments: '{"characterId":"c","delta":-2}' },
    ] }).mockResolvedValueOnce({ content: '规划结束。' })
      .mockResolvedValueOnce({ content: '脚步声停了。' })
    const onEnd = vi.fn<KpTurnHandlers['onEnd']>()
    const onToolExecuted = vi.fn<NonNullable<KpTurnHandlers['onToolExecuted']>>()
    const onError = vi.fn()
    await runKpTurn(userId, { messages: [{ role: 'user', content: '我攻击他' }] }, {
      characters, activeCharacterId: 'a', allowedCharacterIds: new Set(['a', 'b']),
      mutatorFactory: createCharacterMutatorFactory({ resolveSheet: id => id ? characters[id] : null }),
      handlers: { onChunk: vi.fn(), onToolExecuted, onEnd, onError },
    })

    expect(onError).not.toHaveBeenCalled()
    expect(chat).toHaveBeenCalledTimes(4)
    expect(chat.mock.calls.at(-1)?.[1].tools).toBeUndefined()
    expect(chat.mock.calls.at(-1)?.[1].stream).toBe(false)
    expect(characters.a.derived).toMatchObject({ hp: 8, san: 57 })
    expect(characters.b.derived).toMatchObject({ hp: 8, san: 57 })
    expect(characters.c.derived).toMatchObject({ hp: 10, san: 60 })
    expect([characters.a.dailySanLoss, characters.b.dailySanLoss]).toEqual([3, 3])
    const executed = onToolExecuted.mock.calls.map(([event]) => event)
    expect(executed.filter(event => event.success).map(event => event.name)).toEqual([
      'adjust_hp', 'adjust_san', 'skill_check', 'skill_check', 'adjust_hp', 'adjust_san',
    ])
    expect(executed.filter(event => !event.success)).toMatchObject([
      { name: 'adjust_hp', args: { characterId: 'c' } },
    ])
    const end = onEnd.mock.calls[0][0]
    expect(end.content).toBe('脚步声停了。')
    expect(new Set(end.toolCalls.map(call => call.id)).size).toBe(7)
  }, REAL_GRAPH_TIMEOUT_MS)
})

describe('runKpTurn routing with real tool execution', () => {
  let userId: number
  beforeAll(async () => { userId = await createUser('kp_routing') })
  const call = (name: string, args: object, id = 'tc_0'): ToolCallResult => ({ id, name, arguments: JSON.stringify(args) })

  async function play(text: string, characters: Record<string, COCCharacterSheet>, turns: { content: string; toolCalls?: ToolCallResult[] }[]) {
    const chat = vi.mocked(chatForAgent).mockClear()
    const onEnd = vi.fn<KpTurnHandlers['onEnd']>()
    const onToolExecuted = vi.fn<NonNullable<KpTurnHandlers['onToolExecuted']>>()
    const onError = vi.fn()
    let step = 0
    await chat.withImplementation(async () => {
      const next = turns[step++]
      if (next) return next
      return { content: turns.at(-1)?.content ?? '多余请求' }
    }, async () => {
      await runKpTurn(userId, { messages: [{ role: 'user', content: text }] }, {
        characters, activeCharacterId: 'a', allowedCharacterIds: new Set(Object.keys(characters)),
        mutatorFactory: createCharacterMutatorFactory({ resolveSheet: id => id ? characters[id] : null }),
        handlers: { onChunk: vi.fn(), onToolExecuted, onEnd, onError },
      })
    })
    expect(onError).not.toHaveBeenCalled()
    expect(onEnd).toHaveBeenCalledTimes(1)
    expect(chat).toHaveBeenCalledTimes(turns.length + 1)
    expect(chat.mock.calls.at(-1)?.[1].tools).toBeUndefined()
    expect(chat.mock.calls.at(-1)?.[1].stream).toBe(false)
    const end = onEnd.mock.calls[0][0]
    expect(onToolExecuted.mock.calls.map(([e]) => e.name)).toEqual(end.toolCalls.map(c => c.name))
    return { chat, end }
  }

  it.each([[25, 0, 5], [33, 7, 1]])('continues SAN %i, prior daily loss %i and new loss %i on the affected sheet once', async (san, daily, loss) => {
    const a = sheet('甲')
    const b = sheet('乙')
    b.derived.san = san
    b.dailySanLoss = daily
    const { chat, end } = await play('目睹诡异的神像', { a, b }, [
      { content: '', toolCalls: [call('san_check', { characterId: 'b', currentSan: san, successLoss: String(loss), failureLoss: String(loss) })] },
      { content: 'd100: 42 视野扭曲了。' },
      { content: '', toolCalls: [call('trigger_insanity', { characterId: 'b', sanLost: loss, intValue: 50 })] },
      { content: '同伴扶住了你。' },
    ])
    expect(chat.mock.calls[2][1].messages.at(-1)?.content).toContain('以下工具: trigger_insanity。')
    expect(end.toolCalls.map(c => c.name)).toEqual(['san_check', 'trigger_insanity'])
    expect(end.content).toBe('同伴扶住了你。')
    expect(b).toMatchObject({ derived: { san: san - loss }, dailySanLoss: daily + loss, insanityState: 'indefinite' })
    expect(a).toEqual(sheet('甲'))
  }, REAL_GRAPH_TIMEOUT_MS)

  it('requests only the missing investigator when both checks need insanity resolution', async () => {
    const a = sheet('甲')
    const b = sheet('乙')
    const loss = { currentSan: 60, successLoss: '12', failureLoss: '12' }
    const trigger = { sanLost: 12, intValue: 50 }
    const { chat, end } = await play('目睹恐怖的仪式', { a, b }, [
      { content: '', toolCalls: [call('san_check', { ...loss, characterId: 'a' }), call('san_check', { ...loss, characterId: 'b' }, 'tc_1')] },
      { content: '', toolCalls: [call('trigger_insanity', { ...trigger, characterId: 'a' })] },
      { content: '', toolCalls: [call('trigger_insanity', { ...trigger, characterId: 'b' })] },
      { content: '你们听见相同的低语。' },
    ])
    expect(chat.mock.calls[2][1].messages[0].content).toContain('"characterId":"b"')
    expect(end.toolCalls.map(c => c.name)).toEqual(['san_check', 'san_check', 'trigger_insanity', 'trigger_insanity'])
    expect(end.content).toBe('你们听见相同的低语。')
    for (const c of [a, b]) expect(c).toMatchObject({ derived: { san: 48 }, dailySanLoss: 12, insanityState: 'indefinite' })
  })

  it('keeps random table rolls out of HP settlement', async () => {
    const a = sheet('甲')
    const { end } = await play('查看随机事件表', { a }, [
      { content: '', toolCalls: [call('roll_dice', { sides: 6 })] },
      { content: '雨声渐弱。' },
    ])
    expect(end.content).toBe('雨声渐弱。')
    expect(end.toolCalls.map(c => c.name)).toEqual(['roll_dice'])
    expect(a.derived.hp).toBe(10)
  }, REAL_GRAPH_TIMEOUT_MS)
})

describe('invokeKp (REST path)', () => {
  it('runs the graph once and returns { content, toolCalls }', async () => {
    const userId = await createUser('kp_alice')
    const result = await invokeKp(userId, {
      messages: [
        { role: 'system', content: 'sys' },
        { role: 'user', content: '我攻击他' },
      ],
    })

    expect(result.content).toBe('战斗剧情。')
    expect(result.toolCalls).toBeDefined()
    expect(result.toolCalls![0].name).toBe('skill_check')

    // Rule-first classification (perf A1): "我攻击他" hits the combat rule,
    // so the classifier LLM call is skipped entirely; generate + forceTools
    // still receive the 24 tools. First call is the main generate.
    expect(state.calls[0].maxTokens).toBe(2048)
    expect(state.calls[0].tools).toBeDefined()
    expect(state.calls[0].tools!.length).toBe(24)
    expect(state.calls.slice(1).every((c) => Array.isArray(c.tools) && c.tools.length === 24)).toBe(true)
    // REST path never streams
    expect(state.calls.every((c) => c.stream === false)).toBe(true)
  }, REAL_GRAPH_TIMEOUT_MS)

  it('uses fresh provider settings for consecutive turns by the same user', async () => {
    const userId = await createUser('kp_changed_settings')
    const body = { messages: [{ role: 'user', content: '我攻击他' }] }
    saveSettings(userId, { ai: { maxTokens: 1234 } })
    await invokeKp(userId, body)
    expect(state.calls[0]?.maxTokens).toBe(1234)

    state.calls.length = 0
    saveSettings(userId, { ai: { maxTokens: 2048 } })
    await invokeKp(userId, body)
    expect(state.calls[0]?.maxTokens).toBe(2048)
  }, REAL_GRAPH_TIMEOUT_MS)

  it('returns { content: "" } for empty messages without calling the LLM', async () => {
    const userId = await createUser('kp_bob')
    const result = await invokeKp(userId, { messages: [] })
    expect(result).toEqual({ content: '' })
    expect(state.calls).toHaveLength(0)
  })

  it('rejects malformed messages with BadRequestError', async () => {
    const userId = await createUser('kp_carol')
    await expect(
      invokeKp(userId, { messages: [{ role: 'user' } as never] }),
    ).rejects.toBeInstanceOf(BadRequestError)
    expect(state.calls).toHaveLength(0)
  })

  it('maps graph failure to UpstreamError', async () => {
    state.failGenerate = true
    const userId = await createUser('kp_dave')
    await expect(
      invokeKp(userId, {
        messages: [
          { role: 'system', content: 'sys' },
          { role: 'user', content: '我攻击他' },
        ],
      }),
    ).rejects.toBeInstanceOf(UpstreamError)
  })
})

// POST /api/kp/invoke 路由测试已随路由退役删除（ADR-0002 / T4）。

describe('invokeKpStream (WS path)', () => {
  it('emits chunk → trace → end in order with the graph result', async () => {
    const userId = await createUser('kp_heidi')
    const events: { kind: string; payload: unknown }[] = []
    await invokeKpStream(
      userId,
      {
        messages: [
          { role: 'system', content: 'sys' },
          { role: 'user', content: '我攻击他' },
        ],
      },
      {
        onChunk: (chunk) => events.push({ kind: 'chunk', payload: chunk }),
        onTrace: (traceEvents) => events.push({ kind: 'trace', payload: traceEvents }),
        onEnd: (result) => events.push({ kind: 'end', payload: result }),
        onError: (error) => events.push({ kind: 'error', payload: error }),
      },
    )

    expect(events.map((e) => e.kind)).toEqual(['chunk', 'chunk', 'trace', 'end'])
    expect(events[0].payload).toBe('第一段')
    expect(events[1].payload).toBe('第二段')
    expect(Array.isArray(events[2].payload)).toBe(true)
    expect((events[2].payload as unknown[]).length).toBeGreaterThan(0)
    const end = events[3].payload as { content: string; toolCalls?: { name: string }[] }
    expect(end.content).toBe('战斗剧情。')
    expect(end.toolCalls?.[0].name).toBe('skill_check')
    // streaming enabled only for the generate call; rule-first classification
    // (perf A1) skips the classifier LLM, so first call is generate (stream),
    // second is the non-streaming forceTools retry.
    expect(state.calls[0].stream).toBe(true)
    expect(state.calls[1].stream).toBe(false)
  })

  it('emits end with empty content for empty messages (no LLM calls)', async () => {
    const userId = await createUser('kp_ivan')
    const events: { kind: string; payload: unknown }[] = []
    await invokeKpStream(userId, { messages: [] }, {
      onChunk: (c) => events.push({ kind: 'chunk', payload: c }),
      onTrace: (t) => events.push({ kind: 'trace', payload: t }),
      onEnd: (r) => events.push({ kind: 'end', payload: r }),
      onError: (e) => events.push({ kind: 'error', payload: e }),
    })
    expect(events).toEqual([{ kind: 'end', payload: { content: '', toolCalls: undefined } }])
    expect(state.calls).toHaveLength(0)
  })

  it('emits error event when the graph fails', async () => {
    state.failGenerate = true
    const userId = await createUser('kp_jack')
    const events: { kind: string; payload: unknown }[] = []
    await invokeKpStream(
      userId,
      {
        messages: [
          { role: 'system', content: 'sys' },
          { role: 'user', content: '我攻击他' },
        ],
      },
      {
        onChunk: (c) => events.push({ kind: 'chunk', payload: c }),
        onTrace: (t) => events.push({ kind: 'trace', payload: t }),
        onEnd: (r) => events.push({ kind: 'end', payload: r }),
        onError: (e) => events.push({ kind: 'error', payload: e }),
      },
    )
    expect(events.map((e) => e.kind)).toEqual(['error'])
    expect(events[0].payload).toBe('upstream boom')
  })

  it('reads AI config from user settings (temperature/maxTokens from settings)', async () => {
    const userId = await createUser('kp_kate')
    saveSettings(userId, { ai: { temperature: 0.3, maxTokens: 999 } })
    await invokeKp(userId, {
      messages: [
        { role: 'system', content: 'sys' },
        { role: 'user', content: '我攻击他' },
      ],
    })
    // generate call uses settings temperature/maxTokens
    const generateCall = state.calls.find((c) => c.tools && c.tools.length > 0)
    expect(generateCall?.maxTokens).toBe(999)
  })
})
