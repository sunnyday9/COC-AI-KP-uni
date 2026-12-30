import { describe, expect, it, vi } from 'vitest'
import { createKPGraph, type KpMessage } from '../../agent/kpGraph.js'
import { buildRoomTurnMessages } from '../kpPromptService.js'
import { buildInvokeLLM } from '../kpAgentService.js'
import { getAiConfig } from '../settingsService.js'

const provider = vi.hoisted(() => vi.fn())
vi.mock('../aiService.js', () => ({ chatForAgent: provider }))

const room = {
  storyName: '手工课', scene: '教室', clues: [], characters: [], kpMemory: [], longTermSummary: '',
  messages: [{ role: 'player' as const, content: '我打算折纸。' }],
}
const storyContext = { sceneId: '教室', openClues: [] }

describe('room prompt through the real graph and provider adapter', () => {
  it.each(['rag', 'dossier'] as const)('keeps a routine correction grounded in %s', async workflow => {
    const facts = '桌上只有玩家自己的水杯和纸样。'
    const action = '我取消折纸，只拿走自己的水杯。'
    const messages = buildRoomTurnMessages(room, workflow === 'rag' ? facts : '', action, {
      workflow, sceneBlock: workflow === 'dossier' ? facts : '',
    })
    provider.mockReset().mockResolvedValue({
      content: '你拿走了自己的水杯。',
      toolCalls: [
        { id: 'x', name: 'grant_clue', arguments: '{"description":"纸样有编号"}' },
        { id: 'y', name: 'transition_scene', arguments: '{"sceneName":"走廊"}' },
        { id: 'z', name: 'skill_check', arguments: '{"skillName":"侦查","skillValue":50}' },
      ],
    })
    const graph = createKPGraph(buildInvokeLLM(1, getAiConfig(1), { stream: false }))
    const result = await graph.invoke({ messages, storyContext })
    const requests = provider.mock.calls.map(([, req]) => req)
    expect(requests).toHaveLength(1)
    expect(requests[0].tools.length).toBeGreaterThan(0)
    const system = requests[0].messages.find((m: KpMessage) => m.role === 'system').content
    expect(system).toContain(facts)
    expect(system).toContain('最新有效行动')
    expect(system).not.toMatch(/给出 2～3 个|使用全感官|每一轮回复中|引入新戏剧性事件|必须准备至少 2-3 条/)
    expect(requests[0].messages.at(-1).content).toBe(action)
    expect(result.requiredTools).toEqual([])
    expect(result.toolCalls ?? []).toEqual([])
  })

  it.each([
    '我取消检定，只拿走自己的水杯',
    '我不再侦查，只拿走自己的水杯',
    '我取消攻击，不要挥拳，只站在原地',
    '我攻击它。算了，取消刚才的动作，只站在原地。',
    '我做侦查检定。不，改为拿走自己的水杯。',
    '我开枪，等等，还是算了。',
    '我刚才说要结束冒险，现在改成只拿走自己的水杯。',
  ])('never executes a superseded action or forces a retry for %s', async content => {
    const model = vi.fn(async (messages: KpMessage[]) => messages[0].content.includes('只回复一个英文意图')
      ? 'narrative'
      : { content: '', toolCalls: ['skill_check', 'grant_clue', 'melee_attack', 'end_game'].map(name =>
          ({ id: name, name, arguments: '{}' })) })
    const result = await createKPGraph(model).invoke({ messages: [{ role: 'user', content }], storyContext })
    expect(result.requiredTools).toEqual([])
    expect(result.toolCalls ?? []).toEqual([])
    expect(result.retryCount).toBe(0)
  })
})

it('does not reintroduce a hidden clue through the graph during a routine correction', async () => {
  const secret = '抽屉夹层里有一封信'
  const model = vi.fn(async (_messages: KpMessage[]) => '收到。')
  const graph = createKPGraph(model, 1)
  await graph.invoke({
    messages: [{ role: 'user', content: '我取消检定，只拿走自己的水杯' }],
    storyContext: {
      ...storyContext, scriptId: 'room-story',
      preparedScript: {
        scenes: [{ id: 'class', name: '教室', clueIds: ['letter'] }],
        clues: [{ id: 'letter', description: secret }], npcs: [],
      },
    },
  })
  expect(JSON.stringify(model.mock.calls)).not.toContain(secret)
})

it.each([
  '【甲】我开枪攻击怪物\n【乙】我不侦查了，改为拿水杯',
  '我毫不犹豫地攻击',
  '我原本打算侦查，现在攻击怪物',
  '我不要侦查而是攻击怪物',
])('preserves a live attack in %s', async content => {
  const result = await createKPGraph(async () => ({ toolCalls: [{ id: 'hit', name: 'melee_attack', arguments: '{}' }] }))
    .invoke({ messages: [{ role: 'user', content }] })
  expect(result.playerIntent).toBe('combat')
  expect(result.retryCount).toBe(0)
  expect(result.toolCalls?.map(c => c.name)).toEqual(['melee_attack'])
})

it('keeps grant_clue allowed when replacing investigation with reading a public notice, while blocking skill_check', async () => {
  const result = await createKPGraph(async () => ({
    content: '你阅读了公开告示。',
    toolCalls: [
      { id: 'c', name: 'skill_check', arguments: '{"skillName":"侦查","skillValue":50}' },
      { id: 'g', name: 'grant_clue', arguments: '{"description":"公开告示写着周三闭馆"}' },
    ],
  })).invoke({
    messages: [{ role: 'user', content: '我不再侦查，改读一下面前的公开告示' }],
    storyContext,
  })
  expect(result.noTools).toBe(false)
  expect(result.blockedTools).toContain('skill_check')
  expect(result.blockedTools).not.toContain('grant_clue')
  expect(result.toolCalls?.map(c => c.name)).toEqual(['grant_clue'])
})

it('keeps transition_scene allowed when replacing investigation with moving to another room', async () => {
  const result = await createKPGraph(async () => ({
    content: '你走向走廊。',
    toolCalls: [
      { id: 'c', name: 'skill_check', arguments: '{"skillName":"侦查","skillValue":50}' },
      { id: 'm', name: 'transition_scene', arguments: '{"sceneName":"走廊"}' },
    ],
  })).invoke({
    messages: [{ role: 'user', content: '我取消刚才的侦查，改成去走廊' }],
    storyContext,
  })
  expect(result.noTools).toBe(false)
  expect(result.blockedTools).toContain('skill_check')
  expect(result.toolCalls?.map(c => c.name)).toEqual(['transition_scene'])
})

it('does not let one speaker cancelling investigation block another speaker reading a public notice', async () => {
  const result = await createKPGraph(async () => ({
    content: '甲阅读了告示，乙收好了水杯。',
    toolCalls: [
      { id: 'g', name: 'grant_clue', arguments: '{"description":"公开告示写着周三闭馆"}' },
    ],
  })).invoke({
    messages: [{ role: 'user', content: '【甲】我读一下公开告示\n【乙】我不侦查了，改为拿水杯' }],
    storyContext,
  })
  expect(result.noTools).toBe(false)
  expect(result.blockedTools).not.toContain('grant_clue')
  expect(result.toolCalls?.map(c => c.name)).toEqual(['grant_clue'])
})

it.each([
  ['我查看告示，上面写着取消聚会通知', 'investigate', 'grant_clue'],
  ['我检查机器，发现它停止运转了', 'investigate', 'skill_check'],
  ['我查看信件，上面写着放弃抵抗', 'investigate', 'grant_clue'],
] as const)('does not misclassify world-text %s as player cancellation', async (content, expectedIntent, allowedTool) => {
  const result = await createKPGraph(async () => ({
    content: '已查看。',
    toolCalls: [{ id: 't1', name: allowedTool, arguments: '{}' }],
  })).invoke({ messages: [{ role: 'user', content }], storyContext })
  expect(result.actionResolutionSource).toBe('active')
  expect(result.playerIntent).toBe(expectedIntent)
  expect(result.noTools).toBe(false)
  expect(result.blockedTools).not.toContain(allowedTool)
  expect(result.toolCalls?.map(c => c.name)).toEqual([allowedTool])
})

it.each([
  ['我不看公告', 'grant_clue'],
  ['我没看公告', 'grant_clue'],
  ['我不想去走廊', 'transition_scene'],
  ['我不太想侦查', 'skill_check'],
  ['我不太想攻击', 'melee_attack'],
] as const)('blocks negated or declined action %s', async (content, blockedTool) => {
  const result = await createKPGraph(async () => ({
    content: '好的。',
    toolCalls: [{ id: 't1', name: blockedTool, arguments: '{}' }],
  })).invoke({ messages: [{ role: 'user', content }], storyContext })
  expect(result.noTools).toBe(true)
  expect(result.blockedTools).toContain(blockedTool)
  expect(result.toolCalls ?? []).toEqual([])
})

it.each([
  ['我站在原地，施法', 'cast_spell'],
  ['我收起自己的背包，然后急救伤员', 'first_aid'],
  ['我只站在原地看告示', 'grant_clue'],
] as const)('does not suppress unrelated tool %s via mundaneOnly', async (content, toolName) => {
  const result = await createKPGraph(async () => ({
    content: '执行中。',
    toolCalls: [{ id: 't1', name: toolName, arguments: '{}' }],
  })).invoke({ messages: [{ role: 'user', content }], storyContext })
  expect(result.noTools).toBe(false)
  expect(result.toolCalls?.map(c => c.name)).toEqual([toolName])
})

it.each([
  ['我取消侦查，改为照看伤员', 'grant_clue'],
  ['我取消移动，改为安抚失去孩子的母亲', 'transition_scene'],
] as const)('does not reopen cancelled tool via compound substring in %s', async (content, blockedTool) => {
  const result = await createKPGraph(async () => ({
    content: '好的。',
    toolCalls: [{ id: 't1', name: blockedTool, arguments: '{}' }],
  })).invoke({ messages: [{ role: 'user', content }], storyContext })
  expect(result.blockedTools).toContain(blockedTool)
  expect(result.toolCalls ?? []).toEqual([])
})

it.each([
  ['我查看取消聚会的通知', 'investigate', 'grant_clue'],
  ['我检查紧急停止开关', 'investigate', 'skill_check'],
  ['我检查机器上的停止按钮', 'investigate', 'skill_check'],
] as const)('does not treat embedded cancellation noun in %s as player cancellation', async (content, expectedIntent, allowedTool) => {
  const result = await createKPGraph(async () => ({
    content: '已查看。',
    toolCalls: [{ id: 't1', name: allowedTool, arguments: '{}' }],
  })).invoke({ messages: [{ role: 'user', content }], storyContext })
  expect(result.actionResolutionSource).toBe('active')
  expect(result.playerIntent).toBe(expectedIntent)
  expect(result.noTools).toBe(false)
  expect(result.blockedTools).not.toContain(allowedTool)
  expect(result.toolCalls?.map(c => c.name)).toEqual([allowedTool])
})

it.each([
  ['我不看写着取消聚会的告示', 'grant_clue'],
  ['我没看到告示上写着取消聚会', 'grant_clue'],
  ['我从未看公告', 'grant_clue'],
  ['我不参加侦查', 'skill_check'],
  ['我不愿意帮忙看公告', 'grant_clue'],
] as const)('blocks natural negation %s even when referencing report text', async (content, blockedTool) => {
  const result = await createKPGraph(async () => ({
    content: '好的。',
    toolCalls: [{ id: 't1', name: blockedTool, arguments: '{}' }],
  })).invoke({ messages: [{ role: 'user', content }], storyContext })
  expect(result.noTools).toBe(true)
  expect(result.blockedTools).toContain(blockedTool)
  expect(result.toolCalls ?? []).toEqual([])
})

it.each([
  ['我站在原地包扎伤员', 'first_aid'],
  ['我收起自己的背包并包扎伤口', 'first_aid'],
] as const)('keeps unclassified action %s executable alongside mundane wording', async (content, toolName) => {
  const result = await createKPGraph(async () => ({
    content: '处理中。',
    toolCalls: [{ id: 't1', name: toolName, arguments: '{}' }],
  })).invoke({ messages: [{ role: 'user', content }], storyContext })
  expect(result.noTools).toBe(false)
  expect(result.toolCalls?.map(c => c.name)).toEqual([toolName])
})

it.each([
  ['我取消侦查，改为看着伤员', 'grant_clue'],
  ['我取消移动，改为等下去', 'transition_scene'],
] as const)('does not reopen cancelled tool via watching/aspect phrase in %s', async (content, blockedTool) => {
  const result = await createKPGraph(async () => ({
    content: '好的。',
    toolCalls: [{ id: 't1', name: blockedTool, arguments: '{}' }],
  })).invoke({ messages: [{ role: 'user', content }], storyContext })
  expect(result.blockedTools).toContain(blockedTool)
  expect(result.toolCalls ?? []).toEqual([])
})

it.each([
  '我攻击它，我立刻取消刚才的攻击',
  '我攻击它，我决定不做了',
  '我攻击它，我现在不做了',
  '我攻击它，我先停手',
  '我攻击它，我马上停止攻击',
  '我攻击它，我收回刚才的话',
])('cancels prior attack when followed by prefixed correction %s', async content => {
  const result = await createKPGraph(async () => ({
    content: '已停手。',
    toolCalls: [
      { id: 'c', name: 'skill_check', arguments: '{}' },
      { id: 'a', name: 'melee_attack', arguments: '{}' },
    ],
  })).invoke({ messages: [{ role: 'user', content }], storyContext })
  expect(result.playerIntent).toBe('narrative')
  expect(result.actionResolutionSource).toBe('cancellation')
  expect(result.noTools).toBe(true)
  expect(result.blockedTools).toContain('melee_attack')
  expect(result.toolCalls ?? []).toEqual([])
})

it('does not treat negated cancellation as cancelling a live attack', async () => {
  const result = await createKPGraph(async () => ({
    content: '继续攻击。',
    toolCalls: [{ id: 'a', name: 'melee_attack', arguments: '{}' }],
  })).invoke({ messages: [{ role: 'user', content: '我攻击它，我不取消攻击' }], storyContext })
  expect(result.playerIntent).toBe('combat')
  expect(result.toolCalls?.map(c => c.name)).toEqual(['melee_attack'])
})

it.each([
  '我攻击它，我收回刚才',
  '我攻击它，先收回刚才',
])('cancels prior attack on bare retraction %s', async content => {
  const result = await createKPGraph(async () => ({
    content: '已收回。',
    toolCalls: [{ id: 'a', name: 'melee_attack', arguments: '{}' }],
  })).invoke({ messages: [{ role: 'user', content }], storyContext })
  expect(result.playerIntent).toBe('narrative')
  expect(result.actionResolutionSource).toBe('cancellation')
  expect(result.noTools).toBe(true)
  expect(result.toolCalls ?? []).toEqual([])
})

it('does not treat a nominalized clause like 但停止的原因不明 as player cancellation', async () => {
  const result = await createKPGraph(async () => ({
    content: '已检查。',
    toolCalls: [{ id: 'c', name: 'skill_check', arguments: '{}' }],
  })).invoke({ messages: [{ role: 'user', content: '我检查机器，但停止的原因不明' }], storyContext })
  expect(result.actionResolutionSource).toBe('active')
  expect(result.playerIntent).toBe('investigate')
  expect(result.noTools).toBe(false)
  expect(result.toolCalls?.map(c => c.name)).toEqual(['skill_check'])
})

it.each([
  '我攻击它，我收回这句话',
  '我攻击它，我收回那句话',
  '我攻击它，我收回那些话',
  '我攻击它，我收回自己的话',
  '我攻击它，我收回刚说的话',
])('cancels prior attack on non-temporal retraction %s', async content => {
  const result = await createKPGraph(async () => ({
    content: '已收回。',
    toolCalls: [{ id: 'a', name: 'melee_attack', arguments: '{}' }],
  })).invoke({ messages: [{ role: 'user', content }], storyContext })
  expect(result.playerIntent).toBe('narrative')
  expect(result.actionResolutionSource).toBe('cancellation')
  expect(result.noTools).toBe(true)
  expect(result.toolCalls ?? []).toEqual([])
})
