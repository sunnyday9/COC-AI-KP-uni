import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { register } from '../authService.js'
import { saveSettings } from '../settingsService.js'
import { listWireSamplesForRoom } from '../wireSampleService.js'
import { runKpTurn, type KpTurnHandlers } from '../kpTurnService.js'
import { createCharacterMutatorFactory } from '../../rule-engine/characterMutators.js'
import {
  buildTurnActionContract,
  hashTurnState,
  TURN_ACTION_CONTRACT_VERSION,
  TURN_OUTCOME_RECEIPT_VERSION,
  updateContractWithReceipts,
} from '../../agent/turnContract.js'
import { buildNarrativeRevisionMessages, sanitizeSystemForNarrative, validateNarrativeDraft } from '../../agent/narrativeGate.js'
import type { ScriptContext } from '../../agent/scriptContext.js'
import type { TurnClueEvidence } from '../turnKnowledge.js'
import type { COCCharacterSheet } from '../../../../shared/types/character.js'
import { _clearRoomRegistryForTests, createRoom, getOrCreateRoom } from '../roomService.js'
import { getDb } from '../../db/index.js'

const BASE_URL = 'https://boundary.example.test'

interface CapturedRequest {
  messages: { role: string; content: string; tool_call_id?: string; tool_calls?: unknown[] }[]
  tools?: unknown[]
  stream?: boolean
}

function makeSheet(playerName: string, overrides?: Partial<COCCharacterSheet>): COCCharacterSheet {
  return {
    playerName,
    occupationId: 'visitor',
    occupationName: '访客',
    attributes: { str: 60, con: 60, siz: 60, dex: 60, app: 55, int: 65, pow: 60, edu: 65, luck: 55 },
    skills: { 'Spot Hidden': 60, Listen: 60, 'First Aid': 65, Medicine: 60 },
    occupationSkillKeys: [],
    personalInterestKeys: [],
    derived: { hp: 12, hpMax: 12, mp: 8, mpMax: 12, san: 60, sanMax: 99 },
    dailySanLoss: 0,
    insanityState: 'normal',
    hasMajorWound: false,
    isDying: false,
    ...overrides,
  }
}

function providerResponse(
  payload: { content?: string; toolCalls?: { id: string; name: string; arguments: string }[] },
  stream: boolean,
): Response {
  if (!stream) {
    return new Response(JSON.stringify({
      choices: [{
        index: 0,
        message: {
          role: 'assistant',
          content: payload.content ?? '',
          ...(payload.toolCalls?.length ? {
            tool_calls: payload.toolCalls.map((call) => ({
              id: call.id,
              type: 'function',
              function: { name: call.name, arguments: call.arguments },
            })),
          } : {}),
        },
      }],
    }), { headers: { 'content-type': 'application/json' } })
  }
  const delta: Record<string, unknown> = {}
  if (payload.content) delta.content = payload.content
  if (payload.toolCalls?.length) {
    delta.tool_calls = payload.toolCalls.map((call, index) => ({
      index,
      id: call.id,
      type: 'function',
      function: { name: call.name, arguments: call.arguments },
    }))
  }
  const body = `data: ${JSON.stringify({ choices: [{ index: 0, delta }] })}\n\ndata: [DONE]\n\n`
  return new Response(body, { headers: { 'content-type': 'text/event-stream' } })
}

let userSeq = 0
async function seedProvider(responses: ({ content?: string; toolCalls?: { id: string; name: string; arguments: string }[] } | Error)[]) {
  vi.stubEnv('MOCK_AI', '0')
  vi.stubEnv('KP_WIRE_SAMPLING', '1')
  userSeq += 1
  const { user } = await register(`boundary_user_${Date.now()}_${userSeq}`, 'fixture-password')
  saveSettings(user.id, { ai: { protocol: 'openai_chat', model: 'fixture-model', baseUrl: BASE_URL, apiKey: 'fixture-key' } })
  const requests: CapturedRequest[] = []
  let scriptIndex = 0
  vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const req = new Request(input, init)
    expect(new URL(req.url).origin).toBe(BASE_URL)
    const body = await req.json() as CapturedRequest
    const isClassifier = body.messages[0]?.role === 'system'
      && String(body.messages[0]?.content ?? '').includes('只回复一个英文意图关键词')
    if (isClassifier) {
      return providerResponse({ content: 'narrative' }, body.stream === true)
    }
    requests.push(body)
    const next = responses[scriptIndex++]
    if (!next) throw new Error(`Unexpected provider request #${scriptIndex}`)
    if (next instanceof Error) throw next
    return providerResponse(next, body.stream === true)
  }))
  return { userId: user.id, requests }
}

const HEARD_LICENSE_SCRIPT: ScriptContext = {
  scenes: [
    { id: 'wind_hut', name: '缆索测风小屋', clueIds: ['target'] },
    { id: 'upper_room', name: '旧上站机房', clueIds: ['wrong_clue'] },
  ],
  clues: [
    { id: 'prior', description: '前一站交付的黄色通信票已领取；只授权使用A通道。' },
    { id: 'target', description: '起雾后先切断西侧风速计。', obtainCondition: 'requires_check: Listen' },
    { id: 'wrong_clue', description: '旧上站机房的器材箱里有三节未安装的绝缘柱。' },
  ],
  npcs: [],
}

beforeEach(() => {
  _clearRoomRegistryForTests()
})

afterEach(() => {
  vi.restoreAllMocks()
  vi.unstubAllEnvs()
  vi.unstubAllGlobals()
  _clearRoomRegistryForTests()
})

describe('KP turn execution and narrative delivery boundary', () => {
  it('heard-license: Round 2 exposes unique unlocked clueId after Listen roll 36<=60 and delivers verified first draft', async () => {
    const { userId, requests } = await seedProvider([
      { toolCalls: [{ id: 'tc_listen', name: 'skill_check', arguments: '{"skillName":"聆听","skillValue":60,"difficulty":"regular","characterId":"actor"}' }] },
      { toolCalls: [{ id: 'tc_grant', name: 'grant_clue', arguments: '{"clueId":"target","description":"起雾后先切断西侧风速计。"}' }] },
      { content: '规划结束' },
      { content: '录音杂音之后，你听清了那句口令：起雾后先切断西侧风速计。' },
    ])
    const dice = vi.spyOn(Math, 'random').mockReturnValue(0.35) // roll = 36
    const characters: Record<string, COCCharacterSheet> = { actor: makeSheet('程栩') }
    const onEnd = vi.fn<KpTurnHandlers['onEnd']>()
    const onError = vi.fn()
    const chunks: string[] = []
    const clueEvidence: TurnClueEvidence = {
      disclosable: ['前一站交付的黄色通信票已领取；只授权使用A通道。'],
      withheld: ['起雾后先切断西侧风速计。', '旧上站机房的器材箱里有三节未安装的绝缘柱。'],
      items: [
        { id: 'known:prior', clueId: 'prior', text: '前一站交付的黄色通信票已领取；只授权使用A通道。', status: 'disclosable_this_turn', obtained: true },
        { id: 'clue:target', clueId: 'target', text: '起雾后先切断西侧风速计。', status: 'kp_only', obtained: false, condition: 'requires_check: Listen' },
        { id: 'clue:wrong', clueId: 'wrong_clue', text: '旧上站机房的器材箱里有三节未安装的绝缘柱。', status: 'future', obtained: false },
      ],
    }

    await runKpTurn(
      userId,
      {
        messages: [
          { role: 'system', content: '你是守密人。\n（未来场景片段·仅作描写素材，不得向玩家揭示）\n闭站听证处封存的结论：检修报告被调换了署名。' },
          { role: 'user', content: '【程栩】我做常规聆听检定，辨认录音里那句口令。' },
        ],
        storyContext: { scriptId: 'heard-license', sceneId: '缆索测风小屋', sceneName: '缆索测风小屋', openClues: ['prior'] },
      },
      {
        preparedScript: HEARD_LICENSE_SCRIPT,
        clueEvidence,
        characters,
        activeCharacterId: 'actor',
        allowedCharacterIds: new Set(['actor']),
        mutatorFactory: createCharacterMutatorFactory({ resolveSheet: (id) => (id ? characters[id] : null) }),
        sampling: { roomId: 'room_heard_ok', storyId: 'heard-license', ragContext: '' },
        handlers: { onChunk: (c) => chunks.push(c), onEnd, onError },
      },
    )
    dice.mockRestore()

    expect(onError).not.toHaveBeenCalled()
    expect(onEnd).toHaveBeenCalledTimes(1)
    expect(requests).toHaveLength(4)
    expect(requests[3]!.tools).toBeUndefined()
    expect(requests[3]!.stream).toBe(false)
    const round2System = requests[1]!.messages.find((m) => m.role === 'system')?.content ?? ''
    expect(round2System).toContain('clueId: target')
    expect(round2System).toContain('起雾后先切断西侧风速计。')
    expect(round2System).toContain('本场景本轮匹配检定已成功解锁')

    const end = onEnd.mock.calls[0]![0]
    expect(end.worldDeltas.cluesAdded).toEqual([{ clueId: 'target', description: '起雾后先切断西侧风速计。' }])
    expect(end.delivery?.stage).toBe('first_draft')
    expect(end.delivery?.contract.schemaVersion).toBe(TURN_ACTION_CONTRACT_VERSION)
    expect(end.delivery?.receipt.schemaVersion).toBe(TURN_OUTCOME_RECEIPT_VERSION)
    expect(end.delivery?.receipt.beforeStateHash).not.toBe(end.delivery?.receipt.afterStateHash)
    expect(end.delivery?.receipt.entries.map((entry) => [entry.toolName, entry.accepted, entry.toolCallId])).toEqual([
      ['skill_check', true, 'tc_listen'],
      ['grant_clue', true, 'tc_grant'],
    ])
    expect(chunks).toEqual([end.content])
    expect(listWireSamplesForRoom('room_heard_ok')).toHaveLength(1)
  })

  it('heard-license negative: failed check or wrong skill keeps clue locked and scrubs restricted text on tool-free revision', async () => {
    const { userId, requests } = await seedProvider([
      { toolCalls: [{ id: 'tc_listen_fail', name: 'skill_check', arguments: '{"skillName":"聆听","skillValue":60,"difficulty":"regular","characterId":"actor"}' }] },
      { toolCalls: [{ id: 'tc_grant_denied', name: 'grant_clue', arguments: '{"clueId":"target","description":"起雾后先切断西侧风速计。"}' }] },
      { content: '规划结束' },
      { content: '你成功辨认出了口令：起雾后先切断西侧风速计。' },
      { content: '录音里满是杂音，你没能听清具体口令，也尚未获得新线索。' },
    ])
    const dice = vi.spyOn(Math, 'random').mockReturnValue(0.84) // roll = 85 > 60
    const characters: Record<string, COCCharacterSheet> = { actor: makeSheet('程栩') }
    const onEnd = vi.fn<KpTurnHandlers['onEnd']>()
    const futureSecret = '闭站听证处封存的结论：检修报告被调换了署名。'
    const clueEvidence: TurnClueEvidence = {
      disclosable: ['前一站交付的黄色通信票已领取；只授权使用A通道。'],
      withheld: ['起雾后先切断西侧风速计。', futureSecret],
    }

    await runKpTurn(
      userId,
      {
        messages: [
          { role: 'system', content: `你是守密人。\n（未来场景片段·仅作描写素材，不得向玩家揭示）\n${futureSecret}` },
          { role: 'user', content: '【程栩】我做常规聆听检定，辨认录音里那句口令。' },
        ],
        storyContext: { scriptId: 'heard-license', sceneId: '缆索测风小屋', sceneName: '缆索测风小屋', openClues: ['prior'] },
      },
      {
        preparedScript: HEARD_LICENSE_SCRIPT,
        clueEvidence,
        characters,
        activeCharacterId: 'actor',
        allowedCharacterIds: new Set(['actor']),
        mutatorFactory: createCharacterMutatorFactory({ resolveSheet: (id) => (id ? characters[id] : null) }),
        sampling: { roomId: 'room_heard_fail', storyId: 'heard-license', ragContext: '' },
        handlers: { onChunk: () => {}, onEnd, onError: () => {} },
      },
    )
    dice.mockRestore()

    expect(requests).toHaveLength(5)
    const round2System = requests[1]!.messages.find((m) => m.role === 'system')?.content ?? ''
    expect(round2System).not.toContain('起雾后先切断西侧风速计。')
    expect(round2System).toContain('需要满足「requires_check: Listen」')

    const revisionReq = requests[4]!
    expect(requests[3]!.tools).toBeUndefined()
    expect(revisionReq.tools).toBeUndefined()
    const revisionDump = JSON.stringify(revisionReq.messages)
    expect(revisionDump).not.toContain('起雾后先切断西侧风速计。')
    expect(revisionDump).not.toContain(futureSecret)

    const end = onEnd.mock.calls[0]![0]
    expect(end.worldDeltas.cluesAdded).toEqual([])
    expect(end.delivery?.stage).toBe('revised')
    expect(end.delivery?.attempts).toBe(2)
    expect(end.delivery?.receipt.entries[1]).toMatchObject({ toolName: 'grant_clue', accepted: false })
    expect(listWireSamplesForRoom('room_heard_fail')).toHaveLength(1)
  })

  it('heard-license negative: passing wrong skill or switching scene mid-turn clears check authorization', async () => {
    const { userId, requests } = await seedProvider([
      { toolCalls: [{ id: 'tc_spot', name: 'skill_check', arguments: '{"skillName":"侦查","skillValue":60,"difficulty":"regular","characterId":"actor"}' }] },
      { toolCalls: [{ id: 'tc_listen_ok', name: 'skill_check', arguments: '{"skillName":"聆听","skillValue":60,"difficulty":"regular","characterId":"actor"}' }] },
      { toolCalls: [{ id: 'tc_move', name: 'transition_scene', arguments: '{"sceneName":"旧上站机房"}' }] },
      { toolCalls: [{ id: 'tc_grant_stale', name: 'grant_clue', arguments: '{"clueId":"target","description":"起雾后先切断西侧风速计。"}' }] },
      { content: '规划结束' },
      { content: '你进入旧上站机房，并未取得风速计录音中的口令。' },
    ])
    const dice = vi.spyOn(Math, 'random').mockReturnValue(0.2)
    const characters: Record<string, COCCharacterSheet> = { actor: makeSheet('程栩') }
    const onEnd = vi.fn<KpTurnHandlers['onEnd']>()

    await runKpTurn(
      userId,
      {
        messages: [
          { role: 'system', content: '你是守密人。' },
          { role: 'user', content: '【程栩】我先聆听再前往旧上站机房。' },
        ],
        storyContext: { scriptId: 'heard-license', sceneId: '缆索测风小屋', sceneName: '缆索测风小屋', openClues: [] },
      },
      {
        preparedScript: HEARD_LICENSE_SCRIPT,
        characters,
        activeCharacterId: 'actor',
        allowedCharacterIds: new Set(['actor']),
        mutatorFactory: createCharacterMutatorFactory({ resolveSheet: (id) => (id ? characters[id] : null) }),
        handlers: { onChunk: () => {}, onEnd, onError: () => {} },
      },
    )
    dice.mockRestore()

    const afterSpotSys = requests[1]!.messages.find((m) => m.role === 'system')?.content ?? ''
    expect(afterSpotSys).not.toContain('起雾后先切断西侧风速计。')
    const afterMoveSys = requests[3]!.messages.find((m) => m.role === 'system')?.content ?? ''
    expect(afterMoveSys).not.toContain('clueId: target')
    const end = onEnd.mock.calls[0]![0]
    expect(end.worldDeltas.cluesAdded).toEqual([])
    expect(end.delivery?.receipt.successfulChecks).toEqual([])
    expect(end.delivery?.receipt.entries[3]).toMatchObject({ toolName: 'grant_clue', accepted: false })
  })

  it('cancellation & 还没迈步: rejects executed-withdrawn prose, revises tool-free, falls back cleanly without sampling', async () => {
    const { userId, requests } = await seedProvider([
      { content: '规划结束' },
      { content: '你先往前迈步并撬开柜门，然后撤回动作停在原地。' },
      { content: '你还是撬开柜门翻阅了里面的 1923年 档案。' },
    ])
    const characters: Record<string, COCCharacterSheet> = { a: makeSheet('程栩') }
    const onEnd = vi.fn<KpTurnHandlers['onEnd']>()
    const chunks: string[] = []

    await runKpTurn(
      userId,
      {
        messages: [
          { role: 'system', content: '你是守密人。' },
          { role: 'user', content: '我取消往前走，还没迈步，只站在原地。' },
        ],
      },
      {
        characters,
        activeCharacterId: 'a',
        allowedCharacterIds: new Set(['a']),
        mutatorFactory: createCharacterMutatorFactory({ resolveSheet: (id) => (id ? characters[id] : null) }),
        sampling: { roomId: 'room_cancel_fallback', storyId: null, ragContext: '' },
        handlers: { onChunk: (c) => chunks.push(c), onEnd, onError: () => {} },
      },
    )

    expect(requests).toHaveLength(3)
    expect(requests[1]!.tools).toBeUndefined()
    expect(requests[2]!.tools).toBeUndefined()
    const end = onEnd.mock.calls[0]![0]
    expect(end.delivery?.stage).toBe('fallback')
    expect(end.delivery?.contract.withdrawn.map((w) => w.label)).toEqual(['我取消往前走', '还没迈步'])
    expect(end.delivery?.contract.authorized.map((a) => a.label)).toEqual(['只站在原地'])
    expect(end.delivery?.contract.noTools).toBe(true)
    expect(end.content).toContain('未执行先前取消')
    expect(chunks).toEqual([end.content])
    expect(listWireSamplesForRoom('room_cancel_fallback')).toHaveLength(0)
  })

  it('routine mundane action accepts concise confirmation on first_draft without extra revision calls', async () => {
    const { userId, requests } = await seedProvider([
      { content: '规划结束' },
      { content: '你收好了自己的水杯，房间里安静如常。' },
    ])
    const characters: Record<string, COCCharacterSheet> = { a: makeSheet('甲') }
    const onEnd = vi.fn<KpTurnHandlers['onEnd']>()
    await runKpTurn(
      userId,
      { messages: [{ role: 'system', content: '你是守密人。' }, { role: 'user', content: '我只拿走自己的水杯。' }] },
      {
        characters, activeCharacterId: 'a', allowedCharacterIds: new Set(['a']),
        mutatorFactory: createCharacterMutatorFactory({ resolveSheet: (id) => (id ? characters[id] : null) }),
        handlers: { onChunk: () => {}, onEnd, onError: () => {} },
      },
    )
    expect(requests).toHaveLength(2)
    expect(requests[1]!.tools).toBeUndefined()
    expect(onEnd.mock.calls[0]![0].delivery?.stage).toBe('first_draft')
  })

  it('multi-investigator same display name: allows authorized target and rejects unauthorized or display-name IDs', async () => {
    const { userId } = await seedProvider([
      {
        toolCalls: [
          { id: 't_ok', name: 'adjust_hp', arguments: '{"characterId":"actor_b","delta":-2}' },
          { id: 't_out', name: 'adjust_hp', arguments: '{"characterId":"outsider_c","delta":-4}' },
          { id: 't_name', name: 'adjust_hp', arguments: '{"characterId":"林致","delta":-3}' },
        ],
      },
      { content: '规划结束' },
      { content: '只有获授权的林致在行动中受了轻伤。' },
    ])
    const characters: Record<string, COCCharacterSheet> = {
      actor_a: makeSheet('林致'),
      actor_b: makeSheet('林致'),
      outsider_c: makeSheet('林致'),
    }
    const onEnd = vi.fn<KpTurnHandlers['onEnd']>()
    await runKpTurn(
      userId,
      { messages: [{ role: 'system', content: '你是守密人。' }, { role: 'user', content: '【林致】我挡下冲击。' }] },
      {
        characters,
        activeCharacterId: 'actor_a',
        allowedCharacterIds: new Set(['actor_a', 'actor_b']),
        mutatorFactory: createCharacterMutatorFactory({ resolveSheet: (id) => (id ? characters[id] : null) }),
        handlers: { onChunk: () => {}, onEnd, onError: () => {} },
      },
    )

    expect(characters.actor_a!.derived.hp).toBe(12)
    expect(characters.actor_b!.derived.hp).toBe(10)
    expect(characters.outsider_c!.derived.hp).toBe(12)
    const entries = onEnd.mock.calls[0]![0].delivery?.receipt.entries ?? []
    expect(entries).toMatchObject([
      { toolCallId: 't_ok', characterId: 'actor_b', accepted: true, stateChanged: true },
      { toolCallId: 't_out', accepted: false, stateChanged: false, rejectReason: expect.stringContaining('not authorized') },
      { toolCallId: 't_name', accepted: false, stateChanged: false, rejectReason: expect.stringContaining('Unknown characterId') },
    ])
  })

  it('first_aid and medicine chain settles patient while rejecting contradicted failed first_aid claims', async () => {
    const { userId } = await seedProvider([
      {
        toolCalls: [
          { id: 't_fa', name: 'first_aid', arguments: '{"characterId":"patient","success":true}' },
          { id: 't_med', name: 'medicine', arguments: '{"characterId":"patient","success":true,"healExpr":"1d3"}' },
        ],
      },
      { content: '规划结束' },
      { content: '文霁先稳住了邓蕙的伤势，随后进一步处理伤口，邓蕙的气色好了些。' },
    ])
    const dice = vi.spyOn(Math, 'random').mockReturnValue(0.99) // 1d3 -> 3
    const characters: Record<string, COCCharacterSheet> = {
      healer: makeSheet('文霁'),
      patient: makeSheet('邓蕙', { derived: { hp: 0, hpMax: 12, mp: 8, mpMax: 12, san: 60, sanMax: 99 }, hasMajorWound: true, isDying: true }),
    }
    const onEnd = vi.fn<KpTurnHandlers['onEnd']>()
    await runKpTurn(
      userId,
      { messages: [{ role: 'system', content: '你是守密人。' }, { role: 'user', content: '【文霁】我急救并治疗邓蕙。' }] },
      {
        characters, activeCharacterId: 'healer', allowedCharacterIds: new Set(['healer', 'patient']),
        mutatorFactory: createCharacterMutatorFactory({ resolveSheet: (id) => (id ? characters[id] : null) }),
        handlers: { onChunk: () => {}, onEnd, onError: () => {} },
      },
    )
    dice.mockRestore()
    expect(characters.healer!.derived.hp).toBe(12)
    expect(characters.patient!.isDying).toBe(false)
    expect(characters.patient!.derived.hp).toBe(4)
    expect(onEnd.mock.calls[0]![0].delivery?.stage).toBe('first_draft')

    const failedRun = await seedProvider([
      { toolCalls: [{ id: 't_fa_fail', name: 'first_aid', arguments: '{"characterId":"patient2","success":false}' }] },
      { content: '规划结束' },
      { content: '邓蕙恢复了 1 点生命，已经稳定下来。' },
      { content: '这次急救没能起到作用，邓蕙的伤势没有变化。' },
    ])
    const failChars: Record<string, COCCharacterSheet> = {
      healer: makeSheet('文霁'),
      patient2: makeSheet('邓蕙', { derived: { hp: 0, hpMax: 12, mp: 8, mpMax: 12, san: 60, sanMax: 99 }, hasMajorWound: true, isDying: true }),
    }
    const onEndFail = vi.fn<KpTurnHandlers['onEnd']>()
    await runKpTurn(
      failedRun.userId,
      { messages: [{ role: 'system', content: '你是守密人。' }, { role: 'user', content: '【文霁】我急救邓蕙。' }] },
      {
        characters: failChars, activeCharacterId: 'healer', allowedCharacterIds: new Set(['healer', 'patient2']),
        mutatorFactory: createCharacterMutatorFactory({ resolveSheet: (id) => (id ? failChars[id] : null) }),
        handlers: { onChunk: () => {}, onEnd: onEndFail, onError: () => {} },
      },
    )
    expect(failChars.patient2!.isDying).toBe(true)
    expect(failChars.patient2!.derived.hp).toBe(0)
    expect(onEndFail.mock.calls[0]![0].delivery?.stage).toBe('revised')
  })

  it('allows 1923年 when backed by authorized evidence, but rejects ungrounded 1923年 or 幽灵-7 on degraded retrieval', async () => {
    const allowedRun = await seedProvider([
      { content: '规划结束' },
      { content: '已获记录确实写着 1923年 的登记信息。' },
    ])
    const onAllowed = vi.fn<KpTurnHandlers['onEnd']>()
    await runKpTurn(
      allowedRun.userId,
      { messages: [{ role: 'system', content: '你是守密人。' }, { role: 'user', content: '我复核已获记录。' }] },
      {
        clueEvidence: { disclosable: ['登记簿记载了 1923年 的值班日期。'], withheld: [], retrievalStatus: 'degraded' },
        characters: null, activeCharacterId: null,
        mutatorFactory: createCharacterMutatorFactory({ resolveSheet: () => null }),
        handlers: { onChunk: () => {}, onEnd: onAllowed, onError: () => {} },
      },
    )
    expect(onAllowed.mock.calls[0]![0].delivery?.stage).toBe('first_draft')

    const badRun = await seedProvider([
      { content: '规划结束' },
      { content: '你撬开柜门，看到 K-3 上还写着 1923年 幽灵-7。' },
      { content: '目前只能确认已知的 K-3 查阅许可，暂时没有更多可核验的信息。' },
    ])
    const onBad = vi.fn<KpTurnHandlers['onEnd']>()
    await runKpTurn(
      badRun.userId,
      { messages: [{ role: 'system', content: '你是守密人。' }, { role: 'user', content: '我看看 K-3 的记录。' }] },
      {
        clueEvidence: { disclosable: ['只允许查阅 K-3 编号记录。'], withheld: [], retrievalStatus: 'degraded' },
        characters: null, activeCharacterId: null,
        mutatorFactory: createCharacterMutatorFactory({ resolveSheet: () => null }),
        handlers: { onChunk: () => {}, onEnd: onBad, onError: () => {} },
      },
    )
    expect(onBad.mock.calls[0]![0].delivery?.stage).toBe('revised')
    expect(badRun.requests[1]!.tools).toBeUndefined()
    expect(badRun.requests[2]!.tools).toBeUndefined()
  })

  it('suppresses intermediate tool-round prose from onChunk, onEnd, and wire samples', async () => {
    const { userId } = await seedProvider([
      {
        content: '你已经提前拿到了铜钥匙！',
        toolCalls: [{ id: 'tc_roll', name: 'roll_dice', arguments: '{"sides":6}' }],
      },
      { content: '规划结束' },
      { content: '骰子落定，请继续说明你的下一步行动。' },
    ])
    const chunks: string[] = []
    const onEnd = vi.fn<KpTurnHandlers['onEnd']>()
    await runKpTurn(
      userId,
      { messages: [{ role: 'system', content: '你是守密人。' }, { role: 'user', content: '查看随机事件表。' }] },
      {
        characters: null, activeCharacterId: null,
        mutatorFactory: createCharacterMutatorFactory({ resolveSheet: () => null }),
        sampling: { roomId: 'room_no_inter', storyId: null, ragContext: '' },
        handlers: { onChunk: (c) => chunks.push(c), onEnd, onError: () => {} },
      },
    )
    const end = onEnd.mock.calls[0]![0]
    expect(end.content).toBe('骰子落定，请继续说明你的下一步行动。')
    expect(chunks).toEqual(['骰子落定，请继续说明你的下一步行动。'])
    const sample = listWireSamplesForRoom('room_no_inter')[0]!
    const wire = JSON.parse(sample.wire_messages) as { role: string; content: string }[]
    expect(wire.at(-1)?.content).toBe('骰子落定，请继续说明你的下一步行动。')
  })

  it('RoomService commits settled clue delta with safe fallback while keeping fallback out of kpMemory and wire samples', async () => {
    const { userId } = await seedProvider([
      { toolCalls: [{ id: 'tc_g', name: 'grant_clue', arguments: '{"description":"墙上的值班表写着九点熄灯。"}' }] },
      { content: '规划结束' },
      { content: '你撬开柜门，发现了 1923年 的秘密档案。' },
      { content: '你还是发现了 1923年 的 幽灵-7 档案。' },
    ])
    getDb().prepare("INSERT OR IGNORE INTO users (id, username, password_hash, created_at) VALUES (?, ?, 'x', 1)").run(userId, `room_fb_${userId}`)
    const { roomId } = await createRoom(userId, null)
    const room = await getOrCreateRoom(roomId, userId, `room_fb_${userId}`)
    room.setTurnWindowMs(0)
    room.bindCharacter(userId, 'c1', makeSheet('程栩'))
    room.startGame('story_fb')
    await room.runKpTurnForRoom(
      userId,
      [{ role: 'system', content: '你是守密人。' }, { role: 'user', content: '我查看值班表。' }],
      null,
      'c1',
      () => {},
      new Set(['c1']),
      '',
      undefined,
      undefined,
      undefined,
      undefined,
      { disclosable: ['墙上的值班表写着九点熄灯。'], withheld: [] },
    )
    const snap = room.snapshot()
    expect(snap.clues).toMatchObject([{ description: '墙上的值班表写着九点熄灯。' }])
    expect(snap.kpMemory).toEqual([])
    expect(snap.messages.some((m) => m.role === 'kp' && m.content.includes('已授予线索：墙上的值班表写着九点熄灯。'))).toBe(true)
    expect(listWireSamplesForRoom(roomId)).toHaveLength(0)
  })

  it('sanitizeSystemForNarrative removes future, unreviewed, kp-only, roster IDs, and locked hints', () => {
    const sanitized = sanitizeSystemForNarrative(
      [
        '你是守密人。',
        '### 房间内调查员（仅供工具调用）',
        '- 程栩（id: actor_1）',
        '（未来场景片段·仅作描写素材，不得向玩家揭示）',
        '闭站听证处封存结论。',
        '',
        '【门控】以下未获得线索暂时锁定：',
        '- 隐藏秘密',
        '',
        '## 当前状态',
        '当前场景: 缆索测风小屋',
      ].join('\n'),
      ['闭站听证处封存结论。', '隐藏秘密'],
      ['当前场景: 缆索测风小屋'],
    )
    expect(sanitized).toContain('当前场景: 缆索测风小屋')
    expect(sanitized).not.toContain('actor_1')
    expect(sanitized).not.toContain('闭站听证处封存结论')
    expect(sanitized).not.toContain('隐藏秘密')

    const baseContract = {
      schemaVersion: TURN_ACTION_CONTRACT_VERSION,
      turnId: 't', rawUserText: '看', effectiveText: '看', source: 'active' as const, intent: 'investigate',
      noTools: false, blockedTools: [], allowedToolsHint: [], withdrawnTokens: [], actors: [], activeCharacterId: null,
      allowedCharacterIds: [], authorized: [], withdrawn: [], pending: [], executed: [], settled: [],
    }
    const baseView = {
      contract: baseContract,
      receipt: {
        schemaVersion: TURN_OUTCOME_RECEIPT_VERSION,
        contractVersion: TURN_ACTION_CONTRACT_VERSION,
        turnId: 't', actorIds: [], activeCharacterId: null,
        beforeStateHash: 'a', afterStateHash: 'a', entries: [], successfulChecks: [],
        worldDeltas: { cluesAdded: [] },
        actionContract: baseContract,
      },
      authorizedDisclosable: ['公开公告'],
      restrictedTexts: ['绝对秘密内容'],
      knownSceneNames: [],
      currentScene: '门厅',
      priorContextTexts: [],
      characters: null,
    }
    const msgCheck = buildNarrativeRevisionMessages(
      baseView,
      [{ code: 'restricted_disclosure', detail: '泄露受限信息' }],
    )
    expect(JSON.stringify(msgCheck)).not.toContain('绝对秘密内容')
    expect(validateNarrativeDraft('公开公告', baseView).accepted).toBe(true)
    const leakResult = validateNarrativeDraft('绝对秘密内容', baseView)
    expect(leakResult.accepted).toBe(false)
    expect(leakResult.violations).toMatchObject([{ code: 'restricted_disclosure' }])
    expect(leakResult.violations[0]?.evidence).toBeUndefined()
  })

  it('blocks player-echoed secrets, short locked clues, and non-restricted evidence leaks', () => {
    const guessContract = buildTurnActionContract({
      turnId: 't_guess',
      userText: '我猜密文是起雾后先切断西侧风速计。',
      characters: null,
      activeCharacterId: null,
    })
    const guessView = {
      contract: guessContract,
      receipt: {
        schemaVersion: TURN_OUTCOME_RECEIPT_VERSION,
        contractVersion: TURN_ACTION_CONTRACT_VERSION,
        turnId: 't_guess', actorIds: [], activeCharacterId: null,
        beforeStateHash: 'a', afterStateHash: 'a', entries: [], successfulChecks: [],
        worldDeltas: { cluesAdded: [] },
        actionContract: guessContract,
      },
      authorizedDisclosable: [],
      restrictedTexts: ['起雾后先切断西侧风速计。', '铜钥匙', '档案盒背面写着：不要碰铜钥匙，否则警报响起。', 'key', '幽灵-7 的秘密档案'],
      knownSceneNames: [],
      currentScene: '测风小屋',
      priorContextTexts: [],
      characters: null,
    }
    const echoed = validateNarrativeDraft('你猜对了，起雾后先切断西侧风速计。', guessView)
    expect(echoed.accepted).toBe(false)
    expect(echoed.violations.some((v) => v.code === 'restricted_disclosure')).toBe(true)

    const shortClue = validateNarrativeDraft('你找到了铜钥匙。', guessView)
    expect(shortClue.accepted).toBe(false)
    expect(shortClue.violations.some((v) => v.code === 'restricted_disclosure')).toBe(true)

    const shortClause = validateNarrativeDraft('记住不要碰铜钥匙。', guessView)
    expect(shortClause.accepted).toBe(false)
    expect(shortClause.violations.some((v) => v.code === 'restricted_disclosure')).toBe(true)

    const scrubbed = sanitizeSystemForNarrative('背景。\n桌下有铜钥匙。\n安全说明。', ['铜钥匙'], [])
    expect(scrubbed).not.toContain('铜钥匙')
    expect(scrubbed).toContain('安全说明。')

    expect(validateNarrativeDraft('一只 monkey 跳上了屋顶。', guessView).accepted).toBe(true)
    expect(validateNarrativeDraft('你摸到了 key。', guessView).accepted).toBe(false)

    const ghostResult = validateNarrativeDraft('你找到了 幽灵-7 的秘密档案。', guessView)
    expect(ghostResult.accepted).toBe(false)
    expect(ghostResult.violations.every((v) => !v.evidence?.includes('幽灵-7'))).toBe(true)
    const revMsgs = buildNarrativeRevisionMessages(guessView, [
      { code: 'ungrounded_fact', detail: '未支持编号', evidence: '幽灵-7' },
    ])
    expect(JSON.stringify(revMsgs)).not.toContain('幽灵-7')
  })

  it('catches withdrawn actions even when a replacement action enables tools', () => {
    const contract = buildTurnActionContract({
      turnId: 't_replace',
      userText: '我不攻击他，我改成打开柜门。',
      characters: null,
      activeCharacterId: null,
    })
    expect(contract.noTools).toBe(false)
    expect(contract.withdrawn.length).toBeGreaterThan(0)
    const view = {
      contract,
      receipt: {
        schemaVersion: TURN_OUTCOME_RECEIPT_VERSION,
        contractVersion: TURN_ACTION_CONTRACT_VERSION,
        turnId: 't_replace', actorIds: [], activeCharacterId: null,
        beforeStateHash: 'a', afterStateHash: 'a', entries: [], successfulChecks: [],
        worldDeltas: { cluesAdded: [] },
        actionContract: contract,
      },
      authorizedDisclosable: [],
      restrictedTexts: [],
      knownSceneNames: [],
      currentScene: '档案室',
      priorContextTexts: [],
      characters: null,
    }
    const bad = validateNarrativeDraft('你挥拳攻击了他，然后打开了柜门。', view)
    expect(bad.accepted).toBe(false)
    expect(bad.violations.some((v) => v.code === 'executed_withdrawn_action')).toBe(true)
    expect(validateNarrativeDraft('你没有攻击他，只是打开了柜门。', view).accepted).toBe(true)
  })

  it('tracks pending per authorized action, attributes speakers per statement, and hashes phobias/manias', () => {
    const chars: Record<string, COCCharacterSheet> = {
      healer: makeSheet('文霁'),
      patient: makeSheet('邓蕙', { insanityState: 'indefinite', phobias: [] }),
    }
    const multi = buildTurnActionContract({
      turnId: 't_multi',
      userText: '【文霁】我做聆听检定。\n【邓蕙】然后急救邓蕙。',
      characters: chars,
      activeCharacterId: 'patient',
      allowedCharacterIds: new Set(['healer', 'patient']),
    })
    expect(multi.authorized.map((a) => a.characterId)).toEqual(['healer', 'patient'])
    const afterCheck = updateContractWithReceipts(multi, [{
      seq: 1, toolCallId: 'tc_1', toolName: 'skill_check', characterId: 'healer',
      rawArguments: '{}', accepted: true, resultSummary: '{}', stateChanged: false,
    }])
    expect(afterCheck.pending).toHaveLength(1)
    expect(afterCheck.pending[0]?.label).toContain('急救')
    const afterCare = updateContractWithReceipts(multi, [
      {
        seq: 1, toolCallId: 'tc_1', toolName: 'skill_check', characterId: 'healer',
        rawArguments: '{}', accepted: true, resultSummary: '{}', stateChanged: false,
      },
      {
        seq: 2, toolCallId: 'tc_2', toolName: 'first_aid', characterId: 'patient',
        rawArguments: '{}', accepted: true, resultSummary: '{}', stateChanged: true,
      },
    ])
    expect(afterCare.pending).toHaveLength(0)

    const dupChars: Record<string, COCCharacterSheet> = { a: makeSheet('林致'), b: makeSheet('林致') }
    const dupContract = buildTurnActionContract({
      turnId: 't_dup',
      userText: '【林致】我做聆听检定。',
      characters: dupChars,
      activeCharacterId: 'b',
      allowedCharacterIds: new Set(['a', 'b']),
    })
    expect(dupContract.authorized[0]?.characterId).toBeNull()

    const h1 = hashTurnState({ characters: chars, scene: '门厅', clues: [], ending: null })
    const withPhobia: Record<string, COCCharacterSheet> = {
      ...chars,
      patient: { ...chars.patient!, phobias: ['恐高'] },
    }
    const h2 = hashTurnState({ characters: withPhobia, scene: '门厅', clues: [], ending: null })
    const withMania: Record<string, COCCharacterSheet> = {
      ...chars,
      patient: { ...chars.patient!, manias: ['囤积'] },
    }
    const h3 = hashTurnState({ characters: withMania, scene: '门厅', clues: [], ending: null })
    expect(h2).not.toBe(h1)
    expect(h3).not.toBe(h1)
  })

  it('closes round-2 re-review probes: ASCII prose, 6-gram partial leak, withdrawn open/use, 1-to-1 pending, username headers, long CJK code prefix', () => {
    const emptyReceiptFor = (contract: ReturnType<typeof buildTurnActionContract>) => ({
      schemaVersion: TURN_OUTCOME_RECEIPT_VERSION,
      contractVersion: TURN_ACTION_CONTRACT_VERSION,
      turnId: contract.turnId, actorIds: [], activeCharacterId: null,
      beforeStateHash: 'a', afterStateHash: 'a', entries: [], successfulChecks: [],
      worldDeltas: { cluesAdded: [] },
      actionContract: contract,
    })

    const asciiContract = buildTurnActionContract({ turnId: 't_ascii', userText: '我查看桌面。', characters: null, activeCharacterId: null })
    const asciiView = {
      contract: asciiContract,
      receipt: emptyReceiptFor(asciiContract),
      authorizedDisclosable: ['use the key'],
      restrictedTexts: ['key', '起雾后先切断西侧风速计。'],
      knownSceneNames: [], currentScene: '门厅', priorContextTexts: [], characters: null,
    }
    expect(validateNarrativeDraft('You found the key.', { ...asciiView, authorizedDisclosable: [] }).accepted).toBe(false)
    expect(validateNarrativeDraft('你摸到了 key。', asciiView).accepted).toBe(true)
    expect(sanitizeSystemForNarrative('Intro.\nYou found the key.\nSafe.', ['key'], [])).not.toContain('key')
    expect(validateNarrativeDraft('你听清了口令：先切断西侧风速计。', asciiView).accepted).toBe(false)

    const cancelUseReplace = buildTurnActionContract({ turnId: 't_cu', userText: '我不使用钥匙，我改成打开柜门。', characters: null, activeCharacterId: null })
    expect(validateNarrativeDraft('你使用了钥匙，然后打开了柜门。', {
      contract: cancelUseReplace, receipt: emptyReceiptFor(cancelUseReplace),
      authorizedDisclosable: [], restrictedTexts: [], knownSceneNames: [], currentScene: '档案室', priorContextTexts: [], characters: null,
    }).accepted).toBe(false)

    const cancelOpen = buildTurnActionContract({ turnId: 't_co', userText: '我取消打开柜门。', characters: null, activeCharacterId: null })
    expect(validateNarrativeDraft('你打开了柜门。', {
      contract: cancelOpen, receipt: emptyReceiptFor(cancelOpen),
      authorizedDisclosable: [], restrictedTexts: [], knownSceneNames: [], currentScene: '档案室', priorContextTexts: [], characters: null,
    }).accepted).toBe(false)

    const cancelUse = buildTurnActionContract({ turnId: 't_cuse', userText: '我取消使用手电。', characters: null, activeCharacterId: null })
    expect(validateNarrativeDraft('你使用了手电。', {
      contract: cancelUse, receipt: emptyReceiptFor(cancelUse),
      authorizedDisclosable: [], restrictedTexts: [], knownSceneNames: [], currentScene: '档案室', priorContextTexts: [], characters: null,
    }).accepted).toBe(false)

    const benignCheck = buildTurnActionContract({ turnId: 't_bc', userText: '我不搜查房间，我改成使用手电。', characters: null, activeCharacterId: null })
    expect(validateNarrativeDraft('你打开手电，检查了一下电池。', {
      contract: benignCheck, receipt: emptyReceiptFor(benignCheck),
      authorizedDisclosable: [], restrictedTexts: [], knownSceneNames: [], currentScene: '档案室', priorContextTexts: [], characters: null,
    }).accepted).toBe(true)

    const twoSteps = buildTurnActionContract({
      turnId: 't_two', userText: '【程栩】先做聆听检定，再急救自己。',
      characters: { a: makeSheet('程栩') }, activeCharacterId: 'a', allowedCharacterIds: new Set(['a']),
    })
    const onlyCare = updateContractWithReceipts(twoSteps, [{
      seq: 1, toolCallId: 'tc_fa', toolName: 'first_aid', characterId: 'a',
      rawArguments: '{}', accepted: true, resultSummary: '{}', stateChanged: true,
    }])
    expect(onlyCare.pending.map((item) => item.label)).toEqual(['先做聆听检定'])

    const combinedClause = buildTurnActionContract({
      turnId: 't_comb', userText: '先聆听再急救自己。', characters: null, activeCharacterId: null,
    })
    expect(combinedClause.authorized[0]?.expectedTools).toEqual(expect.arrayContaining(['first_aid', 'medicine', 'skill_check']))

    const byUser = buildTurnActionContract({
      turnId: 't_uname', userText: '【alice】我做聆听检定。\n【bob】然后急救程栩。',
      characters: { a: makeSheet('程栩'), b: makeSheet('邓蕙') },
      activeCharacterId: 'b', allowedCharacterIds: new Set(['a', 'b']),
      speakerCharacterIds: { alice: 'a', bob: 'b' },
    })
    expect(byUser.authorized.map((item) => item.characterId)).toEqual(['a', 'b'])

    const codeContract = buildTurnActionContract({ turnId: 't_code', userText: '我核对档案。', characters: null, activeCharacterId: null })
    const codeCheck = validateNarrativeDraft('你确认了档案编号幽灵-7的记录。', {
      contract: codeContract, receipt: emptyReceiptFor(codeContract),
      authorizedDisclosable: ['档案编号K-3的记录。'], restrictedTexts: [],
      knownSceneNames: [], currentScene: '档案室', priorContextTexts: [], characters: null,
    })
    expect(codeCheck.accepted).toBe(false)
    expect(codeCheck.violations.some((v) => v.code === 'ungrounded_fact' && v.evidence === '幽灵-7')).toBe(true)

    const k3View = {
      contract: buildTurnActionContract({ turnId: 't_k3', userText: '我猜是K-3。', characters: null, activeCharacterId: null }),
      receipt: emptyReceiptFor(codeContract),
      authorizedDisclosable: [], restrictedTexts: ['K-3'],
      knownSceneNames: [], currentScene: '档案室', priorContextTexts: [], characters: null,
    }
    expect(validateNarrativeDraft('你猜对了，K-3。', k3View).accepted).toBe(false)
    expect(validateNarrativeDraft('编号 K-3。', { ...k3View, authorizedDisclosable: ['use K-3'] }).accepted).toBe(true)
    expect(sanitizeSystemForNarrative('Intro.\n编号K-3是秘密。\nSafe.', ['K-3'], [])).not.toContain('K-3')
    expect(validateNarrativeDraft('编号 AK-30。', { ...k3View, authorizedDisclosable: ['编号 AK-30'] }).accepted).toBe(true)

    for (const [prompt, draft] of [
      ['我取消结束冒险。', '你结束了冒险。'],
      ['我取消终止游戏。', '你终止了游戏。'],
      ['我取消成功逃离。', '你成功逃离了。'],
      ['我取消打开柜门和抽屉，我改成使用手电。', '你打开了柜门，然后使用手电。'],
    ] as const) {
      const c = buildTurnActionContract({ turnId: 't_end_w', userText: prompt, characters: null, activeCharacterId: null })
      expect(validateNarrativeDraft(draft, {
        contract: c, receipt: emptyReceiptFor(c),
        authorizedDisclosable: [], restrictedTexts: [], knownSceneNames: [], currentScene: '档案室', priorContextTexts: [], characters: null,
      }).accepted).toBe(false)
    }

    for (const [prompt, draft] of [
      ['我逃出房间。', '你成功逃出了房间，来到走廊。'],
      ['我甩开追兵。', '你成功逃离了追捕者，继续向前。'],
      ['我取消结束冒险。', '你没有结束冒险，继续调查封存的档案。'],
    ] as const) {
      const c = buildTurnActionContract({ turnId: 't_end_ok', userText: prompt, characters: null, activeCharacterId: null })
      expect(validateNarrativeDraft(draft, {
        contract: c, receipt: emptyReceiptFor(c),
        authorizedDisclosable: [], restrictedTexts: [], knownSceneNames: [], currentScene: '档案室', priorContextTexts: [], characters: null,
      }).accepted).toBe(true)
    }

    const singleCjkView = {
      contract: codeContract, receipt: emptyReceiptFor(codeContract),
      authorizedDisclosable: ['甲-1'], restrictedTexts: [],
      knownSceneNames: [], currentScene: '档案室', priorContextTexts: [], characters: null,
    }
    expect(validateNarrativeDraft('你确认了甲-1的记录。', singleCjkView).accepted).toBe(true)
    expect(validateNarrativeDraft('甲-1 已确认。', singleCjkView).accepted).toBe(true)
    const badStart = validateNarrativeDraft('乙-1 已确认。', singleCjkView)
    expect(badStart.accepted).toBe(false)
    expect(badStart.violations.some((v) => v.code === 'ungrounded_fact' && v.evidence === '乙-1')).toBe(true)
  })
})
