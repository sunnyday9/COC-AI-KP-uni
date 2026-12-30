import { describe, expect, it, vi } from 'vitest'
import type { COCCharacterSheet } from '../../../../shared/types/character.js'
import {
  createKPGraph,
  type InvokeLLMResult,
  type KpAgentState,
  type KpMessage,
  type KpToolCall,
} from '../kpGraph.js'
import { parseScriptContent } from '../scriptContext.js'
import {
  createCharacterMutatorFactory,
  type CharacterEnding,
} from '../../rule-engine/characterMutators.js'
import { processToolCalls } from '../../rule-engine/orchestrator.js'
import { buildToolContext } from '../../rule-engine/toolContextFactory.js'

const DEFAULT_RESPONSE = '你点了点头，等待下一步行动。'

type Phase = 'classifier' | 'generate' | 'force'

interface CapturedCall {
  phase: Phase
  index: number
  messages: KpMessage[]
  system: string
  lastUser: string
}

type Responder = (
  phase: Phase,
  index: number,
  messages: KpMessage[],
) => InvokeLLMResult | Promise<InvokeLLMResult>

interface RunGraphOptions {
  userText?: string
  messages?: KpMessage[]
  storyContext?: Record<string, unknown>
  responder: Responder
  userId?: number
}

function firstSystemText(messages: KpMessage[]): string {
  for (const message of messages) {
    if (message.role === 'system') return String(message.content ?? '')
  }
  return ''
}

function lastUserText(messages: KpMessage[]): string {
  for (let index = messages.length - 1; index >= 0; index--) {
    if (messages[index].role === 'user') return String(messages[index].content ?? '')
  }
  return ''
}

function detectPhase(messages: KpMessage[]): Phase {
  const last = messages[messages.length - 1]
  if (last?.role === 'user' && String(last.content ?? '').includes('请立即调用以下工具')) {
    return 'force'
  }
  if (messages.some(message =>
    message.role === 'system' && String(message.content ?? '').includes('只回复一个英文意图关键词'))) {
    return 'classifier'
  }
  return 'generate'
}

async function runGraph(options: RunGraphOptions): Promise<{ state: KpAgentState; calls: CapturedCall[] }> {
  const calls: CapturedCall[] = []
  const counts: Record<Phase, number> = { classifier: 0, generate: 0, force: 0 }
  const llm = async (messages: KpMessage[]): Promise<InvokeLLMResult> => {
    const phase = detectPhase(messages)
    const index = counts[phase]++
    calls.push({
      phase,
      index,
      messages: messages.map(message => ({ ...message })),
      system: firstSystemText(messages),
      lastUser: lastUserText(messages),
    })
    return options.responder(phase, index, messages)
  }
  const messages: KpMessage[] = options.messages ?? [
    { role: 'system', content: '你是守秘人。' },
    { role: 'user', content: options.userText ?? '' },
  ]
  const input: Partial<KpAgentState> = { messages }
  if (options.storyContext !== undefined) input.storyContext = options.storyContext
  const graph = createKPGraph(llm, options.userId)
  const state = (await graph.invoke(input as KpAgentState)) as KpAgentState
  return { state, calls }
}

function classifierInput(call: CapturedCall): string {
  const marker = '玩家消息: '
  const index = call.lastUser.lastIndexOf(marker)
  return index >= 0 ? call.lastUser.slice(index + marker.length) : ''
}

function traceData(state: KpAgentState, type: string): Record<string, unknown> {
  const events = state._traceEvents.filter(event => event.type === type)
  expect(events.length).toBeGreaterThan(0)
  return events[events.length - 1].data
}

function expectBlockedPromptAndPlan(state: KpAgentState, calls: CapturedCall[]): void {
  expect(state.blockedTools.length).toBeGreaterThan(0)
  const generate = calls.find(call => call.phase === 'generate')
  expect(generate).toBeDefined()
  expect(generate!.system).toContain('### 本轮禁止调用的工具')
  for (const tool of state.blockedTools) {
    expect(generate!.system).toContain(`- ${tool}`)
    expect(state.toolPlan).toContain(tool)
  }
  const plan = traceData(state, 'tool_plan_created')
  expect(plan.requiredTools).toEqual(state.requiredTools)
  expect(plan.blockedTools ?? []).toEqual(state.blockedTools)
}

function makeSheet(playerName: string, hp = 12): COCCharacterSheet {
  return {
    occupationId: 'fixture-researcher',
    occupationName: '访客',
    playerName,
    attributes: {
      str: 60, con: 60, siz: 60, dex: 60, app: 55, int: 65, pow: 60, edu: 65, luck: 55,
    },
    skills: {
      聆听: 60,
      侦查: 60,
      急救: 65,
      Listen: 60,
      'Spot Hidden': 60,
      'First Aid': 65,
    },
    occupationSkillKeys: [],
    personalInterestKeys: [],
    derived: { hp, hpMax: 12, mp: 8, mpMax: 12, san: 60, sanMax: 99 },
    damageBonus: '0',
    build: 0,
    mov: 8,
    armor: 0,
    cthulhuMythos: 0,
    dailySanLoss: 0,
    insanityState: 'normal',
    hasMajorWound: false,
    isDying: false,
  }
}

interface ExecutionWorld {
  sheets: Record<string, COCCharacterSheet>
  scenes: string[]
  clues: { description: string; clueId?: string }[]
  ending?: CharacterEnding
}

function makeWorld(): ExecutionWorld {
  return {
    sheets: {
      actor: makeSheet('许岚', 12),
      patient: makeSheet('沈秋', 6),
    },
    scenes: [],
    clues: [],
  }
}

function executeCalls(
  calls: KpToolCall[] | undefined,
  world: ExecutionWorld,
  activeCharacterId = 'actor',
) {
  let idSequence = 0
  return processToolCalls(calls ?? [], (_name, args) => {
    const requested = typeof args.characterId === 'string' ? args.characterId : null
    const targetId = requested && world.sheets[requested] ? requested : activeCharacterId
    const mutators = createCharacterMutatorFactory({
      resolveSheet: (id) => (id && world.sheets[id] ? world.sheets[id] : null),
      transitionToScene: (sceneName) => { world.scenes.push(sceneName) },
      addClue: (description, clueId) => { world.clues.push({ description, clueId }) },
      endGame: (ending) => { world.ending = ending },
    })(targetId)
    return buildToolContext({
      characterSheet: world.sheets[targetId] ?? null,
      ...mutators,
      generateId: () => `exec_${++idSequence}`,
    })
  })
}

function expectNoToolExecution(state: KpAgentState, world: ExecutionWorld, before: string): void {
  expect(state.requiredTools).toEqual([])
  expect(state.toolCalls ?? []).toEqual([])
  expect(state.validationResult).toBe('valid')
  const executed = executeCalls(state.toolCalls, world)
  expect(executed.toolResults).toEqual([])
  expect(executed.displayMessages).toEqual([])
  expect(JSON.stringify(world)).toBe(before)
}

function parseToolContent(content: string): Record<string, unknown> {
  return JSON.parse(content) as Record<string, unknown>
}

function withRandomSequence<T>(values: number[], run: () => T): T {
  let index = 0
  const spy = vi.spyOn(Math, 'random').mockImplementation(() => {
    if (index >= values.length) throw new Error(`Unexpected Math.random call #${index + 1}`)
    return values[index++]
  })
  try {
    return run()
  } finally {
    spy.mockRestore()
  }
}

function appendToolExchange(
  messages: KpMessage[],
  calls: KpToolCall[],
  results: { role: 'tool'; tool_call_id: string; content: string }[],
): KpMessage[] {
  return [
    ...messages,
    {
      role: 'assistant',
      content: '',
      tool_calls: calls.map(call => ({
        id: call.id,
        function: { name: call.name, arguments: call.arguments },
      })),
    },
    ...results.map(result => ({
      role: 'tool',
      tool_call_id: result.tool_call_id,
      content: result.content,
    })),
  ]
}

function withStalledTurns(finalUserText: string, turns = 4): KpMessage[] {
  const messages: KpMessage[] = [{ role: 'system', content: '你是守秘人。' }]
  for (let turn = 0; turn < turns; turn++) {
    messages.push({ role: 'user', content: `第${turn + 1}轮无进展` })
    messages.push({ role: 'assistant', content: '四周没有新变化。', tool_calls: [] })
  }
  messages.push({ role: 'user', content: finalUserText })
  return messages
}

describe('latest effective action', () => {
  it.each([
    '取消检定只拿自己的水杯',
    '我取消检定，只拿走自己的水杯',
    '不再侦查只拿水杯',
    '我不再侦查，只拿走自己的水杯',
    '取消攻击不要挥拳只站原地',
    '我取消攻击，不要挥拳，只站在原地',
    '【许岚】我取消刚才的检定，别碰桌上的县志，只收好自己的帆布袋。',
    '【陆诚】刚才说错了，我不动值班记录册，只收好自己的蓝色围巾。',
    '我原本打算侦查，但后来只拿自己的水杯。',
    '他喊“快攻击怪物”，但我只站在原地。',
    '我取消结束冒险',
    '刚才说结束冒险',
    '我侦查，然后改成只拿水杯',
  ])('preserves all state for %s even with unrelated tool calls', async userText => {
    const world = makeWorld()
    const before = JSON.stringify(world)
    const { state, calls } = await runGraph({
      userText,
      responder: () => ({
        content: DEFAULT_RESPONSE,
        toolCalls: ['grant_clue', 'first_aid', 'end_game', 'skill_check', 'melee_attack', 'transition_scene']
          .map(name => ({ id: name, name, arguments: '{}' })),
      }),
    })
    expect(calls.map(call => call.phase)).toEqual(['generate'])
    expect(state.playerIntent).toBe('narrative')
    expect(traceData(state, 'tool_plan_created').requiredTools).toEqual([])
    expect(calls[0].system).not.toContain('### 本次必须调用的工具')
    expect(traceData(state, 'validation_result').blockedToolCallsRemoved).toBe(6)
    expectNoToolExecution(state, world, before)
  })
})

interface DisobedientCase {
  userText: string
  source: 'cancellation' | 'quoted' | 'past_report'
  call: KpToolCall
}

const DISOBEDIENT_CASES: DisobedientCase[] = [
  {
    userText: '取消检定只拿自己的水杯',
    source: 'cancellation',
    call: {
      id: 'bad_skill',
      name: 'skill_check',
      arguments: JSON.stringify({ skillName: '侦查', skillValue: 60, difficulty: 'regular' }),
    },
  },
  {
    userText: '取消攻击不要挥拳只站原地',
    source: 'cancellation',
    call: {
      id: 'bad_melee',
      name: 'melee_attack',
      arguments: JSON.stringify({
        sideAName: '调查员', sideAValue: 50, sideBName: '怪物', sideBValue: 50,
        damageExpr: '1d6', investigatorSide: 'A', characterId: 'actor',
      }),
    },
  },
  {
    userText: '【陆诚】刚才说错了，我不动值班记录册，只收好自己的蓝色围巾。',
    source: 'past_report',
    call: {
      id: 'bad_aid',
      name: 'first_aid',
      arguments: JSON.stringify({ success: true, characterId: 'patient' }),
    },
  },
  {
    userText: '他喊“快攻击怪物”，但我只站在原地。',
    source: 'quoted',
    call: {
      id: 'bad_roll',
      name: 'roll_dice',
      arguments: JSON.stringify({ sides: 6 }),
    },
  },
  {
    userText: '我取消结束冒险',
    source: 'cancellation',
    call: {
      id: 'bad_end',
      name: 'end_game',
      arguments: JSON.stringify({ outcome: 'truth', title: '不该结束', summary: '只取消，不结束。' }),
    },
  },
  {
    userText: '我原本打算侦查，但后来只拿自己的水杯。',
    source: 'past_report',
    call: {
      id: 'bad_clue',
      name: 'grant_clue',
      arguments: JSON.stringify({ description: '不该授予的线索' }),
    },
  },
]

describe('validation strips blocked model calls before execution', () => {
  it.each(DISOBEDIENT_CASES)('strips blocked call on $userText', async (input) => {
    const world = makeWorld()
    const beforeWorld = JSON.stringify(world)
    const { state, calls } = await runGraph({
      userText: input.userText,
      responder: () => ({ content: DEFAULT_RESPONSE, toolCalls: [input.call] }),
    })

    expect(calls.map(call => call.phase)).toEqual(['generate'])
    expect(state.actionResolutionSource).toBe(input.source)
    expect(state.blockedTools).toContain(input.call.name)
    expect(state.requiredTools).toEqual([])
    expect(state.validationResult).toBe('valid')
    expect(state.toolCalls).toEqual([])
    expectBlockedPromptAndPlan(state, calls)

    const validation = traceData(state, 'validation_result')
    expect(validation.result).toBe('valid')
    expect(validation.blockedToolCallsRemoved).toBe(1)
    expectNoToolExecution(state, world, beforeWorld)
  })
})

describe('stationary action authorization after a cancellation', () => {
  it.each([
    '我取消攻击，不要挥拳，只站原地',
    '我取消攻击，不要挥拳，只站原处',
    '我取消攻击，不要挥拳，只站在原处',
    '我取消攻击，不要挥拳，只留在原位等候',
    '我取消攻击，不要挥拳，只在原处待命',
    '我取消攻击，但站在原地',
    '我取消攻击，但我站在原地',
    '我取消攻击，可是站在原地',
    '我取消攻击，仍然站在原地',
    '我取消攻击，依旧站在原地',
    '我取消攻击，继续保持原地不动',
    '我取消攻击，站着不动',
    '我取消攻击，我只是站着不动',
    '我取消攻击，但我不动',
    '我取消攻击，站在原地吧',
    '我取消攻击，呆在原地',
    '我取消攻击，站在原地别动',
    '我取消攻击，可我站在原地',
    '我取消攻击，后来我站在原地',
    '我取消攻击，站在原地等着',
    '我取消攻击，原地喘口气先歇着',
    '我取消攻击，我哪儿也不去就在这儿发呆',
    '我取消攻击，不偷听门后了',
    '我取消攻击，只收好自己的急救箱',
    '我取消攻击，站在原地看急救箱',
    '我取消攻击，急救箱放桌上',
    '我取消攻击，治疗药水在包里',
    '我取消攻击，站在原地看治疗药水',
    '我取消攻击，站在原地看着护理室的门',
    '我取消攻击，站在原地拿着窃听器',
    '我取消攻击，把急救箱收好',
    '我取消攻击，站在原地看他施法',
    '我取消攻击，站在原地看施法材料',
    '我取消攻击，不需要包扎',
    '我取消攻击，没必要包扎',
    '我取消攻击，无需包扎',
    '我取消攻击，看他包扎伤口',
    '我取消攻击，他正在施法',
    '我取消攻击，他往走廊走',
    '我取消攻击，他朝我走来',
    '我取消攻击，推开他',
    '我取消攻击，他攻击怪物',
    '我取消攻击，他侦查四周',
    '我取消攻击，他看告示',
    '我取消攻击，他打开文件',
    '我取消攻击，他看他的治疗记录',
    '我取消攻击，他翻开书',
    '我取消攻击，他读笔记',
  ])('keeps the world unchanged when the player says %s', async (userText) => {
    const world = makeWorld()
    const before = structuredClone(world)
    const { state, calls } = await runGraph({
      userText,
      responder: () => ({ content: DEFAULT_RESPONSE, toolCalls: [
        { id: 'cancelled-check', name: 'skill_check', arguments: '{"skillName":"格斗","characterId":"actor"}' },
        { id: 'unrelated-clue', name: 'grant_clue', arguments: '{"description":"门后有一份新记录。"}' },
        { id: 'unrelated-scene', name: 'transition_scene', arguments: '{"sceneName":"后院"}' },
      ] }),
    })
    const executed = executeCalls(state.toolCalls, world)
    expect(calls.map(call => call.phase)).toEqual(['generate'])
    expect(state.requiredTools).toEqual([])
    expect(state.validationResult).toBe('valid')
    expect(executed.toolResults).toEqual([])
    expect(executed.displayMessages).toEqual([])
    expect(world).toEqual(before)
    expect(calls[0].system).toContain('本轮不调用工具')
  })

  it.each([
    { userText: '我取消攻击，但去走廊', call: { id: 'move', name: 'transition_scene', arguments: '{"sceneName":"走廊"}' }, tool: 'transition_scene' },
    { userText: '我取消攻击，但还是查看告示', call: { id: 'clue', name: 'grant_clue', arguments: '{"description":"告示内容"}' }, tool: 'grant_clue' },
    { userText: '我取消攻击，但保持原地不动看告示', call: { id: 'clue', name: 'grant_clue', arguments: '{"description":"告示内容"}' }, tool: 'grant_clue' },
    { userText: '我取消攻击，但偷听门后', call: { id: 'listen', name: 'skill_check', arguments: '{"skillName":"聆听","skillValue":60,"characterId":"actor"}' }, tool: 'skill_check' },
    { userText: '我取消攻击，改为包扎伤口', call: { id: 'aid', name: 'first_aid', arguments: '{"characterId":"actor"}' }, tool: 'first_aid' },
    { userText: '我取消攻击，对沈秋急救', call: { id: 'aid2', name: 'first_aid', arguments: '{"characterId":"actor"}' }, tool: 'first_aid' },
    { userText: '我取消攻击，改为施法', call: { id: 'spell', name: 'cast_spell', arguments: '{"spellName":"照明","mpCost":1,"sanCost":0,"characterId":"actor"}' }, tool: 'cast_spell' },
    { userText: '我取消攻击，走向走廊', call: { id: 'move2', name: 'transition_scene', arguments: '{"sceneName":"走廊"}' }, tool: 'transition_scene' },
    { userText: '我取消攻击，往走廊走', call: { id: 'move3', name: 'transition_scene', arguments: '{"sceneName":"走廊"}' }, tool: 'transition_scene' },
    { userText: '我取消攻击，往我的房间走', call: { id: 'move_my1', name: 'transition_scene', arguments: '{"sceneName":"我的房间"}' }, tool: 'transition_scene' },
    { userText: '我取消攻击，往我房间走', call: { id: 'move_my2', name: 'transition_scene', arguments: '{"sceneName":"我的房间"}' }, tool: 'transition_scene' },
    { userText: '我取消攻击，向我的房间走', call: { id: 'move_my3', name: 'transition_scene', arguments: '{"sceneName":"我的房间"}' }, tool: 'transition_scene' },
    { userText: '我取消攻击，朝我房间走', call: { id: 'move_my4', name: 'transition_scene', arguments: '{"sceneName":"我的房间"}' }, tool: 'transition_scene' },
    { userText: '他喊“快攻击怪物”，我走向走廊', call: { id: 'move4', name: 'transition_scene', arguments: '{"sceneName":"走廊"}' }, tool: 'transition_scene' },
    { userText: '刚才我说要攻击怪物，现在走向走廊', call: { id: 'move5', name: 'transition_scene', arguments: '{"sceneName":"走廊"}' }, tool: 'transition_scene' },
    { userText: '【许岚】我取消攻击，站在原地\n【沈秋】我走向走廊', call: { id: 'move6', name: 'transition_scene', arguments: '{"sceneName":"走廊"}' }, tool: 'transition_scene' },
    { userText: '我取消攻击，打开抽屉', call: { id: 'open', name: 'grant_clue', arguments: '{"description":"抽屉里的纸条"}' }, tool: 'grant_clue' },
    { userText: '我取消攻击，潜行过去', call: { id: 'stealth', name: 'skill_check', arguments: '{"skillName":"潜行","skillValue":60,"characterId":"actor"}' }, tool: 'skill_check' },
    { userText: '我取消攻击，躲到桌子后面', call: { id: 'hide', name: 'skill_check', arguments: '{"skillName":"潜行","skillValue":60,"characterId":"actor"}' }, tool: 'skill_check' },
    { userText: '我取消攻击，躲起来', call: { id: 'hide2', name: 'skill_check', arguments: '{"skillName":"潜行","skillValue":60,"characterId":"actor"}' }, tool: 'skill_check' },
    { userText: '我取消攻击，藏起来', call: { id: 'hide3', name: 'skill_check', arguments: '{"skillName":"潜行","skillValue":60,"characterId":"actor"}' }, tool: 'skill_check' },
  ])('keeps revised authorized tools on non-stationary phrasing $userText', async ({ userText, call, tool }) => {
    const { state } = await runGraph({
      userText,
      responder: () => ({ content: DEFAULT_RESPONSE, toolCalls: [call] }),
    })
    expect(state.noTools).toBe(false)
    expect((state.toolCalls ?? []).map(item => item.name)).toContain(tool)
  })

  it.each([
    '我取消攻击，站在原地看他的治疗记录',
    '我取消攻击，看着他的治疗记录',
  ])('restricts reopened read actions strictly to grant_clue for %s', async (userText) => {
    const world = makeWorld()
    const { state } = await runGraph({
      userText,
      responder: () => ({ content: DEFAULT_RESPONSE, toolCalls: [
        { id: 'check', name: 'skill_check', arguments: '{"skillName":"格斗","characterId":"actor"}' },
        { id: 'clue', name: 'grant_clue', arguments: '{"description":"治疗记录内容"}' },
        { id: 'scene', name: 'transition_scene', arguments: '{"sceneName":"走廊"}' },
      ] }),
    })
    expect(state.noTools).toBe(false)
    expect((state.toolCalls ?? []).map(item => item.name)).toEqual(['grant_clue'])
    executeCalls(state.toolCalls, world)
    expect(world.scenes).toEqual([])
    expect(world.clues).toHaveLength(1)
  })
})

describe('retained actions keep allowed tools while stripping blocked ones', () => {
  it('strips blocked skill_check and executes allowed grant_clue after a local cancellation', async () => {
    const world = makeWorld()
    const blockedCall: KpToolCall = {
      id: 'blocked_check',
      name: 'skill_check',
      arguments: JSON.stringify({ skillName: '侦查', skillValue: 60, difficulty: 'regular' }),
    }
    const allowedCall: KpToolCall = {
      id: 'allowed_clue',
      name: 'grant_clue',
      arguments: JSON.stringify({ description: '公告栏上贴着闭馆维修通知', clueId: 'notice' }),
    }
    const { state, calls } = await runGraph({
      userText: '别碰那个东西，我读一下公开告示。',
      responder: () => ({ content: '你读了告示。', toolCalls: [blockedCall, allowedCall] }),
    })

    expect(calls.map(call => call.phase)).toEqual(['generate'])
    expect(state.playerIntent).toBe('narrative')
    expect(state.actionResolutionSource).toBe('cancellation')
    expect(state.effectiveUserText).toBe('我读一下公开告示。')
    expect(state.requiredTools).toEqual([])
    expect(state.blockedTools).toContain('skill_check')
    expect(state.blockedTools).not.toContain('grant_clue')
    expect(state.validationResult).toBe('valid')
    expect(state.toolCalls).toEqual([allowedCall])
    expectBlockedPromptAndPlan(state, calls)
    expect(calls[0].system).not.toContain('### 本次必须调用的工具')
    const validation = traceData(state, 'validation_result')
    expect(validation.blockedToolCallsRemoved).toBe(1)

    const executed = executeCalls(state.toolCalls, world)
    expect(executed.toolResults).toHaveLength(1)
    expect(executed.toolResults[0].content).toBe('Clue granted: 公告栏上贴着闭馆维修通知')
    expect(executed.displayMessages[0].content).toBe('获得线索: 公告栏上贴着闭馆维修通知')
    expect(world.clues).toEqual([{ description: '公告栏上贴着闭馆维修通知', clueId: 'notice' }])
    expect(world.sheets.actor.derived.hp).toBe(12)
  })

  it('executes a revised transition_scene after cancelling investigation and strips the old check', async () => {
    const world = makeWorld()
    const blockedCheck: KpToolCall = {
      id: 'old_investigation_check',
      name: 'skill_check',
      arguments: JSON.stringify({ skillName: '侦查', skillValue: 60, difficulty: 'regular', characterId: 'actor' }),
    }
    const moveCall: KpToolCall = {
      id: 'move_after_cancel',
      name: 'transition_scene',
      arguments: JSON.stringify({ sceneName: '后院' }),
    }
    const { state, calls } = await runGraph({
      userText: '我取消刚才的侦查，改成去后院。',
      responder: () => ({ content: '你走向后院。', toolCalls: [blockedCheck, moveCall] }),
    })

    expect(calls.map(call => call.phase)).toEqual(['generate'])
    expect(state.playerIntent).toBe('narrative')
    expect(state.actionResolutionSource).toBe('cancellation')
    expect(state.effectiveUserText).toBe('改成去后院。')
    expect(state.requiredTools).toEqual([])
    expect(state.blockedTools).toContain('skill_check')
    expect(state.blockedTools).not.toContain('transition_scene')
    expect(state.validationResult).toBe('valid')
    expect(state.toolCalls).toEqual([moveCall])
    expect(traceData(state, 'validation_result').blockedToolCallsRemoved).toBe(1)

    const executed = executeCalls(state.toolCalls, world)
    expect(executed.toolResults).toHaveLength(1)
    expect(executed.toolResults[0].content).toBe('Scene transitioned to: 后院')
    expect(executed.displayMessages[0].content).toBe('场景切换: 后院')
    expect(world.scenes).toEqual(['后院'])
    expect(world.clues).toEqual([])
  })

  it('keeps a second player investigation executable when the first player cancels to a stationary action', async () => {
    const world = makeWorld()
    const cancelledAttack: KpToolCall = {
      id: 'cancelled_attack',
      name: 'melee_attack',
      arguments: JSON.stringify({
        sideAName: '调查员', sideAValue: 50, sideBName: '怪物', sideBValue: 50,
        damageExpr: '1d6', investigatorSide: 'A', characterId: 'actor',
      }),
    }
    const investigationCheck: KpToolCall = {
      id: 'investigation_check',
      name: 'skill_check',
      arguments: JSON.stringify({ skillName: '侦查', skillValue: 60, difficulty: 'regular', characterId: 'patient' }),
    }
    const clueCall: KpToolCall = {
      id: 'investigation_clue',
      name: 'grant_clue',
      arguments: JSON.stringify({ description: '书桌抽屉里有一张撕碎的登记表。', clueId: 'ledger' }),
    }
    const { state, calls } = await runGraph({
      userText: '【许岚】我取消攻击，不要挥拳，只站在原处\n【沈秋】我侦查书桌抽屉。',
      responder: () => ({ content: '许岚站定，沈秋检查了抽屉。', toolCalls: [cancelledAttack, investigationCheck, clueCall] }),
    })

    expect(calls.map(call => call.phase)).toEqual(['generate'])
    expect(state.playerIntent).toBe('investigate')
    expect(state.actionResolutionSource).toBe('active')
    expect(state.requiredTools).toEqual([])
    expect(state.blockedTools).toContain('melee_attack')
    expect(state.blockedTools).not.toContain('skill_check')
    expect(state.blockedTools).not.toContain('grant_clue')
    expect(state.validationResult).toBe('valid')
    expect(state.toolCalls).toEqual([investigationCheck, clueCall])
    expect(traceData(state, 'validation_result').blockedToolCallsRemoved).toBe(1)

    const executed = withRandomSequence([0.45], () => executeCalls(state.toolCalls, world))
    expect(parseToolContent(executed.toolResults[0].content)).toMatchObject({
      roll: 46,
      threshold: 60,
      skillName: '侦查',
      success: true,
    })
    expect(executed.toolResults[1].content).toBe('Clue granted: 书桌抽屉里有一张撕碎的登记表。')
    expect(world.clues).toEqual([{ description: '书桌抽屉里有一张撕碎的登记表。', clueId: 'ledger' }])
    expect(world.sheets.actor.derived.hp).toBe(12)
    expect(world.sheets.patient.derived.hp).toBe(6)
  })
})

describe('story heuristics cannot re-add blocked tools', () => {
  it('ignores sanity autoCheck after canceling a sanity check', async () => {
    const { state, calls } = await runGraph({
      userText: '我取消理智检定，只站原地',
      storyContext: { sanity: { autoCheck: true } },
      responder: () => ({ content: DEFAULT_RESPONSE, toolCalls: [] }),
    })

    expect(calls.map(call => call.phase)).toEqual(['generate'])
    expect(state.actionResolutionSource).toBe('cancellation')
    expect(state.effectiveUserText).toBe('只站原地')
    expect(state.blockedTools).toContain('san_check')
    expect(state.requiredTools).toEqual([])
    expect(state.toolCalls ?? []).toEqual([])
    expect(state.validationResult).toBe('valid')
    expect(calls[0].system).not.toContain('### 本次必须调用的工具')
    expect(calls[0].system).toContain('### 本轮禁止调用的工具')
    expectBlockedPromptAndPlan(state, calls)
    const plan = traceData(state, 'tool_plan_created')
    expect(plan.requiredTools).toEqual([])
    expect(plan.blockedTools).toEqual(expect.arrayContaining(['san_check']))
  })

  it('ignores forceTransitionScene after canceling movement', async () => {
    const { state, calls } = await runGraph({
      userText: '取消移动，只站原地',
      storyContext: { forceTransitionScene: true },
      responder: () => ({ content: DEFAULT_RESPONSE, toolCalls: [] }),
    })

    expect(calls.map(call => call.phase)).toEqual(['generate'])
    expect(state.actionResolutionSource).toBe('cancellation')
    expect(state.effectiveUserText).toBe('只站原地')
    expect(state.blockedTools).toContain('transition_scene')
    expect(state.requiredTools).toEqual([])
    expect(state.toolCalls ?? []).toEqual([])
    expect(calls[0].system).not.toContain('### 本次必须调用的工具')
    expectBlockedPromptAndPlan(state, calls)
    const plan = traceData(state, 'tool_plan_created')
    expect(plan.requiredTools).toEqual([])
    expect(plan.blockedTools).toEqual(expect.arrayContaining(['transition_scene']))
  })

  it('does not escalate a stalled conversation after canceling investigation', async () => {
    const world = makeWorld()
    const beforeWorld = JSON.stringify(world)
    const { state, calls } = await runGraph({
      messages: withStalledTurns('不再侦查只拿水杯', 4),
      responder: () => ({ content: DEFAULT_RESPONSE, toolCalls: [] }),
    })

    expect(calls.map(call => call.phase)).toEqual(['generate'])
    expect(state.actionResolutionSource).toBe('cancellation')
    expect(state.narrativeStallLevel).toBe(4)
    expect(state.requiredTools).toEqual([])
    expect(state.blockedTools).toContain('grant_clue')
    expect(state.toolCalls ?? []).toEqual([])
    expect(calls[0].system).not.toContain('### 本次必须调用的工具')
    expect(calls[0].system).not.toContain('- transition_scene')
    expectBlockedPromptAndPlan(state, calls)
    const plan = traceData(state, 'tool_plan_created')
    expect(plan.stallLevel).toBe(4)
    expect(plan.requiredTools).toEqual([])
    expectNoToolExecution(state, world, beforeWorld)
  })
})

describe('positive action controls', () => {
  it('executes an explicit listen check through generate and validation', async () => {
    const world = makeWorld()
    const beforeWorld = JSON.stringify(world)
    const checkCall: KpToolCall = {
      id: 'listen_1',
      name: 'skill_check',
      arguments: JSON.stringify({ skillName: '聆听', skillValue: 60, difficulty: 'regular', characterId: 'actor' }),
    }
    const { state, calls } = await runGraph({
      userText: '我做聆听检定，辨认那阵声音。',
      responder: () => ({ content: '你屏息倾听。', toolCalls: [checkCall] }),
    })

    expect(calls.map(call => call.phase)).toEqual(['generate'])
    expect(state.playerIntent).toBe('skill_check')
    expect(state.actionResolutionSource).toBe('active')
    expect(state.effectiveUserText).toBe('我做聆听检定，辨认那阵声音。')
    expect(state.requiredTools).toEqual(['skill_check'])
    expect(state.blockedTools).toEqual([])
    expect(state.validationResult).toBe('valid')
    expect(state.toolCalls).toEqual([checkCall])
    const intent = traceData(state, 'intent_classified')
    expect(intent.source).toBe('rule')
    expect(intent.intent).toBe('skill_check')
    const plan = traceData(state, 'tool_plan_created')
    expect(plan.resolutionSource).toBe('active')
    expect(plan.requiredTools).toEqual(['skill_check'])
    expect(plan.blockedTools).toBeUndefined()
    expect(calls[0].system).toContain('### 本次必须调用的工具')
    expect(calls[0].system).toContain('- skill_check')
    expect(calls[0].system).not.toContain('### 本轮禁止调用的工具')
    expect(calls[0].system).not.toContain('### 本轮动作解析')
    const validation = traceData(state, 'validation_result')
    expect(validation.result).toBe('valid')
    expect(validation.blockedToolCallsRemoved).toBeUndefined()

    const executed = withRandomSequence([0.45], () => executeCalls(state.toolCalls, world))
    expect(executed.toolResults).toHaveLength(1)
    expect(parseToolContent(executed.toolResults[0].content)).toEqual({
      roll: 46,
      threshold: 60,
      skillName: '聆听',
      skillValue: 60,
      difficulty: 'regular',
      success: true,
      result: 'regular_success',
      isPush: false,
    })
    expect(executed.displayMessages[0]).toMatchObject({
      role: 'system',
      type: 'dice',
      content: '聆听检定(常规) d100: 46 / 目标≤60 → 成功',
      result: { roll: 46, target: 60, outcome: '成功' },
    })
    expect(JSON.stringify(world)).toBe(beforeWorld)
  })

  it('executes a genuine investigation check and clue grant with real tool results', async () => {
    const world = makeWorld()
    const checkCall: KpToolCall = {
      id: 'investigate_check',
      name: 'skill_check',
      arguments: JSON.stringify({ skillName: '侦查', skillValue: 60, difficulty: 'regular', characterId: 'actor' }),
    }
    const clueCall: KpToolCall = {
      id: 'investigate_clue',
      name: 'grant_clue',
      arguments: JSON.stringify({ description: '书桌抽屉里有一张撕碎的登记表。', clueId: 'ledger' }),
    }
    const { state, calls } = await runGraph({
      userText: '我侦查书桌抽屉。',
      responder: () => ({ content: '你检查了书桌抽屉。', toolCalls: [checkCall, clueCall] }),
    })

    expect(calls.map(call => call.phase)).toEqual(['generate'])
    expect(state.playerIntent).toBe('investigate')
    expect(state.actionResolutionSource).toBe('active')
    expect(state.requiredTools).toEqual([])
    expect(state.blockedTools).toEqual([])
    expect(state.validationResult).toBe('valid')
    expect(state.toolCalls).toEqual([checkCall, clueCall])

    const executed = withRandomSequence([0.45], () => executeCalls(state.toolCalls, world))
    expect(executed.toolResults).toHaveLength(2)
    expect(parseToolContent(executed.toolResults[0].content)).toEqual({
      roll: 46,
      threshold: 60,
      skillName: '侦查',
      skillValue: 60,
      difficulty: 'regular',
      success: true,
      result: 'regular_success',
      isPush: false,
    })
    expect(executed.toolResults[1].content).toBe('Clue granted: 书桌抽屉里有一张撕碎的登记表。')
    expect(world.clues).toEqual([{ description: '书桌抽屉里有一张撕碎的登记表。', clueId: 'ledger' }])
    expect(world.sheets.actor.derived.hp).toBe(12)
  })

  it('keeps required combat resolution after canceling investigation and strips blocked force retries', async () => {
    const world = makeWorld()
    const blockedClueCall: KpToolCall = {
      id: 'blocked_clue',
      name: 'grant_clue',
      arguments: JSON.stringify({ description: '侦查取消后不应授予的线索' }),
    }
    const meleeCall: KpToolCall = {
      id: 'melee_1',
      name: 'melee_attack',
      arguments: JSON.stringify({
        sideAName: '怪物', sideAValue: 50,
        sideBName: '调查员', sideBValue: 20,
        tieBreaker: 'defender', damageExpr: '1d6',
        investigatorSide: 'B', characterId: 'actor',
      }),
    }
    const { state, calls } = await runGraph({
      userText: '先不侦查，我改成攻击怪物',
      responder: (phase) => {
        if (phase === 'force') return { content: '', toolCalls: [blockedClueCall, meleeCall] }
        return { content: '你转向怪物。', toolCalls: [] }
      },
    })

    expect(calls.map(call => call.phase)).toEqual(['generate', 'force'])
    expect(state.playerIntent).toBe('combat')
    expect(state.actionResolutionSource).toBe('active')
    expect(state.effectiveUserText).toBe('我改成攻击怪物')
    expect(state.requiredTools).toEqual(['skill_check'])
    expect(state.blockedTools).toEqual([
      'grant_clue', 'scene_list', 'scene_dossier', 'lexical_search', 'verify_original',
    ])
    expect(state.blockedTools).not.toContain('skill_check')
    expect(state.blockedTools).not.toContain('melee_attack')
    expect(state.validationResult).toBe('valid')
    expect(state.toolCalls).toEqual([meleeCall])

    const intent = traceData(state, 'intent_classified')
    expect(intent.intent).toBe('combat')
    expect(intent.source).toBe('rule')
    expect(intent.blockedTools).toEqual(state.blockedTools)
    const plan = traceData(state, 'tool_plan_created')
    expect(plan.resolutionSource).toBe('active')
    expect(plan.requiredTools).toEqual(['skill_check'])
    expect(plan.blockedTools).toEqual(state.blockedTools)
    expectBlockedPromptAndPlan(state, calls)

    const generate = calls.find(call => call.phase === 'generate')!
    expect(generate.system).toContain('### 本次必须调用的工具')
    expect(generate.system).toContain('- melee_attack / ranged_attack（或分步 opposed_check / skill_check）')
    expect(generate.system).not.toContain('### 本轮动作解析')
    const force = calls.find(call => call.phase === 'force')!
    expect(force.system).toContain('你必须根据当前对话上下文调用以下工具: skill_check')
    expect(force.system).toContain('近战优先 melee_attack，远程优先 ranged_attack，也可分步调用 opposed_check / skill_check。')
    expect(force.lastUser).toBe('请立即调用以下工具: skill_check。不要输出文字，只调用工具。')

    const forceTrace = traceData(state, 'force_tools_invoked')
    expect(forceTrace.requiredTools).toEqual(['skill_check'])
    expect(forceTrace.newToolCount).toBe(1)
    expect(forceTrace.blockedRetryCallsRemoved).toBe(1)
    const validationResults = state._traceEvents
      .filter(event => event.type === 'validation_result')
      .map(event => event.data.result)
    expect(validationResults).toEqual(['missing_tools', 'valid'])

    const executed = withRandomSequence([0, 0.99, 0.99], () => executeCalls(state.toolCalls, world))
    expect(executed.toolResults).toHaveLength(1)
    expect(parseToolContent(executed.toolResults[0].content)).toEqual({
      winner: 'A',
      winnerName: '怪物',
      damageDealt: 6,
      investigatorTookDamage: true,
    })
    expect(executed.displayMessages.map(message => message.content)).toEqual([
      '重伤 CON 检定失败，调查员昏迷',
      '近战: 怪物 vs 调查员 → 怪物胜，造成 6 点伤害',
    ])
    expect(world.sheets.actor.derived.hp).toBe(6)
    expect(world.sheets.actor.hasMajorWound).toBe(true)
    expect(world.sheets.actor.isDying).toBe(false)
    expect(world.sheets.patient.derived.hp).toBe(6)
    expect(world.clues).toEqual([])
    expect(world.scenes).toEqual([])
    expect(world.ending).toBeUndefined()
  })

  it('keeps required skill_check while stripping blocked grant_clue from a revised combat batch', async () => {
    const world = makeWorld()
    const beforeWorld = JSON.stringify(world)
    const blockedClueCall: KpToolCall = {
      id: 'blocked_clue_batch',
      name: 'grant_clue',
      arguments: JSON.stringify({ description: '旧侦查线索' }),
    }
    const checkCall: KpToolCall = {
      id: 'combat_check',
      name: 'skill_check',
      arguments: JSON.stringify({ skillName: '格斗', skillValue: 60, difficulty: 'regular', characterId: 'actor' }),
    }
    const { state, calls } = await runGraph({
      userText: '先不侦查，我改成攻击怪物',
      responder: () => ({ content: '你冲向怪物。', toolCalls: [blockedClueCall, checkCall] }),
    })

    expect(calls.map(call => call.phase)).toEqual(['generate'])
    expect(state.playerIntent).toBe('combat')
    expect(state.requiredTools).toEqual(['skill_check'])
    expect(state.blockedTools).toContain('grant_clue')
    expect(state.validationResult).toBe('valid')
    expect(state.toolCalls).toEqual([checkCall])
    const validation = traceData(state, 'validation_result')
    expect(validation.blockedToolCallsRemoved).toBe(1)
    expectBlockedPromptAndPlan(state, calls)
    expect(calls[0].system).toContain('### 本次必须调用的工具')
    expect(calls[0].system).toContain('### 本轮禁止调用的工具')

    const executed = withRandomSequence([0.45], () => executeCalls(state.toolCalls, world))
    expect(parseToolContent(executed.toolResults[0].content)).toEqual({
      roll: 46,
      threshold: 60,
      skillName: '格斗',
      skillValue: 60,
      difficulty: 'regular',
      success: true,
      result: 'regular_success',
      isPush: false,
    })
    expect(JSON.stringify(world)).toBe(beforeWorld)
  })

  it('continues revised combat through skill_check, roll_dice, and adjust_hp with real tool results', async () => {
    const world = makeWorld()
    const baseMessages: KpMessage[] = [
      { role: 'system', content: '你是守秘人。' },
      { role: 'user', content: '先不侦查，我改成攻击怪物' },
    ]

    const skillCall: KpToolCall = {
      id: 'combat_skill',
      name: 'skill_check',
      arguments: JSON.stringify({ skillName: '格斗', skillValue: 60, difficulty: 'regular', characterId: 'actor' }),
    }
    const first = await runGraph({
      messages: baseMessages,
      responder: () => ({ content: '', toolCalls: [skillCall] }),
    })
    expect(first.calls.map(call => call.phase)).toEqual(['generate'])
    expect(first.state.playerIntent).toBe('combat')
    expect(first.state.requiredTools).toEqual(['skill_check'])
    expect(first.state.blockedTools).not.toContain('skill_check')
    expect(first.state.toolCalls).toEqual([skillCall])
    const skillExec = withRandomSequence([0], () => executeCalls(first.state.toolCalls, world))
    expect(parseToolContent(skillExec.toolResults[0].content)).toEqual({
      roll: 1,
      threshold: 60,
      skillName: '格斗',
      skillValue: 60,
      difficulty: 'regular',
      success: true,
      result: 'critical_success',
      isPush: false,
    })
    expect(world.sheets.actor.derived.hp).toBe(12)

    const afterSkill = appendToolExchange(baseMessages, first.state.toolCalls ?? [], skillExec.toolResults)
    const rollCall: KpToolCall = {
      id: 'damage_roll',
      name: 'roll_dice',
      arguments: JSON.stringify({ sides: 6, characterId: 'actor' }),
    }
    const second = await runGraph({
      messages: afterSkill,
      responder: () => ({ content: '', toolCalls: [rollCall] }),
    })
    expect(second.calls.map(call => call.phase)).toEqual(['generate'])
    expect(second.state.playerIntent).toBe('tool_continuation')
    expect(second.state.actionResolutionSource).toBe('active')
    expect(second.state.requiredTools).toEqual(['roll_dice'])
    expect(second.state.blockedTools).toContain('grant_clue')
    expect(second.state.blockedTools).not.toContain('roll_dice')
    expect(second.state.blockedTools).not.toContain('adjust_hp')
    expect(second.state.toolCalls).toEqual([rollCall])
    expect(second.state.effectiveUserText).toBe('我改成攻击怪物')
    expect(second.calls[0].system).toContain('【工具续接】上一轮已调用：skill_check')
    expect(second.calls[0].system).toContain('### 本次必须调用的工具')
    expect(second.calls[0].system).toContain('- roll_dice')
    const secondPlan = traceData(second.state, 'tool_plan_created')
    expect(secondPlan.resolutionSource).toBe('active')
    expect(secondPlan.requiredTools).toEqual(['roll_dice'])
    const rollExec = withRandomSequence([0.5], () => executeCalls(second.state.toolCalls, world))
    expect(parseToolContent(rollExec.toolResults[0].content)).toEqual({ roll: 4, sides: 6 })
    expect(rollExec.displayMessages[0].content).toBe('投骰 d6: 4')
    expect(world.sheets.actor.derived.hp).toBe(12)

    const afterRoll = appendToolExchange(afterSkill, second.state.toolCalls ?? [], rollExec.toolResults)
    const adjustCall: KpToolCall = {
      id: 'apply_damage',
      name: 'adjust_hp',
      arguments: JSON.stringify({ delta: -4, characterId: 'actor' }),
    }
    const third = await runGraph({
      messages: afterRoll,
      responder: () => ({ content: '', toolCalls: [adjustCall] }),
    })
    expect(third.calls.map(call => call.phase)).toEqual(['generate'])
    expect(third.state.playerIntent).toBe('tool_continuation')
    expect(third.state.actionResolutionSource).toBe('active')
    expect(third.state.requiredTools).toEqual(['adjust_hp'])
    expect(third.state.blockedTools).not.toContain('adjust_hp')
    expect(third.state.toolCalls).toEqual([adjustCall])
    expect(third.calls[0].system).toContain('【工具续接】上一轮已调用：roll_dice')
    expect(third.calls[0].system).toContain('- adjust_hp')
    const thirdPlan = traceData(third.state, 'tool_plan_created')
    expect(thirdPlan.resolutionSource).toBe('active')
    expect(thirdPlan.requiredTools).toEqual(['adjust_hp'])
    const adjustExec = executeCalls(third.state.toolCalls, world)
    expect(adjustExec.toolResults[0].content).toBe('HP adjusted by -4')
    expect(adjustExec.displayMessages[0].content).toBe('HP -4')
    expect(world.sheets.actor.derived.hp).toBe(8)
  })

  it('keeps aid multi-tool resolution across a check and a patient-targeted first_aid call', async () => {
    const world = makeWorld()
    const baseMessages: KpMessage[] = [
      { role: 'system', content: '你是守秘人。' },
      { role: 'user', content: '我对沈秋做急救检定，试着处理他手上的伤。' },
    ]
    const aidCheckCall: KpToolCall = {
      id: 'aid_check',
      name: 'skill_check',
      arguments: JSON.stringify({ skillName: '急救', skillValue: 65, difficulty: 'regular', characterId: 'actor' }),
    }
    const first = await runGraph({
      messages: baseMessages,
      responder: () => ({ content: '', toolCalls: [aidCheckCall] }),
    })
    expect(first.calls.map(call => call.phase)).toEqual(['generate'])
    expect(first.state.playerIntent).toBe('skill_check')
    expect(first.state.actionResolutionSource).toBe('active')
    expect(first.state.requiredTools).toEqual(['skill_check'])
    expect(first.state.blockedTools).toEqual([])
    expect(first.state.toolCalls).toEqual([aidCheckCall])
    expect(traceData(first.state, 'intent_classified').source).toBe('rule')
    const checkExec = withRandomSequence([0.5], () => executeCalls(first.state.toolCalls, world))
    expect(parseToolContent(checkExec.toolResults[0].content)).toEqual({
      roll: 51,
      threshold: 65,
      skillName: '急救',
      skillValue: 65,
      difficulty: 'regular',
      success: true,
      result: 'regular_success',
      isPush: false,
    })
    expect(world.sheets.actor.derived.hp).toBe(12)
    expect(world.sheets.patient.derived.hp).toBe(6)

    const afterCheck = appendToolExchange(baseMessages, first.state.toolCalls ?? [], checkExec.toolResults)
    const firstAidCall: KpToolCall = {
      id: 'aid_apply',
      name: 'first_aid',
      arguments: JSON.stringify({ success: true, characterId: 'patient' }),
    }
    const second = await runGraph({
      messages: afterCheck,
      responder: () => ({ content: '', toolCalls: [firstAidCall] }),
    })
    expect(second.calls.map(call => call.phase)).toEqual(['generate'])
    expect(second.state.playerIntent).toBe('tool_continuation')
    expect(second.state.actionResolutionSource).toBe('active')
    expect(second.state.requiredTools).toEqual([])
    expect(second.state.blockedTools).toEqual([])
    expect(second.state.toolCalls).toEqual([firstAidCall])
    expect(second.state.validationResult).toBe('valid')
    expect(second.calls[0].system).toContain('【工具续接】上一轮已调用：skill_check')
    expect(second.calls[0].system).not.toContain('### 本次必须调用的工具')
    expect(second.calls[0].system).not.toContain('### 本轮禁止调用的工具')
    const plan = traceData(second.state, 'tool_plan_created')
    expect(plan.resolutionSource).toBe('active')
    expect(plan.requiredTools).toEqual([])

    const aidExec = executeCalls(second.state.toolCalls, world)
    expect(parseToolContent(aidExec.toolResults[0].content)).toEqual({ healed: 1, stabilized: false })
    expect(aidExec.displayMessages[0].content).toBe('急救成功，HP +1')
    expect(world.sheets.actor.derived.hp).toBe(12)
    expect(world.sheets.patient.derived.hp).toBe(7)
    expect(world.sheets.patient.isDying).toBe(false)
  })

  it('keeps a script-gated public clue call and executes grant_clue with the exact clueId', async () => {
    const world = makeWorld()
    const preparedScript = parseScriptContent(JSON.stringify({
      meta: { title: '阅览室', ruleSystem: 'COC7' },
      scenes: [{ id: 'reading', name: '阅览台', clueIds: ['notice'] }],
      clues: [{ id: 'notice', description: '闭馆表旁的公开便条写着周三维修' }],
      npcs: [],
    }))
    if (!preparedScript) throw new Error('fixture script must parse')
    const clueCall: KpToolCall = {
      id: 'public_clue',
      name: 'grant_clue',
      arguments: JSON.stringify({ description: '闭馆表旁的公开便条写着周三维修', clueId: 'notice' }),
    }
    const { state, calls } = await runGraph({
      userText: '我读一下摆在面前的公开告示。',
      storyContext: {
        storyOwnerId: 7,
        scriptId: 'reading-fixture.json',
        sceneName: '阅览台',
        openClues: [],
        preparedScript,
      },
      responder: (phase) => {
        if (phase === 'classifier') return 'narrative'
        return { content: '你读完了告示。', toolCalls: [clueCall] }
      },
    })

    expect(calls.map(call => call.phase)).toEqual(['classifier', 'generate'])
    expect(classifierInput(calls[0])).toBe('我读一下摆在面前的公开告示。')
    expect(state.playerIntent).toBe('narrative')
    expect(state.actionResolutionSource).toBe('none')
    expect(state.requiredTools).toEqual([])
    expect(state.blockedTools).toEqual([])
    expect(state.validationResult).toBe('valid')
    expect(state.toolCalls).toEqual([clueCall])
    expect(calls[1].system).toContain('闭馆表旁的公开便条写着周三维修')
    expect(calls[1].system).toContain('grant_clue')
    expect(calls[1].system).not.toContain('### 本轮禁止调用的工具')
    expect(state.toolPlan).toContain('闭馆表旁的公开便条写着周三维修')

    const executed = executeCalls(state.toolCalls, world)
    expect(executed.toolResults[0].content).toBe('Clue granted: 闭馆表旁的公开便条写着周三维修')
    expect(executed.displayMessages[0].content).toBe('获得线索: 闭馆表旁的公开便条写着周三维修')
    expect(world.clues).toEqual([{ description: '闭馆表旁的公开便条写着周三维修', clueId: 'notice' }])
  })

  it('routes an explicit endgame request to a validated and executed end_game call', async () => {
    const world = makeWorld()
    const endCall: KpToolCall = {
      id: 'end_1',
      name: 'end_game',
      arguments: JSON.stringify({ outcome: 'truth', title: '真相大白', summary: '调查员揭开真相，故事落幕。' }),
    }
    const { state, calls } = await runGraph({
      userText: '我们结束冒险吧',
      responder: () => ({ content: '故事落幕。', toolCalls: [endCall] }),
    })

    expect(calls.map(call => call.phase)).toEqual(['generate'])
    expect(state.playerIntent).toBe('endgame')
    expect(state.actionResolutionSource).toBe('active')
    expect(state.requiredTools).toEqual(['end_game'])
    expect(state.blockedTools).toEqual([])
    expect(state.validationResult).toBe('valid')
    expect(state.toolCalls).toEqual([endCall])
    const intent = traceData(state, 'intent_classified')
    expect(intent.intent).toBe('endgame')
    expect(intent.source).toBe('detectEndgameIntent')
    const plan = traceData(state, 'tool_plan_created')
    expect(plan.resolutionSource).toBe('active')
    expect(plan.requiredTools).toEqual(['end_game'])
    expect(calls[0].system).toContain('### 本次必须调用的工具')
    expect(calls[0].system).toContain('- end_game')

    const executed = executeCalls(state.toolCalls, world)
    expect(executed.toolResults[0].content).toBe('Game ended: 真相大白')
    expect(executed.displayMessages[0].content).toBe('游戏结束: 真相大白')
    expect(world.ending).toEqual({
      outcome: 'truth',
      title: '真相大白',
      summary: '调查员揭开真相，故事落幕。',
      epilogueOptions: [],
      keyFacts: [],
      keyTurnIds: [],
    })
  })
})

describe('quoted endgame and ambiguity fallback', () => {
  it('blocks quoted endgame at planning and execution', async () => {
    const world = makeWorld()
    const before = JSON.stringify(world)
    const { state, calls } = await runGraph({
      userText: '他喊“快结束冒险”',
      responder: () => ({ content: '你听见他喊了一声。', toolCalls: [{ id: 'quoted', name: 'end_game', arguments: '{}' }] }),
    })
    expect(calls.map(c => c.phase)).toEqual(['generate'])
    expect(state.blockedTools).toContain('end_game')
    expectNoToolExecution(state, world, before)
  })

  it('uses classifier fallback for ordinary ambiguous narrative without early tools or mutation', async () => {
    const world = makeWorld()
    const beforeWorld = JSON.stringify(world)
    const { state, calls } = await runGraph({
      userText: '今天天气不错',
      responder: (phase) => phase === 'classifier'
        ? 'narrative'
        : { content: DEFAULT_RESPONSE, toolCalls: [] },
    })

    expect(calls.map(call => call.phase)).toEqual(['classifier', 'generate'])
    expect(classifierInput(calls[0])).toBe('今天天气不错')
    expect(state.playerIntent).toBe('narrative')
    expect(state.actionResolutionSource).toBe('none')
    expect(state.effectiveUserText).toBe('今天天气不错')
    expect(state.requiredTools).toEqual([])
    expect(state.blockedTools).toEqual([])
    expect(traceData(state, 'intent_classified').rawLLMOutput).toBe('narrative')
    const plan = traceData(state, 'tool_plan_created')
    expect(plan.resolutionSource).toBe('none')
    expect(plan.requiredTools).toEqual([])
    expect(calls[1].system).not.toContain('### 本次必须调用的工具')
    expect(calls[1].system).not.toContain('### 本轮禁止调用的工具')
    expectNoToolExecution(state, world, beforeWorld)
  })

})
