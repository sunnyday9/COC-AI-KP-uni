// Migrated from original/ai-trpg-web/electron/agent/__tests__/kpGraph.spec.ts
import { describe, it, expect, vi } from 'vitest'
import { createKPGraph, invokeKPAgent, type KpMessage, type InvokeLLM, type InvokeLLMResult } from '../kpGraph.js'

describe('server/agent/kpGraph', () => {
  it('routes combat intent and forces missing tool calls', async () => {
    const invokeLLM = async (msgs: KpMessage[]): Promise<InvokeLLMResult> => {
      const last = msgs[msgs.length - 1]?.content ?? ''
      // intent classifier
      if (msgs[0]?.role === 'system' && String(msgs[0]?.content).includes('只回复一个英文意图关键词')) {
        return 'combat'
      }
      // force-tools call
      if (last.includes('请立即调用以下工具')) {
        return { content: '', toolCalls: [{ id: 't1', name: 'skill_check', arguments: '{"skillName":"斗殴","skillValue":50,"difficulty":"regular"}' }] }
      }
      // generate without tool calls (invalid)
      return { content: '你扑上去试图攻击对方。', toolCalls: [] }
    }

    const graph = createKPGraph(invokeLLM)
    const result = (await graph.invoke({
      messages: [
        { role: 'system', content: 'sys' },
        { role: 'user', content: '我攻击他' },
      ],
    })) as Record<string, unknown>

    expect(result.validationResult === 'valid' || result.validationResult === 'max_retries').toBe(true)
    expect(Array.isArray(result.toolCalls)).toBe(true)
    expect((result.toolCalls as { name: string }[])[0].name).toBe('skill_check')
  })

  it('cleans text-simulated dice and still requests required tools', async () => {
    const invokeLLM = async (msgs: KpMessage[]): Promise<InvokeLLMResult> => {
      const last = msgs[msgs.length - 1]?.content ?? ''
      if (msgs[0]?.role === 'system' && String(msgs[0]?.content).includes('只回复一个英文意图关键词')) {
        return 'combat'
      }
      if (last.includes('请立即调用以下工具')) {
        return { content: '', toolCalls: [{ id: 't1', name: 'skill_check', arguments: '{}' }] }
      }
      return { content: 'd100: 45 你命中了。', toolCalls: [] }
    }

    const graph = createKPGraph(invokeLLM)
    const result = (await graph.invoke({
      messages: [
        { role: 'system', content: 'sys' },
        { role: 'user', content: '我攻击他' },
      ],
    })) as Record<string, unknown>
    expect(result.response).toBe('你命中了。')
    expect(result.validationResult).toBe('valid')
    expect(Array.isArray(result.toolCalls)).toBe(true)
    expect((result.toolCalls as { name: string }[]).some((t) => t.name === 'skill_check')).toBe(true)
  })

  it.each([
    ['我查看四周', []],
    ['我攻击他', [{ id: 'hit', name: 'melee_attack', arguments: '{}' }]],
    ['我攻击他', [{ id: 'shot', name: 'ranged_attack', arguments: '{}' }]],
  ] as const)('cleans %s with %j and no missing tool without a retry', async (content, calls) => {
    const llm = vi.fn<InvokeLLM>().mockResolvedValue({ content: 'd100: 45 灯灭了。', toolCalls: [...calls] })
    const result = await invokeKPAgent([{ role: 'user', content }], llm)
    expect(llm).toHaveBeenCalledTimes(1)
    expect(result.content).toBe('灯灭了。')
    expect(result.toolCalls ?? []).toEqual(calls)
  })

  it('requests only the missing tool and keeps distinct checks in order', async () => {
    const checks = ['gemini_tc_0', 'gemini_tc_1'].map(id => ({ id, name: 'skill_check', arguments: '{"skillName":"侦查"}' }))
    const listen = { id: 'gemini_tc_1', name: 'skill_check', arguments: '{"skillName":"聆听"}' }
    const loss = { id: 'san', name: 'san_check', arguments: '{"characterId":"alice"}' }
    const move = { id: 'move', name: 'transition_scene', arguments: '{"sceneName":"书房"}' }
    const llm = vi.fn<InvokeLLM>()
      .mockResolvedValueOnce({ content: '你推开了门。', toolCalls: [...checks, loss] })
      .mockResolvedValueOnce({ content: 'HP 降至 4', toolCalls: [
        { ...checks[0], id: 'again' }, listen, { ...loss, id: 'duplicate' }, move, move,
      ] })
    const result = await invokeKPAgent([{ role: 'user', content: '查看走廊' }], llm,
      { sanity: { autoCheck: true }, forceTransitionScene: true })
    expect(llm).toHaveBeenCalledTimes(2)
    const retry = llm.mock.calls[1][0]
    expect(retry.at(-1)?.content).toContain('以下工具: transition_scene。')
    expect(retry[0].content).not.toContain('san_check')
    expect(result.content).toBe('你推开了门。')
    expect(result.toolCalls).toEqual([...checks, loss, { ...listen, id: expect.any(String) }, move])
    expect(new Set(result.toolCalls?.map(call => call.id)).size).toBe(5)
  })

  it('stops after a failed retry and keeps the cleaned narrative and first calls', async () => {
    const hp = { id: 'hp', name: 'adjust_hp', arguments: '{"delta":-1}' }
    const llm = vi.fn<InvokeLLM>()
      .mockResolvedValueOnce({ content: 'HP 降至 4 他倒下了。', toolCalls: [hp] })
      .mockRejectedValue(new Error('mock retry failed'))
    const result = await invokeKPAgent([{ role: 'user', content: '我攻击他' }], llm)
    expect(llm).toHaveBeenCalledTimes(2)
    expect(result.content).toBe('他倒下了。')
    expect(result.toolCalls).toEqual([hp])
  })

  it('keeps a missing check missing after one retry that only repeats a roll', async () => {
    const roll = { id: 'r1', name: 'roll_dice', arguments: '{"sides":8}' }
    const llm = vi.fn<InvokeLLM>()
      .mockResolvedValueOnce({ toolCalls: [roll] })
      .mockResolvedValue({ toolCalls: [{ ...roll, id: 'r2' }] })
    const result = await createKPGraph(llm).invoke({ messages: [{ role: 'user', content: '我攻击他' }] })
    expect(llm).toHaveBeenCalledTimes(2)
    expect(result.validationResult).toBe('max_retries')
    expect(result.toolCalls).toEqual([roll])
  })

  it.each(['before', 'after'])('accepts the attack without the extra HP change %s it', async (position) => {
    const attack = { id: 'hit', name: 'melee_attack', arguments: '{"characterId":"a","investigatorSide":"B"}' }
    const hp = { id: 'hp', name: 'adjust_hp', arguments: '{"characterId":"a","delta":-2}' }
    const llm = vi.fn<InvokeLLM>()
      .mockResolvedValueOnce({ content: '你拔出刀。' })
      .mockResolvedValueOnce({ toolCalls: position === 'before' ? [hp, attack] : [attack, hp] })
    const result = await createKPGraph(llm).invoke({ messages: [{ role: 'user', content: '我攻击他' }] })
    expect(result.validationResult).toBe('valid')
    expect(result.toolCalls).toEqual([attack])
  })

  it('accepts each investigator once when a missing adjustment is repeated with fresh IDs', async () => {
    const a = { id: 'a', name: 'adjust_hp', arguments: '{"characterId":"a","delta":-2}' }
    const b = { id: 'b', name: 'adjust_hp', arguments: '{"characterId":"b","delta":-2}' }
    const llm = vi.fn<InvokeLLM>()
      .mockResolvedValueOnce({ content: '碎石落下。' })
      .mockResolvedValueOnce({ toolCalls: [a, { ...a, id: 'duplicate' }, b] })
    const result = await invokeKPAgent([
      { role: 'user', content: '敌人向我们开枪。' },
      { role: 'assistant', content: '', tool_calls: [{ id: 'hit', function: { name: 'skill_check' } }] },
      { role: 'tool', tool_call_id: 'hit', content: '{"success":true,"skillName":"射击"}' },
      { role: 'assistant', content: '', tool_calls: [{ id: 'roll', function: { name: 'roll_dice' } }] },
      { role: 'tool', tool_call_id: 'roll', content: '{"roll":2,"sides":6}' },
    ], llm)
    expect(llm.mock.calls[1][0].at(-1)?.content).toContain('以下工具: adjust_hp。')
    expect(result.toolCalls).toEqual([a, b])
  })

  it('replaces a first-pass adjust_hp on the same target when retry supplies melee_attack', async () => {
    const hpA = { id: 'hpA', name: 'adjust_hp', arguments: '{"characterId":"a","delta":-2}' }
    const sanA = { id: 'sanA', name: 'adjust_san', arguments: '{"characterId":"a","delta":-1}' }
    const attackA = { id: 'hitA', name: 'melee_attack', arguments: '{"characterId":"a","investigatorSide":"B"}' }
    const llm = vi.fn<InvokeLLM>()
      .mockResolvedValueOnce({ content: '你扑上去。', toolCalls: [hpA, sanA] })
      .mockResolvedValueOnce({ toolCalls: [attackA] })
    const result = await createKPGraph(llm).invoke({ messages: [{ role: 'user', content: '我攻击他' }] })
    expect(result.validationResult).toBe('valid')
    expect(result.toolCalls).toEqual([sanA, attackA])
  })

  it('keeps first-pass adjust_hp for another investigator when retry supplies melee_attack', async () => {
    const hpA = { id: 'hpA', name: 'adjust_hp', arguments: '{"characterId":"a","delta":-2}' }
    const attackB = { id: 'hitB', name: 'melee_attack', arguments: '{"characterId":"b","investigatorSide":"B"}' }
    const llm = vi.fn<InvokeLLM>()
      .mockResolvedValueOnce({ content: '混战爆发。', toolCalls: [hpA] })
      .mockResolvedValueOnce({ toolCalls: [attackB] })
    const result = await createKPGraph(llm).invoke({ messages: [{ role: 'user', content: '我攻击他' }] })
    expect(result.validationResult).toBe('valid')
    expect(result.toolCalls).toEqual([hpA, attackB])
  })

  it.each(['before', 'after'])('supersedes retry adjust_hp %s melee_attack when both roll_dice and adjust_hp are missing', async (position) => {
    const attack = { id: 'hit', name: 'melee_attack', arguments: '{"characterId":"a","investigatorSide":"B"}' }
    const hp = { id: 'hp', name: 'adjust_hp', arguments: '{"characterId":"a","delta":-2}' }
    const llm = vi.fn<InvokeLLM>()
      .mockResolvedValueOnce({ content: '刀锋落下。' })
      .mockResolvedValueOnce({ toolCalls: position === 'before' ? [hp, attack] : [attack, hp] })
    const result = await createKPGraph(llm).invoke({
      messages: [
        { role: 'user', content: '两个敌人同时开枪。' },
        { role: 'assistant', content: '', tool_calls: [{ id: 'first', function: { name: 'skill_check' } }] },
        { role: 'tool', tool_call_id: 'first', content: '{"success":true,"skillName":"射击"}' },
        { role: 'assistant', content: '', tool_calls: [
          { id: 'second', function: { name: 'skill_check' } }, { id: 'roll', function: { name: 'roll_dice' } },
        ] },
        { role: 'tool', tool_call_id: 'second', content: '{"success":true,"skillName":"射击"}' },
        { role: 'tool', tool_call_id: 'roll', content: '{"roll":4,"sides":6}' },
      ],
    })
    expect(result.requiredTools).toEqual(['roll_dice', 'adjust_hp'])
    expect(result.validationResult).toBe('valid')
    expect(result.toolCalls).toEqual([attack])
  })

  it('preserves distinct grant_clue calls while deduplicating identical ones in a retry', async () => {
    const clueA = { id: 'c1', name: 'grant_clue', arguments: '{"description":"泛黄的日记"}' }
    const clueB = { id: 'c2', name: 'grant_clue', arguments: '{"description":"生锈的铜钥匙"}' }
    const clueADup = { id: 'c3', name: 'grant_clue', arguments: '{"description":"泛黄的日记"}' }
    const llm = vi.fn<InvokeLLM>()
      .mockResolvedValueOnce({ content: '你翻开抽屉。' })
      .mockResolvedValueOnce({ toolCalls: [clueA, clueB, clueADup] })
    const result = await createKPGraph(llm).invoke({
      messages: [
        { role: 'user', content: '我观察房间。' },
        { role: 'assistant', content: '房间很暗。', tool_calls: [] },
        { role: 'user', content: '我再看看书桌。' },
        { role: 'assistant', content: '桌上落满灰尘。', tool_calls: [] },
        { role: 'user', content: '我仔细翻找抽屉。' },
      ],
    })
    expect(result.validationResult).toBe('valid')
    expect(result.toolCalls).toEqual([clueA, clueB])
  })

  it.each(['before', 'after'])('supersedes retry opposed_check %s melee_attack on the same combat target', async (position) => {
    const opposed = { id: 'opp', name: 'opposed_check', arguments: '{"characterId":"a","sideAName":"甲","sideBName":"敌"}' }
    const attack = { id: 'hit', name: 'melee_attack', arguments: '{"characterId":"a","investigatorSide":"B"}' }
    const llm = vi.fn<InvokeLLM>()
      .mockResolvedValueOnce({ content: '你挥拳迎上。' })
      .mockResolvedValueOnce({ toolCalls: position === 'before' ? [opposed, attack] : [attack, opposed] })
    const result = await createKPGraph(llm).invoke({ messages: [{ role: 'user', content: '我攻击他' }] })
    expect(result.validationResult).toBe('valid')
    expect(result.toolCalls).toEqual([attack])
  })

  it('strips nested simulated damage in narrative output without retrying', async () => {
    const llm = vi.fn<InvokeLLM>().mockResolvedValue({ content: '你受到 3 点（1d6=4）伤害。', toolCalls: [] })
    const result = await invokeKPAgent([{ role: 'user', content: '我查看四周' }], llm)
    expect(llm).toHaveBeenCalledTimes(1)
    expect(result.content).toBe('你。')
  })
})
