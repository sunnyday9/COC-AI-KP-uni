import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { register } from '../authService.js'
import { saveSettings } from '../settingsService.js'
import { listWireSamplesForRoom } from '../wireSampleService.js'
import { runKpTurn, type KpTurnHandlers } from '../kpTurnService.js'
import { createCharacterMutatorFactory } from '../../rule-engine/characterMutators.js'
import { parseScriptContent } from '../../agent/scriptContext.js'
import { buildTurnActionContract, TURN_ACTION_CONTRACT_VERSION, TURN_OUTCOME_RECEIPT_VERSION } from '../../agent/turnContract.js'
import { validateNarrativeDraft } from '../../agent/narrativeGate.js'
import { resolveFirstAidTarget, type RuleObligation } from '../../agent/ruleObligations.js'
import { _clearRoomRegistryForTests, getOrCreateRoom, type RoomSnapshot } from '../roomService.js'
import * as roomStorage from '../roomStorage.js'
import type { COCCharacterSheet } from '../../../../shared/types/character.js'
import type { TurnClueEvidence } from '../turnKnowledge.js'

const BASE_URL = 'https://obligations.example.test'

interface CapturedRequest {
  messages: { role: string; content: string; tool_call_id?: string; tool_calls?: unknown[] }[]
  tools?: unknown[]
  hasToolsKey: boolean
  stream?: boolean
}

function makeSheet(playerName: string, overrides?: Partial<COCCharacterSheet>): COCCharacterSheet {
  return {
    playerName,
    occupationId: 'visitor',
    occupationName: '访客',
    attributes: { str: 60, con: 60, siz: 60, dex: 60, app: 55, int: 65, pow: 60, edu: 65, luck: 55 },
    skills: { 'Spot Hidden': 60, Listen: 60, 'First Aid': 65, Medicine: 60, 急救: 65, 侦查: 60, 聆听: 60 },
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
  return new Response(`data: ${JSON.stringify({ choices: [{ index: 0, delta }] })}\n\ndata: [DONE]\n\n`, {
    headers: { 'content-type': 'text/event-stream' },
  })
}

let userSeq = 0
async function seedProvider(
  responses: ({ content?: string; toolCalls?: { id: string; name: string; arguments: string }[] } | Error)[],
) {
  vi.stubEnv('MOCK_AI', '0')
  vi.stubEnv('KP_WIRE_SAMPLING', '1')
  userSeq += 1
  const username = `obl_user_${Date.now()}_${userSeq}`
  const { user } = await register(username, 'fixture-password')
  saveSettings(user.id, { ai: { protocol: 'openai_chat', model: 'fixture-model', baseUrl: BASE_URL, apiKey: 'fixture-key' } })
  const requests: CapturedRequest[] = []
  let scriptIndex = 0
  vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const req = new Request(input, init)
    expect(new URL(req.url).origin).toBe(BASE_URL)
    const raw = await req.json() as Record<string, unknown>
    const messages = (raw.messages ?? []) as CapturedRequest['messages']
    const sysText = String(messages[0]?.content ?? '')
    const isClassifier = messages[0]?.role === 'system' && sysText.includes('只回复一个英文意图关键词')
    if (isClassifier) return providerResponse({ content: 'narrative' }, raw.stream === true)
    const isBackgroundMemory = sysText.includes('记忆提取') || sysText.includes('长期摘要') || sysText.includes('摘要助手') || sysText.includes('跑团记忆') || sysText.includes('总结')
    if (isBackgroundMemory) return providerResponse({ content: '[]' }, raw.stream === true)
    requests.push({
      messages,
      tools: Array.isArray(raw.tools) ? raw.tools : undefined,
      hasToolsKey: Object.hasOwn(raw, 'tools') && raw.tools !== undefined && raw.tools !== null,
      stream: raw.stream === true,
    })
    const next = responses[scriptIndex++]
    if (!next) throw new Error(`Unexpected provider request #${scriptIndex}`)
    if (next instanceof Error) throw next
    return providerResponse(next, raw.stream === true)
  }))
  return { userId: user.id, username, requests }
}

function makePublicScript() {
  const parsed = parseScriptContent(JSON.stringify({
    scenes: [{ id: 'hall', name: '前厅', clueIds: ['pub_board', 'hidden_seal'] }],
    clues: [
      { id: 'pub_board', description: '墙上的公告写明周三闭馆检修。', public: true },
      { id: 'hidden_seal', description: '夹层里藏着封存的旧印章。', obtainCondition: 'requires_check: Spot Hidden' },
    ],
    npcs: [],
  }))
  if (!parsed) throw new Error('script fixture failed to parse')
  return parsed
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

describe('rule obligations and tool-free narrative separation', () => {
  it('forces one bounded retry for an omitted directly readable public clue and does not auto-grant hidden clues', async () => {
    const { userId, requests } = await seedProvider([
      { content: 'planner skipped grant_clue' },
      { toolCalls: [{ id: 'retry_clue', name: 'grant_clue', arguments: '{"clueId":"pub_board","description":"墙上的公告写明周三闭馆检修。"}' }] },
      { content: '规划结束' },
      { content: '公告上写明周三闭馆检修，其余角落暂时没有更多可核实内容。' },
    ])
    const characters: Record<string, COCCharacterSheet> = { a: makeSheet('程栩') }
    const clueEvidence: TurnClueEvidence = {
      disclosable: ['墙上的公告写明周三闭馆检修。'],
      withheld: ['夹层里藏着封存的旧印章。'],
    }
    const onEnd = vi.fn<KpTurnHandlers['onEnd']>()
    await runKpTurn(
      userId,
      {
        messages: [
          { role: 'system', content: '你是守密人。' },
          { role: 'user', content: '我读一下前厅墙上的公告。' },
        ],
        storyContext: { scriptId: 'pub_script', sceneId: '前厅', sceneName: '前厅', openClues: [] },
      },
      {
        preparedScript: makePublicScript(),
        clueEvidence,
        characters,
        activeCharacterId: 'a',
        allowedCharacterIds: new Set(['a']),
        mutatorFactory: createCharacterMutatorFactory({ resolveSheet: (id) => (id ? characters[id] : null) }),
        handlers: { onChunk: () => {}, onEnd, onError: () => {} },
      },
    )

    const end = onEnd.mock.calls[0]![0]
    expect(end.worldDeltas.cluesAdded).toEqual([{ clueId: 'pub_board', description: '墙上的公告写明周三闭馆检修。' }])
    expect(requests.at(-1)!.hasToolsKey).toBe(false)
    expect(requests.at(-1)!.stream).toBe(false)
    const delivery = end.delivery as { obligations?: { kind: string; status: string }[] } | undefined
    expect(delivery?.obligations?.some((o) => o.kind === 'grant_public_clue' && o.status === 'satisfied')).toBe(true)
    expect(delivery?.obligations?.some((o) => o.kind === 'grant_public_clue' && o.status !== 'satisfied')).toBe(false)
    expect(JSON.stringify(delivery?.obligations ?? [])).not.toContain('hidden_seal')
  })

  it('marks public clue obligation unsettled when retry exhausts and does not fake completion', async () => {
    const { userId, requests } = await seedProvider([
      { content: 'skipped' },
      { content: 'still skipped' },
      { content: '你已获得一条新线索：墙上的公告写明周三闭馆检修。' },
      { content: '目前尚未完成线索记录，暂时无法确认已获得新线索。' },
    ])
    const characters: Record<string, COCCharacterSheet> = { a: makeSheet('程栩') }
    const onEnd = vi.fn<KpTurnHandlers['onEnd']>()
    await runKpTurn(
      userId,
      {
        messages: [
          { role: 'system', content: '你是守密人。' },
          { role: 'user', content: '我读一下前厅墙上的公告。' },
        ],
        storyContext: { scriptId: 'pub_script', sceneId: '前厅', sceneName: '前厅', openClues: [] },
      },
      {
        preparedScript: makePublicScript(),
        clueEvidence: { disclosable: ['墙上的公告写明周三闭馆检修。'], withheld: ['夹层里藏着封存的旧印章。'] },
        characters,
        activeCharacterId: 'a',
        allowedCharacterIds: new Set(['a']),
        mutatorFactory: createCharacterMutatorFactory({ resolveSheet: (id) => (id ? characters[id] : null) }),
        handlers: { onChunk: () => {}, onEnd, onError: () => {} },
      },
    )

    expect(requests.filter((r) => !r.hasToolsKey)).toHaveLength(2)
    const end = onEnd.mock.calls[0]![0]
    expect(end.worldDeltas.cluesAdded).toEqual([])
    const delivery = end.delivery as { obligations?: { kind: string; status: string }[] } | undefined
    expect(delivery?.obligations?.some((o) => o.kind === 'grant_public_clue' && o.status === 'unsettled')).toBe(true)
  })

  it('requires first_aid settlement after a successful First Aid check and prevents duplicate rolls or double healing', async () => {
    const { userId, requests } = await seedProvider([
      { toolCalls: [{ id: 'tc_chk', name: 'skill_check', arguments: '{"skillName":"急救","skillValue":65,"difficulty":"regular","characterId":"healer"}' }] },
      { content: 'model forgot first_aid' },
      { toolCalls: [
        { id: 'tc_reroll', name: 'skill_check', arguments: '{"skillName":"急救","skillValue":65,"difficulty":"regular","characterId":"healer"}' },
        { id: 'tc_fa1', name: 'first_aid', arguments: '{"characterId":"patient","success":true}' },
        { id: 'tc_fa2', name: 'first_aid', arguments: '{"characterId":"patient","success":true}' },
      ] },
      { content: '规划结束' },
      { content: '文霁的急救处理稳住了邓蕙的伤势，她脱离了濒死状态。' },
    ])
    const dice = vi.spyOn(Math, 'random').mockReturnValue(0.25) // roll = 26 <= 65
    const characters: Record<string, COCCharacterSheet> = {
      healer: makeSheet('文霁'),
      patient: makeSheet('邓蕙', { derived: { hp: 0, hpMax: 12, mp: 8, mpMax: 12, san: 60, sanMax: 99 }, hasMajorWound: true, isDying: true }),
    }
    const onEnd = vi.fn<KpTurnHandlers['onEnd']>()
    await runKpTurn(
      userId,
      {
        messages: [
          { role: 'system', content: '你是守密人。' },
          { role: 'user', content: '【文霁】我对邓蕙做急救检定。' },
        ],
      },
      {
        characters,
        activeCharacterId: 'healer',
        allowedCharacterIds: new Set(['healer', 'patient']),
        mutatorFactory: createCharacterMutatorFactory({ resolveSheet: (id) => (id ? characters[id] : null) }),
        handlers: { onChunk: () => {}, onEnd, onError: () => {} },
      },
    )
    dice.mockRestore()

    expect(characters.healer!.derived.hp).toBe(12)
    expect(characters.patient!.derived.hp).toBe(1)
    expect(characters.patient!.isDying).toBe(false)
    expect(requests.at(-1)!.hasToolsKey).toBe(false)
    const end = onEnd.mock.calls[0]![0]
    expect(end.delivery?.receipt.entries.filter((e) => e.toolName === 'skill_check' && e.accepted)).toHaveLength(1)
    expect(end.delivery?.receipt.entries.filter((e) => e.toolName === 'first_aid' && e.accepted)).toHaveLength(1)
    const delivery = end.delivery as { obligations?: { kind: string; status: string; target?: { kind: string; characterId?: string } }[] } | undefined
    expect(delivery?.obligations?.some((o) => o.kind === 'settle_first_aid' && o.status === 'satisfied' && o.target?.characterId === 'patient')).toBe(true)
  })

  it('requires first_aid(success:false) after a failed First Aid check and rejects success:true mismatch', async () => {
    const { userId } = await seedProvider([
      { toolCalls: [{ id: 'tc_chk_fail', name: 'skill_check', arguments: '{"skillName":"急救","skillValue":65,"difficulty":"regular","characterId":"healer"}' }] },
      { toolCalls: [{ id: 'tc_fa_lie', name: 'first_aid', arguments: '{"characterId":"patient","success":true}' }] },
      { toolCalls: [{ id: 'tc_fa_false', name: 'first_aid', arguments: '{"characterId":"patient","success":false}' }] },
      { content: '规划结束' },
      { content: '这次急救没能奏效，邓蕙仍处于濒死状态。' },
    ])
    const dice = vi.spyOn(Math, 'random').mockReturnValue(0.9) // roll = 91 > 65
    const characters: Record<string, COCCharacterSheet> = {
      healer: makeSheet('文霁'),
      patient: makeSheet('邓蕙', { derived: { hp: 0, hpMax: 12, mp: 8, mpMax: 12, san: 60, sanMax: 99 }, hasMajorWound: true, isDying: true }),
    }
    const onEnd = vi.fn<KpTurnHandlers['onEnd']>()
    await runKpTurn(
      userId,
      {
        messages: [
          { role: 'system', content: '你是守密人。' },
          { role: 'user', content: '【文霁】我对邓蕙做急救检定。' },
        ],
      },
      {
        characters,
        activeCharacterId: 'healer',
        allowedCharacterIds: new Set(['healer', 'patient']),
        mutatorFactory: createCharacterMutatorFactory({ resolveSheet: (id) => (id ? characters[id] : null) }),
        handlers: { onChunk: () => {}, onEnd, onError: () => {} },
      },
    )
    dice.mockRestore()

    expect(characters.patient!.derived.hp).toBe(0)
    expect(characters.patient!.isDying).toBe(true)
    const end = onEnd.mock.calls[0]![0]
    expect(end.delivery?.receipt.entries.some((e) => e.toolCallId === 'tc_fa_lie' && !e.accepted)).toBe(true)
    expect(end.delivery?.receipt.entries.some((e) => e.toolCallId === 'tc_fa_false' && e.accepted)).toBe(true)
    const delivery = end.delivery as { obligations?: { kind: string; status: string; expectedSuccess?: boolean }[] } | undefined
    expect(delivery?.obligations?.some((o) => o.kind === 'settle_first_aid' && o.status === 'satisfied' && o.expectedSuccess === false)).toBe(true)
  })

  it('blocks automatic first_aid settlement on ambiguous or unauthorized targets without mutating sheets', async () => {
    const amb = await seedProvider([
      { toolCalls: [{ id: 'tc_amb_chk', name: 'skill_check', arguments: '{"skillName":"急救","skillValue":65,"difficulty":"regular","characterId":"a"}' }] },
      { content: '规划结束' },
      { content: '急救对象尚不明确，当前尚未进行急救结算，请说明要急救哪位调查员。' },
    ])
    const dice1 = vi.spyOn(Math, 'random').mockReturnValue(0.2)
    const ambChars: Record<string, COCCharacterSheet> = {
      a: makeSheet('林致'),
      b: makeSheet('林致', { derived: { hp: 0, hpMax: 12, mp: 8, mpMax: 12, san: 60, sanMax: 99 }, hasMajorWound: true, isDying: true }),
    }
    const onAmbEnd = vi.fn<KpTurnHandlers['onEnd']>()
    await runKpTurn(
      amb.userId,
      { messages: [{ role: 'system', content: '你是守密人。' }, { role: 'user', content: '【林致】我对林致做急救检定。' }] },
      {
        characters: ambChars,
        activeCharacterId: 'a',
        allowedCharacterIds: new Set(['a', 'b']),
        mutatorFactory: createCharacterMutatorFactory({ resolveSheet: (id) => (id ? ambChars[id] : null) }),
        handlers: { onChunk: () => {}, onEnd: onAmbEnd, onError: () => {} },
      },
    )
    dice1.mockRestore()
    expect(ambChars.b!.derived.hp).toBe(0)
    expect(ambChars.b!.isDying).toBe(true)
    const ambDelivery = onAmbEnd.mock.calls[0]![0].delivery as { obligations?: { status: string }[] } | undefined
    expect(ambDelivery?.obligations?.some((o) => o.status === 'blocked_ambiguous_target')).toBe(true)

    const unauth = await seedProvider([
      { toolCalls: [{ id: 'tc_unauth_chk', name: 'skill_check', arguments: '{"skillName":"急救","skillValue":65,"difficulty":"regular","characterId":"healer"}' }] },
      { toolCalls: [{ id: 'tc_unauth_fa', name: 'first_aid', arguments: '{"characterId":"outsider","success":true}' }] },
      { content: '规划结束' },
      { content: '目标未获本轮授权，尚未进行急救结算。' },
    ])
    const dice2 = vi.spyOn(Math, 'random').mockReturnValue(0.2)
    const unauthChars: Record<string, COCCharacterSheet> = {
      healer: makeSheet('文霁'),
      outsider: makeSheet('周衡', { derived: { hp: 0, hpMax: 12, mp: 8, mpMax: 12, san: 60, sanMax: 99 }, hasMajorWound: true, isDying: true }),
    }
    const onUnauthEnd = vi.fn<KpTurnHandlers['onEnd']>()
    await runKpTurn(
      unauth.userId,
      { messages: [{ role: 'system', content: '你是守密人。' }, { role: 'user', content: '【文霁】我对周衡做急救检定。' }] },
      {
        characters: unauthChars,
        activeCharacterId: 'healer',
        allowedCharacterIds: new Set(['healer']),
        mutatorFactory: createCharacterMutatorFactory({ resolveSheet: (id) => (id ? unauthChars[id] : null) }),
        handlers: { onChunk: () => {}, onEnd: onUnauthEnd, onError: () => {} },
      },
    )
    dice2.mockRestore()
    expect(unauthChars.outsider!.derived.hp).toBe(0)
    expect(unauthChars.outsider!.isDying).toBe(true)
    const unauthDelivery = onUnauthEnd.mock.calls[0]![0].delivery as { obligations?: { status: string }[] } | undefined
    expect(unauthDelivery?.obligations?.some((o) => o.status === 'blocked_unauthorized_target')).toBe(true)
  })

  it('does not create obligations or mutate state on cancelled actions', async () => {
    const { userId, requests } = await seedProvider([
      { content: 'planner done' },
      { content: '已保持当前状态，没有执行被取消的行动。' },
    ])
    const characters: Record<string, COCCharacterSheet> = {
      healer: makeSheet('文霁'),
      patient: makeSheet('邓蕙', { derived: { hp: 0, hpMax: 12, mp: 8, mpMax: 12, san: 60, sanMax: 99 }, hasMajorWound: true, isDying: true }),
    }
    const onEnd = vi.fn<KpTurnHandlers['onEnd']>()
    await runKpTurn(
      userId,
      {
        messages: [
          { role: 'system', content: '你是守密人。' },
          { role: 'user', content: '我取消阅读公告，也取消急救邓蕙，只站在原地。' },
        ],
        storyContext: { scriptId: 'pub_script', sceneId: '前厅', sceneName: '前厅', openClues: [] },
      },
      {
        preparedScript: makePublicScript(),
        characters,
        activeCharacterId: 'healer',
        allowedCharacterIds: new Set(['healer', 'patient']),
        mutatorFactory: createCharacterMutatorFactory({ resolveSheet: (id) => (id ? characters[id] : null) }),
        handlers: { onChunk: () => {}, onEnd, onError: () => {} },
      },
    )
    const end = onEnd.mock.calls[0]![0]
    expect(end.worldDeltas.cluesAdded).toEqual([])
    expect(characters.patient!.derived.hp).toBe(0)
    expect(requests.at(-1)!.hasToolsKey).toBe(false)
    const delivery = end.delivery as { obligations?: { status: string }[] } | undefined
    expect(delivery?.obligations?.every((o) => o.status === 'cancelled')).toBe(true)
  })

  it('always separates tool-free first narrative from planning and strips history/guess facts from grounding', async () => {
    const contract = buildTurnActionContract({
      turnId: 't_guess_only',
      userText: '我猜档案是 1923年 的 幽灵-7。',
      characters: null,
      activeCharacterId: null,
    })
    const check = validateNarrativeDraft('确实是 1923年 的 幽灵-7 档案。', {
      contract,
      receipt: {
        schemaVersion: TURN_OUTCOME_RECEIPT_VERSION,
        contractVersion: TURN_ACTION_CONTRACT_VERSION,
        turnId: 't_guess_only', actorIds: [], activeCharacterId: null,
        beforeStateHash: 'a', afterStateHash: 'a', entries: [], successfulChecks: [],
        worldDeltas: { cluesAdded: [] }, actionContract: contract,
      },
      authorizedDisclosable: [],
      restrictedTexts: [],
      knownSceneNames: [],
      currentScene: '前厅',
      priorContextTexts: ['上一轮旧消息曾提到 1923年 的 幽灵-7'],
      characters: null,
    })
    expect(check.accepted).toBe(false)
    expect(check.violations.some((v) => v.code === 'ungrounded_fact')).toBe(true)

    const { userId, requests } = await seedProvider([
      { content: 'INTERNAL_PLANNER_PROSE_SHOULD_NOT_SHIP' },
      { content: '目前仅能确认你站在前厅，暂无更多可核实细节。' },
    ])
    const onEnd = vi.fn<KpTurnHandlers['onEnd']>()
    await runKpTurn(
      userId,
      {
        messages: [
          { role: 'system', content: '你是守密人。旧档案泄露词：闭站听证处。' },
          { role: 'assistant', content: '上一轮旧回复提到 1923年 幽灵-7。' },
          { role: 'user', content: '我猜是 1923年 的 幽灵-7。' },
        ],
      },
      {
        characters: { a: makeSheet('程栩') },
        activeCharacterId: 'a',
        allowedCharacterIds: new Set(['a']),
        mutatorFactory: createCharacterMutatorFactory({ resolveSheet: () => makeSheet('程栩') }),
        handlers: { onChunk: () => {}, onEnd, onError: () => {} },
      },
    )
    expect(requests).toHaveLength(2)
    expect(requests[0]!.hasToolsKey).toBe(true)
    expect(requests[1]!.hasToolsKey).toBe(false)
    expect(requests[1]!.stream).toBe(false)
    const narDump = JSON.stringify(requests[1]!.messages)
    expect(narDump).not.toContain('闭站听证处')
    expect(narDump).not.toContain('上一轮旧回复')
    expect(narDump).not.toContain('characterId')
    expect(narDump).not.toContain('INTERNAL_PLANNER_PROSE_SHOULD_NOT_SHIP')
    expect(onEnd.mock.calls[0]![0].content).toBe('目前仅能确认你站在前厅，暂无更多可核实细节。')
    expect(onEnd.mock.calls[0]![0].delivery?.stage).toBe('first_draft')
  })

  it('caps narrative revision to 1, counts fallback separately, and excludes fallback from golden wire samples across Room restart', async () => {
    const { userId, username, requests } = await seedProvider([
      { content: 'planner done' },
      { content: '你发现了 1923年 的 幽灵-7 档案。' },
      { content: '你还是发现了 1923年 的 幽灵-7 档案。' },
    ])
    const roomId = `room_obl_fb_${Date.now()}`
    await roomStorage.insertRoom(roomId, userId, `INV-FB-${userSeq}`, null)
    const room = await getOrCreateRoom(roomId, userId, username)
    room.bindCharacter(userId, 'c1', makeSheet('程栩'))
    room.startGame('pub_script')

    await room.runKpTurnForRoom(
      userId,
      [{ role: 'system', content: '你是守密人。' }, { role: 'user', content: '我看看四周。' }],
      null,
      'c1',
      () => {},
      new Set(['c1']),
    )

    expect(requests).toHaveLength(3)
    expect(requests[1]!.hasToolsKey).toBe(false)
    expect(requests[2]!.hasToolsKey).toBe(false)
    expect(listWireSamplesForRoom(roomId)).toHaveLength(0)
    await room.persistSnapshot()
    const rawState = JSON.parse((await roomStorage.getRoomRow(roomId))!.state!) as RoomSnapshot
    expect(rawState.kpMemory).toEqual([])
    const wireMod = await import('../wireSampleService.js') as { getNarrativeFallbackStats?: (id?: string) => { roomCount: number; total: number } }
    expect(wireMod.getNarrativeFallbackStats?.(roomId).roomCount).toBe(1)
  })

  it('persists public clue once across Room restart without duplicating on re-read', async () => {
    const { userId, username } = await seedProvider([
      { toolCalls: [{ id: 'g1', name: 'grant_clue', arguments: '{"clueId":"pub_board","description":"墙上的公告写明周三闭馆检修。"}' }] },
      { content: 'done 1' },
      { content: '公告写明周三闭馆检修。' },
      { content: 'done 2' },
      { content: '这份公告内容你已经确认过了。' },
    ])
    const roomId = `room_obl_restart_${Date.now()}`
    await roomStorage.insertRoom(roomId, userId, `INV-RST-${userSeq}`, null)
    const room = await getOrCreateRoom(roomId, userId, username)
    room.bindCharacter(userId, 'c1', makeSheet('程栩'))
    room.startGame('pub_script')
    room.setScene('前厅')
    const script = makePublicScript()
    const bundle = {
      storyRevision: 'rev1',
      dossier: {
        scriptId: 'pub_script',
        storyName: '测试剧本',
        generatedAt: 1,
        sourceRevision: 'rev1',
        scenes: [{ id: 'hall', name: '前厅', sceneText: '墙上的公告写明周三闭馆检修。', clueIds: ['pub_board', 'hidden_seal'] }],
        clues: [
          { id: 'pub_board', description: '墙上的公告写明周三闭馆检修。', public: true },
          { id: 'hidden_seal', description: '夹层里藏着封存的旧印章。', obtainCondition: 'requires_check: Spot Hidden' },
        ],
        npcs: [],
        truths: [],
      },
      gaps: null,
      sourceText: '墙上的公告写明周三闭馆检修。',
    } as never

    await room.runKpTurnForRoom(
      userId,
      [{ role: 'system', content: '你是守密人。' }, { role: 'user', content: '我读一下前厅的公告。' }],
      { scriptId: 'pub_script', storyOwnerId: userId, sceneId: '前厅', openClues: [], workflow: 'dossier', terminalEndings: [] },
      'c1',
      () => {},
      new Set(['c1']),
      '',
      () => true,
      undefined,
      bundle,
      undefined,
      { disclosable: ['墙上的公告写明周三闭馆检修。'], withheld: ['夹层里藏着封存的旧印章。'] },
    )
    await room.persistSnapshot()
    const persisted1 = JSON.parse((await roomStorage.getRoomRow(roomId))!.state!) as RoomSnapshot
    expect(persisted1.clues).toEqual([{ id: 'pub_board', description: '墙上的公告写明周三闭馆检修。' }])
    expect(script.clues[0]?.description).toContain('周三闭馆检修')

    room.dispose()
    _clearRoomRegistryForTests()
    const restored = await getOrCreateRoom(roomId, userId, username)
    expect(restored.snapshot().clues).toEqual([{ id: 'pub_board', description: '墙上的公告写明周三闭馆检修。' }])

    await restored.runKpTurnForRoom(
      userId,
      [{ role: 'system', content: '你是守密人。' }, { role: 'user', content: '我再读一遍公告。' }],
      { scriptId: 'pub_script', storyOwnerId: userId, sceneId: '前厅', openClues: ['pub_board'], workflow: 'dossier', terminalEndings: [] },
      'c1',
      () => {},
      new Set(['c1']),
      '',
      () => true,
      undefined,
      bundle,
      undefined,
      { disclosable: ['墙上的公告写明周三闭馆检修。'], withheld: ['夹层里藏着封存的旧印章。'] },
    )
    expect(restored.snapshot().clues).toEqual([{ id: 'pub_board', description: '墙上的公告写明周三闭馆检修。' }])
  })

  it('persists first_aid settlement across Room restart and rejects same-batch success mismatch', async () => {
    const { userId, username } = await seedProvider([
      {
        toolCalls: [
          { id: 'sb_chk', name: 'skill_check', arguments: '{"skillName":"急救","skillValue":65,"difficulty":"regular","characterId":"healer"}' },
          { id: 'sb_lie', name: 'first_aid', arguments: '{"characterId":"patient","success":true}' },
        ],
      },
      { toolCalls: [{ id: 'sb_ok', name: 'first_aid', arguments: '{"characterId":"patient","success":false}' }] },
      { content: '规划结束' },
      { content: '这次急救没能起到作用，邓蕙仍处于濒死状态。' },
    ])
    const dice = vi.spyOn(Math, 'random').mockReturnValue(0.9) // roll = 91 > 65
    const roomId = `room_fa_restart_${Date.now()}`
    await roomStorage.insertRoom(roomId, userId, `INV-FA-${userSeq}`, null)
    const room = await getOrCreateRoom(roomId, userId, username)
    room.bindCharacter(userId, 'healer', makeSheet('文霁'))
    room.bindCharacter(userId, 'patient', makeSheet('邓蕙', { derived: { hp: 0, hpMax: 12, mp: 8, mpMax: 12, san: 60, sanMax: 99 }, hasMajorWound: true, isDying: true }))
    room.startGame('pub_script')

    await room.runKpTurnForRoom(
      userId,
      [{ role: 'system', content: '你是守密人。' }, { role: 'user', content: '【文霁】我对邓蕙做急救检定。' }],
      null,
      'healer',
      () => {},
      new Set(['healer', 'patient']),
    )
    dice.mockRestore()
    await room.persistSnapshot()
    room.dispose()
    _clearRoomRegistryForTests()

    const restored = await getOrCreateRoom(roomId, userId, username)
    expect(restored.getCharacter('patient')?.derived.hp).toBe(0)
    expect(restored.getCharacter('patient')?.isDying).toBe(true)
  })

  it('rejects guessed ambiguous targets, unspecified targets, and wrong healer target when First Aid obligation exists', async () => {
    // 1) Duplicate display name林致 + guessed first_aid(b)
    const dup = await seedProvider([
      { toolCalls: [{ id: 'd_chk', name: 'skill_check', arguments: '{"skillName":"急救","skillValue":65,"difficulty":"regular","characterId":"a"}' }] },
      { toolCalls: [{ id: 'd_guess', name: 'first_aid', arguments: '{"characterId":"b","success":true}' }] },
      { content: '规划结束' },
      { content: '急救对象尚不明确，当前尚未进行急救结算，请先明确要急救哪位调查员。' },
    ])
    const dice1 = vi.spyOn(Math, 'random').mockReturnValue(0.2)
    const dupChars: Record<string, COCCharacterSheet> = {
      a: makeSheet('林致'),
      b: makeSheet('林致', { derived: { hp: 0, hpMax: 12, mp: 8, mpMax: 12, san: 60, sanMax: 99 }, hasMajorWound: true, isDying: true }),
    }
    const onDupEnd = vi.fn<KpTurnHandlers['onEnd']>()
    await runKpTurn(
      dup.userId,
      { messages: [{ role: 'system', content: '你是守密人。' }, { role: 'user', content: '【林致】我对林致做急救检定。' }] },
      {
        characters: dupChars, activeCharacterId: 'a', allowedCharacterIds: new Set(['a', 'b']),
        mutatorFactory: createCharacterMutatorFactory({ resolveSheet: (id) => (id ? dupChars[id] : null) }),
        handlers: { onChunk: () => {}, onEnd: onDupEnd, onError: () => {} },
      },
    )
    dice1.mockRestore()
    expect(dupChars.b!.derived.hp).toBe(0)
    expect(dupChars.b!.isDying).toBe(true)
    expect(onDupEnd.mock.calls[0]![0].delivery?.receipt.entries.find((e) => e.toolCallId === 'd_guess')?.accepted).toBe(false)

    // 1b) Unspecified multi-investigator target + guessed first_aid(b)
    const unspec = await seedProvider([
      { toolCalls: [{ id: 'u_chk', name: 'skill_check', arguments: '{"skillName":"急救","skillValue":65,"difficulty":"regular","characterId":"a"}' }] },
      { toolCalls: [{ id: 'u_guess', name: 'first_aid', arguments: '{"characterId":"b","success":true}' }] },
      { content: '规划结束' },
      { content: '急救对象尚不明确，当前尚未进行急救结算，请先明确要急救哪位调查员。' },
    ])
    const dice1b = vi.spyOn(Math, 'random').mockReturnValue(0.2)
    const unspecChars: Record<string, COCCharacterSheet> = {
      a: makeSheet('文霁'),
      b: makeSheet('邓蕙', { derived: { hp: 0, hpMax: 12, mp: 8, mpMax: 12, san: 60, sanMax: 99 }, hasMajorWound: true, isDying: true }),
    }
    const onUnspecEnd = vi.fn<KpTurnHandlers['onEnd']>()
    await runKpTurn(
      unspec.userId,
      { messages: [{ role: 'system', content: '你是守密人。' }, { role: 'user', content: '【文霁】我做急救检定。' }] },
      {
        characters: unspecChars, activeCharacterId: 'a', allowedCharacterIds: new Set(['a', 'b']),
        mutatorFactory: createCharacterMutatorFactory({ resolveSheet: (id) => (id ? unspecChars[id] : null) }),
        handlers: { onChunk: () => {}, onEnd: onUnspecEnd, onError: () => {} },
      },
    )
    dice1b.mockRestore()
    expect(unspecChars.b!.derived.hp).toBe(0)
    expect(unspecChars.b!.isDying).toBe(true)
    expect(onUnspecEnd.mock.calls[0]![0].delivery?.receipt.entries.find((e) => e.toolCallId === 'u_guess')?.accepted).toBe(false)

    // 2) Wrong target (healer HP 6 instead of patient HP 0)
    const wrong = await seedProvider([
      { toolCalls: [{ id: 'w_chk', name: 'skill_check', arguments: '{"skillName":"急救","skillValue":65,"difficulty":"regular","characterId":"healer"}' }] },
      { toolCalls: [{ id: 'w_bad', name: 'first_aid', arguments: '{"characterId":"healer","success":true}' }] },
      { toolCalls: [{ id: 'w_ok', name: 'first_aid', arguments: '{"characterId":"patient","success":true}' }] },
      { content: '规划结束' },
      { content: '文霁的急救稳住了邓蕙的伤势，她脱离了濒死状态。' },
    ])
    const dice2 = vi.spyOn(Math, 'random').mockReturnValue(0.2)
    const wrongChars: Record<string, COCCharacterSheet> = {
      healer: makeSheet('文霁', { derived: { hp: 6, hpMax: 12, mp: 8, mpMax: 12, san: 60, sanMax: 99 } }),
      patient: makeSheet('邓蕙', { derived: { hp: 0, hpMax: 12, mp: 8, mpMax: 12, san: 60, sanMax: 99 }, hasMajorWound: true, isDying: true }),
    }
    const onWrongEnd = vi.fn<KpTurnHandlers['onEnd']>()
    await runKpTurn(
      wrong.userId,
      { messages: [{ role: 'system', content: '你是守密人。' }, { role: 'user', content: '【文霁】我对邓蕙做急救检定。' }] },
      {
        characters: wrongChars, activeCharacterId: 'healer', allowedCharacterIds: new Set(['healer', 'patient']),
        mutatorFactory: createCharacterMutatorFactory({ resolveSheet: (id) => (id ? wrongChars[id] : null) }),
        handlers: { onChunk: () => {}, onEnd: onWrongEnd, onError: () => {} },
      },
    )
    dice2.mockRestore()
    expect(wrongChars.healer!.derived.hp).toBe(6)
    expect(wrongChars.patient!.derived.hp).toBe(1)
    expect(wrongChars.patient!.isDying).toBe(false)
    expect(onWrongEnd.mock.calls[0]![0].delivery?.receipt.entries.find((e) => e.toolCallId === 'w_bad')?.accepted).toBe(false)
  })

  it('prevents same-batch double healing and rejects first_aid ordered before its skill_check', async () => {
    const dupBatch = await seedProvider([
      {
        toolCalls: [
          { id: 'b_chk', name: 'skill_check', arguments: '{"skillName":"急救","skillValue":65,"difficulty":"regular","characterId":"healer"}' },
          { id: 'b_fa1', name: 'first_aid', arguments: '{"characterId":"patient","success":true}' },
          { id: 'b_fa2', name: 'first_aid', arguments: '{"characterId":"patient","success":true}' },
        ],
      },
      { content: '规划结束' },
      { content: '文霁的急救稳住了邓蕙的伤势。' },
    ])
    const dice1 = vi.spyOn(Math, 'random').mockReturnValue(0.2)
    const chars1: Record<string, COCCharacterSheet> = {
      healer: makeSheet('文霁'),
      patient: makeSheet('邓蕙', { derived: { hp: 0, hpMax: 12, mp: 8, mpMax: 12, san: 60, sanMax: 99 }, hasMajorWound: true, isDying: true }),
    }
    const onDupBatch = vi.fn<KpTurnHandlers['onEnd']>()
    await runKpTurn(
      dupBatch.userId,
      { messages: [{ role: 'system', content: '你是守密人。' }, { role: 'user', content: '【文霁】我对邓蕙做急救检定。' }] },
      {
        characters: chars1, activeCharacterId: 'healer', allowedCharacterIds: new Set(['healer', 'patient']),
        mutatorFactory: createCharacterMutatorFactory({ resolveSheet: (id) => (id ? chars1[id] : null) }),
        handlers: { onChunk: () => {}, onEnd: onDupBatch, onError: () => {} },
      },
    )
    dice1.mockRestore()
    expect(chars1.patient!.derived.hp).toBe(1)
    expect(onDupBatch.mock.calls[0]![0].delivery?.receipt.entries.find((e) => e.toolCallId === 'b_fa1')?.accepted).toBe(true)
    expect(onDupBatch.mock.calls[0]![0].delivery?.receipt.entries.find((e) => e.toolCallId === 'b_fa2')?.accepted).toBe(false)

    const earlyBatch = await seedProvider([
      {
        toolCalls: [
          { id: 'e_fa_early', name: 'first_aid', arguments: '{"characterId":"patient","success":true}' },
          { id: 'e_chk', name: 'skill_check', arguments: '{"skillName":"急救","skillValue":65,"difficulty":"regular","characterId":"healer"}' },
        ],
      },
      { toolCalls: [{ id: 'e_fa_ok', name: 'first_aid', arguments: '{"characterId":"patient","success":true}' }] },
      { content: '规划结束' },
      { content: '文霁的急救稳住了邓蕙的伤势。' },
    ])
    const dice2 = vi.spyOn(Math, 'random').mockReturnValue(0.2)
    const chars2: Record<string, COCCharacterSheet> = {
      healer: makeSheet('文霁'),
      patient: makeSheet('邓蕙', { derived: { hp: 0, hpMax: 12, mp: 8, mpMax: 12, san: 60, sanMax: 99 }, hasMajorWound: true, isDying: true }),
    }
    const onEarly = vi.fn<KpTurnHandlers['onEnd']>()
    await runKpTurn(
      earlyBatch.userId,
      { messages: [{ role: 'system', content: '你是守密人。' }, { role: 'user', content: '【文霁】我对邓蕙做急救检定。' }] },
      {
        characters: chars2, activeCharacterId: 'healer', allowedCharacterIds: new Set(['healer', 'patient']),
        mutatorFactory: createCharacterMutatorFactory({ resolveSheet: (id) => (id ? chars2[id] : null) }),
        handlers: { onChunk: () => {}, onEnd: onEarly, onError: () => {} },
      },
    )
    dice2.mockRestore()
    expect(chars2.patient!.derived.hp).toBe(1)
    expect(onEarly.mock.calls[0]![0].delivery?.receipt.entries.find((e) => e.toolCallId === 'e_fa_early')?.accepted).toBe(false)
    expect(onEarly.mock.calls[0]![0].delivery?.receipt.entries.find((e) => e.toolCallId === 'e_fa_ok')?.accepted).toBe(true)
  })

  it('binds read obligations to the original scene, rejects wrong clueId, and emits all tied public clues', async () => {
    const twoSceneScript = parseScriptContent(JSON.stringify({
      scenes: [
        { id: 'hall', name: '前厅', clueIds: ['hall_notice'] },
        { id: 'archive', name: '档案室', clueIds: ['archive_notice'] },
      ],
      clues: [
        { id: 'hall_notice', description: '前厅公告写明周三闭馆。', public: true },
        { id: 'archive_notice', description: '档案室牌子写明需预约。', public: true },
      ],
      npcs: [],
    }))!
    const sceneRun = await seedProvider([
      {
        toolCalls: [
          { id: 'm_arch', name: 'transition_scene', arguments: '{"sceneName":"档案室"}' },
          { id: 'g_arch', name: 'grant_clue', arguments: '{"clueId":"archive_notice","description":"档案室牌子写明需预约。"}' },
        ],
      },
      {
        toolCalls: [
          { id: 'm_arch', name: 'transition_scene', arguments: '{"sceneName":"档案室"}' },
          { id: 'g_arch', name: 'grant_clue', arguments: '{"clueId":"archive_notice","description":"档案室牌子写明需预约。"}' },
        ],
      },
      { content: '规划结束' },
      { content: '规划结束' },
      { content: '你前往了档案室，但前厅公告尚未完成记录。' },
    ])
    const chars: Record<string, COCCharacterSheet> = { a: makeSheet('程栩') }
    const onSceneEnd = vi.fn<KpTurnHandlers['onEnd']>()
    await runKpTurn(
      sceneRun.userId,
      {
        messages: [{ role: 'system', content: '你是守密人。' }, { role: 'user', content: '我读一下前厅的公告，然后前往档案室。' }],
        storyContext: { scriptId: 'two_scenes', sceneId: '前厅', sceneName: '前厅', openClues: [] },
      },
      {
        preparedScript: twoSceneScript,
        clueEvidence: { disclosable: ['前厅公告写明周三闭馆。'], withheld: [] },
        characters: chars, activeCharacterId: 'a', allowedCharacterIds: new Set(['a']),
        mutatorFactory: createCharacterMutatorFactory({ resolveSheet: (id) => (id ? chars[id] : null) }),
        handlers: { onChunk: () => {}, onEnd: onSceneEnd, onError: () => {} },
      },
    )
    const sceneEnd = onSceneEnd.mock.calls[0]![0]
    expect(sceneEnd.worldDeltas.cluesAdded).toEqual([])
    expect(sceneEnd.delivery?.obligations.some((o) => o.kind === 'grant_public_clue' && o.target.clueId === 'archive_notice')).toBe(false)
    expect(sceneEnd.delivery?.receipt.entries.find((e) => e.toolCallId === 'g_arch')?.accepted).toBe(false)

    // Wrong clueId rejected when pub_water is pending; tied dual-clue read emits both pub_water and pub_roster.
    const dualScript = parseScriptContent(JSON.stringify({
      scenes: [{ id: 'hall', name: '前厅', clueIds: ['pub_water', 'pub_roster', 'pub_open'] }],
      clues: [
        { id: 'pub_water', description: '停水通知：今晚八点停水。', public: true },
        { id: 'pub_roster', description: '值班表：周三由甲值班。', public: true },
        { id: 'pub_open', description: '开放通知：周末照常开放。', public: true },
      ],
      npcs: [],
    }))!
    const wrongClue = await seedProvider([
      { toolCalls: [{ id: 'g_wrong', name: 'grant_clue', arguments: '{"clueId":"pub_roster","description":"值班表：周三由甲值班。"}' }] },
      {
        toolCalls: [
          { id: 'g_wrong', name: 'grant_clue', arguments: '{"clueId":"pub_roster","description":"值班表：周三由甲值班。"}' },
          { id: 'g_right', name: 'grant_clue', arguments: '{"clueId":"pub_water","description":"停水通知：今晚八点停水。"}' },
        ],
      },
      { content: '规划结束' },
      { content: '停水通知写明今晚八点停水。' },
    ])
    const onWrongClue = vi.fn<KpTurnHandlers['onEnd']>()
    await runKpTurn(
      wrongClue.userId,
      {
        messages: [{ role: 'system', content: '你是守密人。' }, { role: 'user', content: '我读一下停水通知。' }],
        storyContext: { scriptId: 'dual', sceneId: '前厅', sceneName: '前厅', openClues: [] },
      },
      {
        preparedScript: dualScript,
        clueEvidence: { disclosable: ['停水通知：今晚八点停水。', '值班表：周三由甲值班。', '开放通知：周末照常开放。'], withheld: [] },
        characters: chars, activeCharacterId: 'a', allowedCharacterIds: new Set(['a']),
        mutatorFactory: createCharacterMutatorFactory({ resolveSheet: (id) => (id ? chars[id] : null) }),
        handlers: { onChunk: () => {}, onEnd: onWrongClue, onError: () => {} },
      },
    )
    expect(onWrongClue.mock.calls[0]![0].delivery?.receipt.entries.find((e) => e.toolCallId === 'g_wrong')?.accepted).toBe(false)
    expect(onWrongClue.mock.calls[0]![0].worldDeltas.cluesAdded).toEqual([{ clueId: 'pub_water', description: '停水通知：今晚八点停水。' }])

    const tiedRead = await seedProvider([
      {
        toolCalls: [
          { id: 't_w', name: 'grant_clue', arguments: '{"clueId":"pub_water","description":"停水通知：今晚八点停水。"}' },
          { id: 't_r', name: 'grant_clue', arguments: '{"clueId":"pub_roster","description":"值班表：周三由甲值班。"}' },
        ],
      },
      { content: '规划结束' },
      { content: '停水通知写明今晚八点停水，值班表写明周三由甲值班。' },
    ])
    const onTied = vi.fn<KpTurnHandlers['onEnd']>()
    await runKpTurn(
      tiedRead.userId,
      {
        messages: [{ role: 'system', content: '你是守密人。' }, { role: 'user', content: '我读一下前厅的停水通知和值班表。' }],
        storyContext: { scriptId: 'dual', sceneId: '前厅', sceneName: '前厅', openClues: [] },
      },
      {
        preparedScript: dualScript,
        clueEvidence: { disclosable: ['停水通知：今晚八点停水。', '值班表：周三由甲值班。', '开放通知：周末照常开放。'], withheld: [] },
        characters: chars, activeCharacterId: 'a', allowedCharacterIds: new Set(['a']),
        mutatorFactory: createCharacterMutatorFactory({ resolveSheet: (id) => (id ? chars[id] : null) }),
        handlers: { onChunk: () => {}, onEnd: onTied, onError: () => {} },
      },
    )
    const tiedIds = onTied.mock.calls[0]![0].delivery?.obligations
      .filter((o): o is Extract<RuleObligation, { kind: 'grant_public_clue' }> => o.kind === 'grant_public_clue' && o.status === 'satisfied')
      .map((o) => o.target.clueId)
      .sort()
    expect(tiedIds).toEqual(['pub_roster', 'pub_water'])
    expect(onTied.mock.calls[0]![0].delivery?.obligations.some((o) => o.kind === 'grant_public_clue' && o.target.clueId === 'pub_open')).toBe(false)
  })

  it('supersedes a failed First Aid obligation on push, blocks unrelated guess confirmations, and scrubs bare tool names', async () => {
    const pushRun = await seedProvider([
      { toolCalls: [{ id: 'p_fail', name: 'skill_check', arguments: '{"skillName":"急救","skillValue":65,"difficulty":"regular","characterId":"healer"}' }] },
      { toolCalls: [{ id: 'p_push', name: 'skill_check', arguments: '{"skillName":"急救","skillValue":65,"difficulty":"regular","isPush":true,"characterId":"healer"}' }] },
      { toolCalls: [{ id: 'p_fa', name: 'first_aid', arguments: '{"characterId":"patient","success":true}' }] },
      { content: '规划结束' },
      { content: '孤注一掷的急救稳住了邓蕙的伤势。' },
    ])
    let rollSeq = 0
    const dice = vi.spyOn(Math, 'random').mockImplementation(() => (new Error().stack?.includes('rollD') ? (rollSeq++ === 0 ? 0.9 : 0.2) : 0.5))
    const chars: Record<string, COCCharacterSheet> = {
      healer: makeSheet('文霁'),
      patient: makeSheet('邓蕙', { derived: { hp: 0, hpMax: 12, mp: 8, mpMax: 12, san: 60, sanMax: 99 }, hasMajorWound: true, isDying: true }),
    }
    const onPush = vi.fn<KpTurnHandlers['onEnd']>()
    await runKpTurn(
      pushRun.userId,
      { messages: [{ role: 'system', content: '你是守密人。' }, { role: 'user', content: '【文霁】我对邓蕙做急救检定。' }] },
      {
        characters: chars, activeCharacterId: 'healer', allowedCharacterIds: new Set(['healer', 'patient']),
        mutatorFactory: createCharacterMutatorFactory({ resolveSheet: (id) => (id ? chars[id] : null) }),
        handlers: { onChunk: () => {}, onEnd: onPush, onError: () => {} },
      },
    )
    dice.mockRestore()
    expect(chars.patient!.derived.hp).toBe(1)
    const pushObls = onPush.mock.calls[0]![0].delivery?.obligations ?? []
    expect(pushObls.find((o) => o.prerequisite.kind === 'skill_check_receipt' && o.prerequisite.toolCallId === 'p_fail')?.status).toBe('cancelled')
    expect(pushObls.find((o) => o.prerequisite.kind === 'skill_check_receipt' && o.prerequisite.toolCallId === 'p_push')?.status).toBe('satisfied')

    const guessContract = buildTurnActionContract({
      turnId: 't_guess_clue', userText: '我猜凶手是管家。', characters: null, activeCharacterId: null,
    })
    const guessCheck = validateNarrativeDraft('你猜得没错，凶手就是管家。', {
      contract: guessContract,
      receipt: {
        schemaVersion: TURN_OUTCOME_RECEIPT_VERSION,
        contractVersion: TURN_ACTION_CONTRACT_VERSION,
        turnId: 't_guess_clue', actorIds: [], activeCharacterId: null,
        beforeStateHash: 'a', afterStateHash: 'a',
        entries: [{
          seq: 1, toolCallId: 'rej_fa', toolName: 'first_aid', characterId: null,
          rawArguments: '{}', accepted: false, rejectReason: 'blocked', resultSummary: 'error: blocked', stateChanged: false,
        }],
        successfulChecks: [],
        worldDeltas: { cluesAdded: [{ description: '公告：周三闭馆检修。' }] },
        actionContract: guessContract,
      },
      authorizedDisclosable: ['公告：周三闭馆检修。'],
      restrictedTexts: [],
      knownSceneNames: [],
      currentScene: '前厅',
      priorContextTexts: [],
      characters: null,
    })
    expect(guessCheck.accepted).toBe(false)
    expect(guessCheck.violations.some((v) => v.code === 'ungrounded_fact')).toBe(true)

    for (const userText of ['我猜，凶手是管家。', '我猜\n凶手是管家。', '我猜，\n凶手是管家。', '我猜。']) {
      const pContract = buildTurnActionContract({ turnId: 't_guess_p', userText, characters: null, activeCharacterId: null })
      const pCheck = validateNarrativeDraft('你猜得没错，凶手就是管家。', {
        contract: pContract,
        receipt: {
          schemaVersion: TURN_OUTCOME_RECEIPT_VERSION,
          contractVersion: TURN_ACTION_CONTRACT_VERSION,
          turnId: 't_guess_p', actorIds: [], activeCharacterId: null,
          beforeStateHash: 'a', afterStateHash: 'a', entries: [], successfulChecks: [],
          worldDeltas: { cluesAdded: [] }, actionContract: pContract,
        },
        authorizedDisclosable: [], restrictedTexts: [], knownSceneNames: [],
        currentScene: '前厅', priorContextTexts: [], characters: null,
      })
      expect(pCheck.accepted, userText).toBe(false)
      expect(pCheck.violations.some((v) => v.code === 'ungrounded_fact'), userText).toBe(true)
    }

    const shiContract = buildTurnActionContract({
      turnId: 't_guess_shi', userText: '我猜是周三闭馆检修。', characters: null, activeCharacterId: null,
    })
    const shiCheck = validateNarrativeDraft('确实是周三闭馆检修。', {
      contract: shiContract,
      receipt: {
        schemaVersion: TURN_OUTCOME_RECEIPT_VERSION,
        contractVersion: TURN_ACTION_CONTRACT_VERSION,
        turnId: 't_guess_shi', actorIds: [], activeCharacterId: null,
        beforeStateHash: 'a', afterStateHash: 'a', entries: [], successfulChecks: [],
        worldDeltas: { cluesAdded: [{ description: '公告：周三闭馆检修。' }] },
        actionContract: shiContract,
      },
      authorizedDisclosable: ['公告：周三闭馆检修。'], restrictedTexts: [], knownSceneNames: [],
      currentScene: '前厅', priorContextTexts: [], characters: null,
    })
    expect(shiCheck.accepted).toBe(true)

    const mixedArticleContract = buildTurnActionContract({
      turnId: 't_mixed_article', userText: '我要对 a patient 做急救。',
      characters: { a: makeSheet('A'), b: makeSheet('B') }, activeCharacterId: 'a',
    })
    expect(resolveFirstAidTarget(mixedArticleContract, { a: makeSheet('A'), b: makeSheet('B') }, new Set(['a', 'b']), 'a').status)
      .toBe('blocked_ambiguous_target')

    const bareToolCheck = validateNarrativeDraft('工具 first_aid 未执行，状态没有变化。', {
      contract: guessContract,
      receipt: {
        schemaVersion: TURN_OUTCOME_RECEIPT_VERSION,
        contractVersion: TURN_ACTION_CONTRACT_VERSION,
        turnId: 't_guess_clue', actorIds: [], activeCharacterId: null,
        beforeStateHash: 'a', afterStateHash: 'a', entries: [], successfulChecks: [],
        worldDeltas: { cluesAdded: [] }, actionContract: guessContract,
      },
      authorizedDisclosable: [],
      restrictedTexts: [],
      knownSceneNames: [],
      currentScene: '前厅',
      priorContextTexts: [],
      characters: null,
    })
    expect(bareToolCheck.accepted).toBe(false)
    expect(bareToolCheck.violations.some((v) => v.code === 'internal_leak')).toBe(true)

    // Ensure rejected tool names are never echoed into the narrative prompt.
    const rejRun = await seedProvider([
      { toolCalls: [{ id: 'rej_bad', name: 'first_aid', arguments: '{"characterId":"outsider","success":true}' }] },
      { content: '规划结束' },
      { content: '未执行该操作，当前状态没有变化。' },
    ])
    await runKpTurn(
      rejRun.userId,
      { messages: [{ role: 'system', content: '你是守密人。' }, { role: 'user', content: '我急救他。' }] },
      {
        characters: { healer: makeSheet('文霁') }, activeCharacterId: 'healer', allowedCharacterIds: new Set(['healer']),
        mutatorFactory: createCharacterMutatorFactory({ resolveSheet: () => makeSheet('文霁') }),
        handlers: { onChunk: () => {}, onEnd: () => {}, onError: () => {} },
      },
    )
    expect(JSON.stringify(rejRun.requests.at(-1)!.messages)).not.toContain('first_aid')
  })

  it('retains an explicit First Aid recipient across a comma', () => {
    const characters = { a: makeSheet('甲'), b: makeSheet('乙') }
    const build = (userText: string, allowedCharacterIds = new Set(['a', 'b'])) => buildTurnActionContract({
      turnId: 't_care_comma', userText, characters, activeCharacterId: 'b', allowedCharacterIds,
    })
    const resolve = (contract: ReturnType<typeof build>) =>
      resolveFirstAidTarget(contract, characters, new Set(contract.allowedCharacterIds), 'b')

    for (const userText of ['我要对 a，做急救。', '我要对 A, 做急救。']) {
      expect(resolve(build(userText)), userText).toMatchObject({
        status: 'pending', target: { kind: 'character', characterId: 'a' },
      })
    }
    expect(resolve(build('我要对 a，做急救。', new Set(['b'])))).toMatchObject({
      status: 'blocked_unauthorized_target', target: { kind: 'unauthorized', characterId: 'a' },
    })
    expect(resolve(build('我要做急救。')).status).toBe('blocked_ambiguous_target')
    expect(resolve(build('我要对 a 做侦查检定，做急救。')).status).toBe('blocked_ambiguous_target')
    expect(resolve(build('我给甲纸条，做急救。')).status).toBe('blocked_ambiguous_target')
    for (const userText of [
      '我要对 a，对 b，做急救。',
      '我要对 a，我要对 b，做急救。',
      '我要对 a，做急救，然后我对 b，做急救。',
      '我要对 a，然后对 b，做急救。',
      '我要对 a，对 b，然后做急救。',
      '我要对 甲，对 b，做急救。',
      '我要对 b，对 甲，做急救。',
    ]) {
      expect(resolve(build(userText)).status, userText).toBe('blocked_ambiguous_target')
    }

    const multiple = build('我要对 a，做急救，然后检查门。')
    expect(multiple.authorized).toHaveLength(2)
    expect(multiple.authorized[0]?.expectedTools).toContain('first_aid')
    expect(multiple.authorized[1]?.expectedTools).toContain('grant_clue')
    expect(resolve(multiple)).toMatchObject({ status: 'pending', target: { kind: 'character', characterId: 'a' } })

    const pastReport = build('我刚才对 a，对 b，做急救。')
    expect(pastReport.source).toBe('past_report')
    expect(pastReport.authorized).toEqual([])
    expect(resolve(pastReport).status).toBe('blocked_ambiguous_target')

    for (const userText of [
      '我刚才说过，对 a，对 b，做急救。',
      '我刚才尚未动手，对 a，对 b，做急救。',
      '我刚才尚未动手，对 b，做急救。',
      '我刚才尚未开始，给 a，给 b，包扎。',
    ]) {
      const pastAfterComma = build(userText)
      expect(pastAfterComma.source, userText).toBe('past_report')
      expect(pastAfterComma.noTools, userText).toBe(true)
      expect(pastAfterComma.authorized, userText).toEqual([])
    }

    for (const userText of [
      '我刚才检查了门，我要对 b，做急救。',
      '我刚才对 a，做急救，我要对 b，做急救。',
      '我刚才检查了门，我想对 b，做急救。',
      '我刚才检查了门，我打算对 b，做急救。',
      '我刚才检查了门，我对 b，做急救。',
      '我刚才检查了门，先对 b，做急救。',
      '我刚才检查了门，对 b，做急救。',
    ]) {
      const activeAfterPast = build(userText)
      expect(activeAfterPast.noTools, userText).toBe(false)
      expect(resolve(activeAfterPast), userText).toMatchObject({
        status: 'pending', target: { kind: 'character', characterId: 'b' },
      })
    }

    const cancelled = build('我要对 a，做急救。算了，我只站在原地。')
    expect(cancelled.noTools).toBe(true)
    expect(cancelled.authorized.flatMap((item) => item.expectedTools ?? [])).not.toContain('first_aid')
  })

  it('requires direct evidence for a guess after an exclamation mark', () => {
    const contract = buildTurnActionContract({
      turnId: 't_guess_exclamation', userText: '我猜！周三闭馆检修。', characters: null, activeCharacterId: null,
    })
    const clue = '公告：周三闭馆检修。'
    const draft = '确实是周三闭馆检修。'
    const view = {
      contract,
      receipt: {
        schemaVersion: TURN_OUTCOME_RECEIPT_VERSION, contractVersion: TURN_ACTION_CONTRACT_VERSION,
        turnId: contract.turnId, actorIds: [], activeCharacterId: null,
        beforeStateHash: 'a', afterStateHash: 'a', entries: [], successfulChecks: [],
        worldDeltas: { cluesAdded: [] }, actionContract: contract,
      },
      authorizedDisclosable: [], restrictedTexts: [], knownSceneNames: [],
      currentScene: '前厅', priorContextTexts: [clue], characters: null,
    }
    const historyOnly = validateNarrativeDraft(draft, view)
    expect(historyOnly.accepted).toBe(false)
    expect(historyOnly.violations).toEqual(expect.arrayContaining([expect.objectContaining({ code: 'ungrounded_fact' })]))
    expect(validateNarrativeDraft(draft, {
      ...view, authorizedDisclosable: [clue], priorContextTexts: [],
    }).accepted).toBe(true)
  })
})
