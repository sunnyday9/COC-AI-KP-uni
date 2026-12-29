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
