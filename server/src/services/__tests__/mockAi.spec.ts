import { afterEach, describe, expect, it, vi } from 'vitest'
import { COC_KP_TOOLS } from '../../../../shared/tools/cocTools.js'
import { chat, chatForAgent, chatForRag, listModels } from '../aiService.js'
import { invokeKp, invokeKpStream } from '../kpAgentService.js'
import { BadRequestError, UpstreamError } from '../../utils/errors.js'

/**
 * MOCK_AI mode tests (Task 11, Phase 10).
 *
 * Contract under test:
 *  - MOCK_AI=1 short-circuits every AI entry point with a deterministic script
 *    BEFORE settings resolution — no API key / model / baseUrl required.
 *  - The KP LangGraph state machine still runs for real: the mock only answers
 *    the LLM calls (classifier keyword, keyword→toolCalls, continuation chain).
 *  - chat() → fixed content (+ chunks when streaming); listModels() → fixed
 *    option; chatForRag() → fixed parseable output.
 *  - MOCK_AI unset → behavior is bit-identical to baseline (config never read):
 *    chat without settings still raises the settings-required BadRequestError.
 */

const MOCK_ENV: Record<string, string> = {
  MOCK_AI: '1',
  PORT: '3199',
  JWT_SECRET: 'test-secret',
  DATA_DIR: 'mock-ai-test-data',
  RAG_DATA_DIR: 'mock-ai-test-rag',
  UPLOADS_DIR: 'mock-ai-test-uploads',
}

// The real graph intentionally remains in this contract suite. Its first
// LangGraph construction includes native/provider module loading and is much
// slower than the unit-level mock tests below.
const REAL_GRAPH_TIMEOUT_MS = 60_000

afterEach(() => {
  vi.unstubAllEnvs()
})

function stubMockEnv() {
  for (const [k, v] of Object.entries(MOCK_ENV)) vi.stubEnv(k, v)
}

describe('MOCK_AI=1 — chat (api-contract §3)', () => {
  it('returns fixed content without any settings configured', async () => {
    stubMockEnv()
    const result = await chat(999, { messages: [{ role: 'user', content: '你好' }] })
    expect(result.stream).toBe(false)
    expect(result.content).toContain('（测试模式）')
  })

  it('returns buffered chunks when stream=true', async () => {
    stubMockEnv()
    const result = await chat(999, { messages: [{ role: 'user', content: '你好' }], stream: true })
    expect(result.stream).toBe(true)
    expect(Array.isArray(result.chunks)).toBe(true)
    expect(result.chunks!.join('')).toContain('（测试模式）')
  })

  it('still validates messages before the mock short-circuit', async () => {
    stubMockEnv()
    await expect(chat(999, { messages: [] })).rejects.toBeInstanceOf(BadRequestError)
  })

  it('non-mock path unchanged: no settings → BadRequestError (zero-impact proof)', async () => {
    // MOCK_AI deliberately NOT set
    await expect(chat(1, { messages: [{ role: 'user', content: 'hi' }] })).rejects.toBeInstanceOf(BadRequestError)
  })
})

describe('MOCK_AI=1 — chatForAgent deterministic script', () => {
  it('classifier call returns the keyword-mapped intent word', async () => {
    stubMockEnv()
    const result = await chatForAgent(999, {
      messages: [
        { role: 'system', content: '只回复一个英文意图关键词，例如 narrative 或 investigate。不要解释。' },
        { role: 'user', content: '我发动攻击！' },
      ],
    })
    expect(result.content).toBe('combat')
  })

  it('classifier scans only the player message, not the prompt examples (regression)', async () => {
    stubMockEnv()
    // The real classifier prompt embeds intent examples that contain the
    // trigger keywords (战斗/攻击/射击...) — the mock must classify the text
    // after '玩家消息: ' only.
    const prompt =
      '你是一个 COC 7th 跑团意图分类器。根据玩家最新一条消息，从以下意图中选出最匹配的，只回复一个英文关键词。\n\n' +
      '意图类型:\n- combat: 战斗、攻击、格斗、射击、闪避\n- investigate: 搜索、侦查、检查某物\n\n' +
      '玩家消息: 请开始游戏，向调查员做开场白。'
    const opening = await chatForAgent(999, {
      messages: [
        { role: 'system', content: '只回复一个英文意图关键词，例如 narrative 或 investigate。不要解释。' },
        { role: 'user', content: prompt },
      ],
    })
    expect(opening.content).toBe('narrative')

    const attack = await chatForAgent(999, {
      messages: [
        { role: 'system', content: '只回复一个英文意图关键词，例如 narrative 或 investigate。不要解释。' },
        { role: 'user', content: '玩家消息: 我发动攻击！' },
      ],
    })
    expect(attack.content).toBe('combat')
  })

  it('fresh turn with 侦查 returns skill_check tool call', async () => {
    stubMockEnv()
    const result = await chatForAgent(999, {
      messages: [
        { role: 'system', content: '你是守密人' },
        { role: 'user', content: '我仔细侦查房间，搜索书架。' },
      ],
    })
    expect(result.toolCalls).toHaveLength(1)
    expect(result.toolCalls![0].name).toBe('skill_check')
    expect(JSON.parse(result.toolCalls![0].arguments)).toMatchObject({ skillName: '侦查' })
  })

  it('fresh turn with 战斗 returns combat skill_check', async () => {
    stubMockEnv()
    const result = await chatForAgent(999, {
      messages: [
        { role: 'system', content: '你是守密人' },
        { role: 'user', content: '我发起攻击！' },
      ],
    })
    expect(result.toolCalls![0].name).toBe('skill_check')
    expect(JSON.parse(result.toolCalls![0].arguments)).toMatchObject({ skillName: '格斗' })
  })

  it('continuation: combat skill check result → roll_dice', async () => {
    stubMockEnv()
    const result = await chatForAgent(999, {
      messages: [
        { role: 'system', content: 'sys' },
        { role: 'user', content: '我发起攻击！' },
        {
          role: 'tool',
          tool_call_id: 'mock_tc_0',
          content: JSON.stringify({ roll: 34, threshold: 60, skillName: '格斗', skillValue: 60, difficulty: 'regular', result: 'regular_success', success: true }),
        },
      ],
    })
    expect(result.toolCalls).toHaveLength(1)
    expect(result.toolCalls![0].name).toBe('roll_dice')
  })

  it('continuation: failed combat skill check returns narrative without roll_dice or grant_clue', async () => {
    stubMockEnv()
    const result = await chatForAgent(999, {
      messages: [
        { role: 'system', content: 'sys' },
        { role: 'user', content: '我发起攻击！' },
        { role: 'assistant', content: '', tool_calls: [{ id: 'miss', function: { name: 'skill_check', arguments: '{}' } }] },
        {
          role: 'tool',
          tool_call_id: 'miss',
          content: JSON.stringify({ roll: 94, threshold: 60, skillName: '格斗', skillValue: 60, difficulty: 'regular', result: 'failure', success: false }),
        },
      ],
    })
    expect(result.toolCalls ?? []).toEqual([])
    expect(result.content).toBeTruthy()
  })

  it('continuation: combat damage roll → adjust_hp (-2)', async () => {
    stubMockEnv()
    const result = await chatForAgent(999, {
      messages: [
        { role: 'system', content: 'sys' },
        { role: 'user', content: '我发起攻击！' },
        { role: 'assistant', content: '', tool_calls: [{ id: 'hit', function: { name: 'skill_check', arguments: '{}' } }] },
        { role: 'tool', tool_call_id: 'hit', content: JSON.stringify({ skillName: '格斗', success: true }) },
        { role: 'assistant', content: '', tool_calls: [{ id: 'tc1', function: { name: 'roll_dice', arguments: '{}' } }] },
        { role: 'tool', tool_call_id: 'tc1', content: JSON.stringify({ roll: 5, sides: 6 }) },
      ],
    })
    expect(result.toolCalls).toHaveLength(1)
    expect(result.toolCalls![0].name).toBe('adjust_hp')
    expect(JSON.parse(result.toolCalls![0].arguments)).toMatchObject({ delta: -2 })
  })

  it('does not deduct HP for a random event roll', async () => {
    stubMockEnv()
    const result = await chatForAgent(999, {
      messages: [
        { role: 'user', content: '查看随机事件表' },
        { role: 'assistant', content: '', tool_calls: [{ id: 'tc1', function: { name: 'roll_dice', arguments: '{}' } }] },
        { role: 'tool', tool_call_id: 'tc1', content: '{"roll":5,"sides":6}' },
      ],
    })
    expect(result.toolCalls ?? []).toEqual([])
  })

  it('does not deduct HP for a roll after a social opposed_check win', async () => {
    stubMockEnv()
    const result = await chatForAgent(999, {
      messages: [
        { role: 'user', content: '我试图说服他' },
        { role: 'assistant', content: '', tool_calls: [{ id: 'opp', function: { name: 'opposed_check', arguments: '{"sideAName":"说服","sideBName":"NPC"}' } }] },
        { role: 'tool', tool_call_id: 'opp', content: '{"winner":"A","bothFailed":false}' },
        { role: 'assistant', content: '', tool_calls: [{ id: 'tc1', function: { name: 'roll_dice', arguments: '{}' } }] },
        { role: 'tool', tool_call_id: 'tc1', content: '{"roll":4,"sides":6}' },
      ],
    })
    expect(result.toolCalls ?? []).toEqual([])
  })

  it('does not deduct HP for a roll after an already resolved ranged_attack', async () => {
    stubMockEnv()
    const result = await chatForAgent(999, {
      messages: [
        { role: 'user', content: '我开枪攻击' },
        { role: 'assistant', content: '', tool_calls: [{ id: 'atk', function: { name: 'ranged_attack', arguments: '{}' } }] },
        { role: 'tool', tool_call_id: 'atk', content: '{"roll":20,"threshold":60,"hit":true,"damageDealt":4,"targetIsInvestigator":true}' },
        { role: 'assistant', content: '', tool_calls: [{ id: 'tc1', function: { name: 'roll_dice', arguments: '{}' } }] },
        { role: 'tool', tool_call_id: 'tc1', content: '{"roll":5,"sides":6}' },
      ],
    })
    expect(result.toolCalls ?? []).toEqual([])
  })

  it('B-15: force-tools args match COC_KP_TOOLS schemas and drop investigation_progress', async () => {
    stubMockEnv()
    const toolNames = new Set(COC_KP_TOOLS.map((t) => t.function.name))
    const requiredByName = new Map(
      COC_KP_TOOLS.map((t) => {
        const req = t.function.parameters.required
        return [t.function.name, Array.isArray(req) ? req.filter((v): v is string => typeof v === 'string') : []]
      }),
    )
    const namesToCheck = [
      'melee_attack', 'ranged_attack', 'first_aid', 'medicine',
      'apply_major_wound', 'trigger_insanity', 'investigation_progress',
    ]
    const result = await chatForAgent(999, {
      messages: [
        { role: 'user', content: `请立即调用以下工具: ${namesToCheck.join(', ')}。不要输出文字，只调用工具。` },
      ],
    })
    const calls = result.toolCalls ?? []
    expect(calls.some((c) => c.name === 'investigation_progress')).toBe(false)
    for (const c of calls) {
      expect(toolNames.has(c.name)).toBe(true)
      const parsed: unknown = JSON.parse(c.arguments)
      expect(parsed && typeof parsed === 'object' && !Array.isArray(parsed)).toBe(true)
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) continue
      for (const req of requiredByName.get(c.name) ?? []) {
        expect(parsed).toHaveProperty(req)
      }
      if (c.name === 'medicine' || c.name === 'first_aid') {
        expect('success' in parsed && typeof parsed.success === 'boolean').toBe(true)
      }
      if (c.name === 'melee_attack') {
        expect(parsed).toMatchObject({ sideAName: '调查员格斗', sideBName: 'NPC闪避', investigatorSide: 'A' })
      }
    }
    expect(calls.map((c) => c.name)).toEqual([
      'melee_attack', 'ranged_attack', 'first_aid', 'medicine',
      'apply_major_wound', 'trigger_insanity',
    ])
  })

  it('continuation: non-combat skill check result → grant_clue', async () => {
    stubMockEnv()
    const result = await chatForAgent(999, {
      messages: [
        { role: 'system', content: 'sys' },
        { role: 'user', content: '我仔细侦查房间，搜索书架。' },
        {
          role: 'tool',
          tool_call_id: 'mock_tc_0',
          content: JSON.stringify({ roll: 24, threshold: 65, skillName: '侦查', skillValue: 65, difficulty: 'regular', result: 'hard_success', success: true }),
        },
      ],
    })
    expect(result.toolCalls).toHaveLength(1)
    expect(result.toolCalls![0].name).toBe('grant_clue')
    expect(JSON.parse(result.toolCalls![0].arguments)).toMatchObject({ description: expect.stringContaining('铜钥匙') })
  })

  it('continuation: grant_clue result → narrative conclusion', async () => {
    stubMockEnv()
    const result = await chatForAgent(999, {
      messages: [
        { role: 'system', content: 'sys' },
        { role: 'user', content: '我仔细侦查房间，搜索书架。' },
        { role: 'tool', tool_call_id: 'tc1', content: JSON.stringify({ success: true, description: '书架后的暗格里藏着一把铜钥匙' }) },
      ],
    })
    expect(result.toolCalls).toBeUndefined()
    expect(result.content).toContain('获得了线索')
  })

  it('continuation: HP-adjusted result → narrative conclusion', async () => {
    stubMockEnv()
    const result = await chatForAgent(999, {
      messages: [
        { role: 'system', content: 'sys' },
        { role: 'user', content: '我发起攻击！' },
        { role: 'tool', tool_call_id: 'tc2', content: 'HP adjusted by -2' },
      ],
    })
    expect(result.toolCalls).toBeUndefined()
    expect(result.content).toContain('（测试模式）')
  })

  it('streaming emits chunks through onChunk', async () => {
    stubMockEnv()
    const chunks: string[] = []
    const result = await chatForAgent(999, {
      messages: [
        { role: 'system', content: '你是守密人' },
        { role: 'user', content: '今天天气不错' },
      ],
      stream: true,
      onChunk: (c) => chunks.push(c),
    })
    expect(result.content).toContain('（测试模式）')
    expect(chunks.length).toBeGreaterThanOrEqual(2)
    expect(chunks.join('')).toBe(result.content)
  })
})

describe('MOCK_AI=1 — chatForRag / listModels', () => {
  it('chatForRag returns fixed parseable content', async () => {
    stubMockEnv()
    const result = await chatForRag(999, { messages: [{ role: 'user', content: 'extract' }] })
    expect(result.content).toBe('（测试模式）')
  })

  it('listModels returns the fixed mock option', async () => {
    stubMockEnv()
    const result = await listModels(999)
    expect(result).toEqual([{ value: 'mock-model', label: 'mock-model (E2E 测试)' }])
  })
})

describe('MOCK_AI=1 — real kpGraph driven by the mock LLM (kpAgentService)', () => {
  it('REST invoke runs the real state machine and returns toolCalls', async () => {
    stubMockEnv()
    const result = await invokeKp(999, {
      messages: [
        { role: 'system', content: 'sys' },
        { role: 'user', content: '我发动攻击！' },
      ],
    })
    expect(result.toolCalls).toBeDefined()
    expect(result.toolCalls![0].name).toBe('skill_check')
    const args = JSON.parse(result.toolCalls![0].arguments) as { skillName: string }
    expect(args.skillName).toBe('格斗')
  }, REAL_GRAPH_TIMEOUT_MS)

  it('WS stream path emits chunk → trace → end with mock toolCalls', async () => {
    stubMockEnv()
    const events: { kind: string; payload: unknown }[] = []
    await invokeKpStream(
      999,
      {
        messages: [
          { role: 'system', content: 'sys' },
          { role: 'user', content: '我仔细侦查房间，搜索书架。' },
        ],
      },
      {
        onChunk: (chunk) => events.push({ kind: 'chunk', payload: chunk }),
        onTrace: (traceEvents) => events.push({ kind: 'trace', payload: traceEvents }),
        onEnd: (result) => events.push({ kind: 'end', payload: result }),
        onError: (error) => events.push({ kind: 'error', payload: error }),
      },
    )
    expect(events.map((e) => e.kind)).toContain('end')
    expect(events.some((e) => e.kind === 'error')).toBe(false)
    const end = events.find((e) => e.kind === 'end')!.payload as { content: string; toolCalls?: { name: string }[] }
    expect(end.toolCalls?.[0].name).toBe('skill_check')
  })

  it('preserves MOCK_AI E2E markers on separated tool-free narrative prompts', async () => {
    const { mockChatForAgent } = await import('../mockAi.js')
    const header = '### 已结算规则结果（唯一事实依据）\n'
    const opening = mockChatForAgent([{ role: 'system', content: `${header}本轮未执行任何规则工具。\n### 可披露的结构化事实来源\n无` }], false)
    expect(opening.content).toBe('（测试模式）守秘人回应：你听到了远处的脚步声。')
    const clue = mockChatForAgent([{ role: 'system', content: `${header}- 已授予线索：书架后的暗格里藏着一把铜钥匙\n### 可披露的结构化事实来源\n- x` }], false)
    expect(clue.content).toBe('（测试模式）线索已记录。')
    const combat = mockChatForAgent([{ role: 'system', content: `${header}- 投掷结果：4。\n- 调查员 完成了一项规则结算，状态已更新。\n### 可披露的结构化事实来源\n无` }], false)
    expect(combat.content).toBe('（测试模式）你受到了伤害，HP 下降。')
    const other = mockChatForAgent([{ role: 'system', content: `${header}- 调查员 进行理智检定：通过，理智损失 0。\n### 可披露的结构化事实来源\n无` }], false)
    expect(other.content).toContain('（测试模式）')
    expect(other.content).toContain('理智检定')
  })

  it('non-mock path unchanged: invokeKp without settings fails (zero-impact proof)', async () => {
    // MOCK_AI deliberately NOT set; a bare user with no AI settings fails at
    // resolveAiConfig inside the graph, surfaced as UpstreamError (same path
    // as any other graph LLM failure — baseline behavior).
    await expect(
      invokeKp(1, {
        messages: [
          { role: 'system', content: 'sys' },
          { role: 'user', content: '你好' },
        ],
      }),
    ).rejects.toBeInstanceOf(UpstreamError)
  })
})
