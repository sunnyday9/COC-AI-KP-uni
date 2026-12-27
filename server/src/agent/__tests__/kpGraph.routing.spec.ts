import { describe, expect, it, vi } from 'vitest'
import {
  classifyIntentByRules, computeStallLevelFromHistory, createKPGraph,
  extractSanStateFromHistory, shouldTriggerInsanity,
  type InvokeLLM, type KpMessage,
} from '../kpGraph.js'
import { parseScriptContent } from '../scriptContext.js'

const user = (content: string): KpMessage => ({ role: 'user', content })
const reply = (name: string, result: unknown, characterId?: string): KpMessage[] => [
  { role: 'assistant', content: '', tool_calls: [
    { id: 'tc_0', function: { name, arguments: JSON.stringify({ characterId }) } },
  ] },
  { role: 'tool', tool_call_id: 'tc_0', content: typeof result === 'string' ? result : JSON.stringify(result) },
]
const check = (currentSan: number, sanLost: number, id?: string) => reply('san_check', { currentSan, sanLost }, id)
const stalled = [user('查看'), { role: 'assistant', content: '一片寂静。', tool_calls: [] }]

describe('KP progress evidence', () => {
  it.each([2, 4])('does not escalate %i plain room replies with unknown tools', async (count) => {
    const messages = Array.from({ length: count }, () => [
      user('查看'), { role: 'assistant', content: '你在书房里。' },
    ]).flat()
    const llm = vi.fn<InvokeLLM>().mockResolvedValue('你拉开抽屉。')
    const result = await createKPGraph(llm).invoke({ messages: [...messages, user('查看抽屉')] })
    expect(result.requiredTools).toEqual([])
    expect(llm).toHaveBeenCalledTimes(1)
  })

  it('counts one player action once, resets on lookup and stops at unknown history', () => {
    const chain = [user('搜查'), ...reply('skill_check', {}), ...reply('skill_check', {})]
    expect(computeStallLevelFromHistory([...chain, user('再搜查')])).toBe(1)
    expect(computeStallLevelFromHistory([...stalled, ...reply('scene_dossier', {}), ...stalled])).toBe(1)
    expect(computeStallLevelFromHistory([...stalled, user('搜查'), { role: 'assistant', content: '省略了工具' }, ...stalled])).toBe(1)
  })

  it('keeps the four-turn transition but never escalates inside a tool chain', async () => {
    const graph = createKPGraph(async () => '你看向窗外。')
    const history = [...stalled, ...stalled, ...stalled, ...stalled, user('查看窗户')]
    expect((await graph.invoke({ messages: history })).requiredTools).toEqual(['transition_scene'])
    const result = await graph.invoke({ messages: [...history, ...reply('skill_check', { skillName: '侦查' })] })
    expect(result.requiredTools).toEqual([])
    expect(result.narrativeStallLevel).toBe(0)
  })

  it.each(['查看书架', '前往客厅'])('does not force exhausted clues while attempting to %s', async (text) => {
    const preparedScript = parseScriptContent(JSON.stringify({
      scenes: [{ id: 'library', name: '书房', clueIds: ['key'] }, { id: 'hall', name: '客厅' }],
      clues: [{ id: 'key', description: '铜钥匙' }],
    }))
    const graph = createKPGraph(async () => '窗外下着雨。', 1)
    const result = await graph.invoke({
      messages: [...stalled, ...stalled, user(text)],
      storyContext: { scriptId: 'script', sceneName: '书房', preparedScript, openClues: ['key'] },
    })
    expect(result.requiredTools).not.toContain('grant_clue')
  })

  it('renders obtained clue descriptions or ids in the generation prompt', async () => {
    const llm = vi.fn<InvokeLLM>().mockResolvedValue('你拿出钥匙。')
    await createKPGraph(llm).invoke({
      messages: [user('查看线索')],
      storyContext: { openClues: ['photo', { id: 'key', description: '铜钥匙' }, { id: 'diary' }, {}] },
    })
    const prompt = llm.mock.calls[0][0][0].content
    expect(prompt).toContain('已获线索:\n  - photo\n  - 铜钥匙\n  - diary')
    expect(prompt).not.toMatch(/未解决线索|\[object Object\]/)
  })
})

describe('SAN continuation', () => {
  it.each([
    ['reset_day', 'Daily SAN loss reset to 0 (new day).'],
    ['trigger_insanity', '{"insanityState":"normal"}'],
  ])('stops at a completed %s even when the provider reuses call ids', async (name, result) => {
    const history = [...check(60, 6), ...reply(name, result)]
    expect(extractSanStateFromHistory(history)).toBeNull()
    const next = await createKPGraph(async () => '雨停了。').invoke({ messages: [...history, user('查看窗外')] })
    expect(next.playerIntent).toBe('investigate')
    expect(next.requiredTools).toEqual([])
    expect(shouldTriggerInsanity(extractSanStateFromHistory([...history, ...check(54, 1)]))).toBe(false)
  })

  it('counts only matched san_check results, not spells, orphans or another investigator', () => {
    const history = [...check(60, 3, 'a'), ...reply('cast_spell', { sanLost: 7 }, 'b'),
      ...check(60, 3, 'b'), { role: 'tool', tool_call_id: 'unknown', content: '{"sanLost":6}' }]
    expect(extractSanStateFromHistory(history)?.totalSanLost).toBe(3)
    expect(shouldTriggerInsanity(extractSanStateFromHistory(history))).toBe(false)
  })

  it('separates a single loss of five from the day-start fifth', () => {
    const history = [...check(40, 4), ...check(36, 3)]
    expect(shouldTriggerInsanity(extractSanStateFromHistory(history))).toBe(false)
    expect(shouldTriggerInsanity(extractSanStateFromHistory([...history, ...check(33, 1)]))).toBe(true)
    expect(shouldTriggerInsanity(extractSanStateFromHistory(check(3, 3)))).toBe(true)
  })

  it('continues the loss with only trigger_insanity, and never lists it as already called', async () => {
    const graph = createKPGraph(async () => '你感到头晕。')
    const messages = [user('理智检定'), ...check(60, 5)]
    const result = await graph.invoke({ messages })
    expect(result.requiredTools).toEqual(['trigger_insanity'])
    expect(result.toolPlan).not.toMatch(/上一轮已调用：[^。]*trigger_insanity/)
    const settled = await graph.invoke({ messages: [...messages, ...reply('trigger_insanity', { insanityState: 'normal' })] })
    expect(settled.requiredTools).toEqual([])
  })

  it('does not reroll a check to resolve an outstanding loss in full history', async () => {
    const graph = createKPGraph(async () => '你感到头晕。')
    const result = await graph.invoke({ messages: [user('理智检定'), ...check(60, 6), user('查看窗外')] })
    expect(result.requiredTools).toEqual(['trigger_insanity'])
  })

  it('does not let a reset for another character swallow a pending loss', async () => {
    const graph = createKPGraph(async () => '你感到头晕。')
    const result = await graph.invoke({ messages: [
      user('理智检定'), ...check(60, 5, 'a'), ...reply('reset_day', 'Daily SAN loss reset to 0 (new day).', 'b'),
      user('查看窗外'),
    ] })
    expect(result.requiredTools).toEqual(['trigger_insanity'])
  })
})

describe('KP intent and combat plans', () => {
  it.each(['刺鼻的味道', '拿起刺眼的灯', '刺骨的寒风', '我讽刺他', '我讽刺她几句', '讽刺敌人'])('does not classify %s as an attack', (text) => {
    expect(classifyIntentByRules(text)).not.toBe('combat')
  })

  it.each(['刺向敌人', '我要刺杀他', '用刀刺他', '拿匕首刺他', '用刀刺眼睛'])('recognizes %s', (text) => {
    expect(classifyIntentByRules(text)).toBe('combat')
  })

  it('routes explicit checks through the narrative planner and generator', async () => {
    const llm = vi.fn<InvokeLLM>().mockResolvedValue({ toolCalls: [{ id: 'c', name: 'skill_check', arguments: '{}' }] })
    const result = await createKPGraph(llm).invoke({ messages: [user('我撬锁')] })
    expect(result.agentType).toBe('narrative')
    expect(result.requiredTools).toEqual(['skill_check'])
    expect(llm.mock.calls[0][0][0].content).not.toContain('genericAgent')
  })

  it.each(['melee_attack', 'ranged_attack', 'opposed_check'])('accepts %s without retrying a separate skill_check', async (name) => {
    const llm = vi.fn<InvokeLLM>().mockResolvedValue({ toolCalls: [{ id: 'c', name, arguments: '{}' }] })
    await createKPGraph(llm).invoke({ messages: [user('攻击敌人')] })
    expect(llm).toHaveBeenCalledTimes(1)
    const prompt = llm.mock.calls[0][0][0].content
    expect(prompt).toContain('melee_attack')
    expect(prompt).toContain('opposed_check')
    expect(prompt).toContain('ranged_attack')
    expect(prompt).not.toMatch(/必须调用 skill_check|必须通过工具链完成（skill_check|^- skill_check$/m)
  })

  it('does not turn a random roll into damage even after a previous combat turn', async () => {
    const graph = createKPGraph(async () => '远处传来钟声。')
    const result = await graph.invoke({ messages: [
      user('攻击'), ...reply('skill_check', { success: true, skillName: '手枪' }),
      user('查看随机事件表'), ...reply('roll_dice', { roll: 3, sides: 6 }),
    ] })
    expect(result.requiredTools).toEqual([])
    expect(result.toolPlan).not.toContain('必须调用 adjust_hp')
  })

  it('continues combat tool evidence even when user wording missed the rule table', async () => {
    const graph = createKPGraph(async () => '拳头砸中了对方的下颌。')
    const result = await graph.invoke({ messages: [
      user('我一拳砸向他'), ...reply('skill_check', { success: true, skillName: '格斗' }),
    ] })
    expect(result.requiredTools).toEqual(['roll_dice'])
  })

  it('keeps an already resolved attack from turning a same-batch roll into more damage', async () => {
    const graph = createKPGraph(async () => '尘埃落定。')
    const result = await graph.invoke({ messages: [
      user('攻击'), ...reply('skill_check', { success: true, skillName: '手枪' }),
      { role: 'assistant', content: '', tool_calls: [
        { id: 'atk', function: { name: 'ranged_attack', arguments: '{}' } },
        { id: 'die', function: { name: 'roll_dice', arguments: '{}' } },
      ] },
      { role: 'tool', tool_call_id: 'atk', content: '{"hit":true,"damageDealt":4}' },
      { role: 'tool', tool_call_id: 'die', content: '{"roll":5,"sides":6}' },
    ] })
    expect(result.requiredTools).toEqual([])
  })

  it('ignores summary-headed error payloads in SAN history', () => {
    const history = [
      ...check(60, 6),
      ...reply('san_check', '【结果摘要】error: nope\n{"currentSan":60,"sanLost":9}'),
    ]
    expect(extractSanStateFromHistory(history)).toEqual({ currentSan: 60, totalSanLost: 6 })
    const resetErr = [
      ...check(60, 6),
      ...reply('reset_day', '【结果摘要】error: nope\n{"ok":false}'),
    ]
    expect(extractSanStateFromHistory(resetErr)).toEqual({ currentSan: 60, totalSanLost: 6 })
  })

  it('does not treat a social opposed_check win as combat damage', async () => {
    const graph = createKPGraph(async () => '他被你的话打动了。')
    const opposed: KpMessage[] = [
      { role: 'assistant', content: '', tool_calls: [{ id: 'opp', function: { name: 'opposed_check', arguments: '{"sideAName":"说服","sideBName":"拳击手"}' } }] },
      { role: 'tool', tool_call_id: 'opp', content: '{"winner":"A","bothFailed":false}' },
    ]
    const first = await graph.invoke({ messages: [user('我试图说服他'), ...opposed] })
    expect(first.requiredTools).toEqual([])
    const afterRoll = await graph.invoke({ messages: [user('我试图说服他'), ...opposed, ...reply('roll_dice', { roll: 4, sides: 6 })] })
    expect(afterRoll.requiredTools).toEqual([])
  })

  it.each([
    ['我一拳砸向他', { sideAName: '调查员格斗', sideBName: 'NPC闪避' }],
    ['我攻击他', { sideAName: '甲', sideBName: '敌' }],
  ])('continues combat opposed_check win for %s', async (text, args) => {
    const graph = createKPGraph(async () => '拳锋撞上了对方。')
    const opposed: KpMessage[] = [
      { role: 'assistant', content: '', tool_calls: [{ id: 'opp', function: { name: 'opposed_check', arguments: JSON.stringify(args) } }] },
      { role: 'tool', tool_call_id: 'opp', content: '{"winner":"A","bothFailed":false}' },
    ]
    const first = await graph.invoke({ messages: [user(text), ...opposed] })
    expect(first.requiredTools).toEqual(['roll_dice'])
    const afterRoll = await graph.invoke({ messages: [user(text), ...opposed, ...reply('roll_dice', { roll: 4, sides: 6 })] })
    expect(afterRoll.requiredTools).toEqual(['adjust_hp'])
  })

  it('keeps an already resolved attack from turning an unrelated roll into more damage', async () => {
    const graph = createKPGraph(async () => '尘埃落定。')
    const result = await graph.invoke({ messages: [
      user('开枪攻击'), ...reply('ranged_attack', { hit: true, damage: 3 }),
      ...reply('roll_dice', { roll: 5, sides: 6 }),
    ] })
    expect(result.requiredTools).toEqual([])
  })

  it.each(['这个团就到这里，封存', '我们不玩了', '结局吧'])('B-14c: does not force end_game on structured-ending rooms for %s', async (text) => {
    const llm = vi.fn<InvokeLLM>().mockResolvedValue('夜风吹过窗棂。')
    const result = await createKPGraph(llm).invoke({
      messages: [user(text)],
      storyContext: { terminalEndings: [{ name: '真相结局', condition: '揭开真相', outcome: '真相公开。' }] },
    })
    expect(result.playerIntent).not.toBe('endgame')
    expect(result.requiredTools).not.toContain('end_game')
    expect(llm.mock.calls.some((call) => call[0].at(-1)?.content?.includes('请立即调用以下工具'))).toBe(false)
  })
})
