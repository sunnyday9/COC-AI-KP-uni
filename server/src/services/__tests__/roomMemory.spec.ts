import { describe, expect, it, vi } from 'vitest'

const chatMock = vi.hoisted(() => vi.fn())
vi.mock('../aiService.js', () => ({ chat: chatMock }))

import { chat } from '../aiService.js'
import { summarizeLongTerm } from '../roomMemory.js'
import { buildSummaryChunks } from '../roomTranscript.js'

describe('roomMemory long-term summary', () => {
  it('gives important tool outcomes a distinct, authoritative place in the summary input', async () => {
    vi.mocked(chat).mockResolvedValue({ content: '保留检定结果的摘要' } as never)

    const summary = await summarizeLongTerm(1, {
      recentMessagesText: '调查员检查了门锁。',
      recentToolResultsText: '侦查检定 d100: 17 / 目标≤65 → 困难成功',
      currentSummary: '调查员进入旧图书馆。',
    })

    expect(summary).toBe('保留检定结果的摘要')
    const request = vi.mocked(chat).mock.calls.at(-1)?.[1]
    expect(request?.messages[1]?.content).toContain('重要工具结果')
    expect(request?.messages[1]?.content).toContain('困难成功')
  })
})

describe('roomTranscript summary chunks', () => {
  it('keeps dialogue and tool facts in order under independent budgets', () => {
    const chunks = [...buildSummaryChunks([
      { id: 'player', timestamp: 1, role: 'player', playerName: 'Alice', content: '查看门锁' },
      { id: 'dice', timestamp: 2, role: 'system', type: 'dice', content: '门锁检定', result: {
        skill: '锁匠', roll: 0, target: 25, outcome: '成功',
      } },
      { id: 'kp', timestamp: 3, role: 'kp', content: '门开了' },
      { id: 'system', timestamp: 4, role: 'system', content: '获得一把钥匙' },
      { id: 'blank', timestamp: 5, role: 'system', content: '' },
    ], 32)]

    expect(chunks).toEqual([
      {
        recentMessagesText: '调查员 [Alice]: 查看门锁\n守密人: 门开了',
        recentToolResultsText: '门锁检定；锁匠 / 骰值=0 / 目标=25 / 成功',
        throughMessageId: 'kp',
      },
      {
        recentMessagesText: '',
        recentToolResultsText: '获得一把钥匙',
        throughMessageId: 'blank',
      },
    ])
  })

  it('truncates an oversized line and still emits its neighboring messages', () => {
    const chunks = [...buildSummaryChunks([
      { id: 'first', timestamp: 1, role: 'kp', content: '开始' },
      { id: 'large', timestamp: 2, role: 'player', playerName: 'Bob', content: '查'.repeat(100) },
      { id: 'last', timestamp: 3, role: 'kp', content: '结束' },
    ], 20)]

    expect(chunks.map(chunk => chunk.throughMessageId)).toEqual(['first', 'large', 'last'])
    expect(chunks.map(chunk => chunk.recentMessagesText)).toEqual([
      '守密人: 开始', '调查员 [Bob]: ' + '查'.repeat(9), '守密人: 结束',
    ])
  })

  it('emits the checkpoint for an invisible batch and skips an empty batch', () => {
    expect([...buildSummaryChunks([
      { id: 'blank', timestamp: 1, role: 'system', content: '' },
    ], 20)]).toEqual([{ recentMessagesText: '', recentToolResultsText: '', throughMessageId: 'blank' }])
    expect([...buildSummaryChunks([], 20)]).toEqual([])
  })
})

describe('roomMemory summary outcome', () => {
  const payload = { currentSummary: '原摘要', recentMessagesText: '守密人: 门开了' }

  it('returns a successful response even when it matches the current summary', async () => {
    chatMock.mockResolvedValueOnce({ content: ' 原摘要 ' })
    await expect(summarizeLongTerm(1, payload)).resolves.toBe(payload.currentSummary)
  })

  it('returns null for an empty response or a provider failure', async () => {
    chatMock.mockResolvedValueOnce({ content: ' \n ' }).mockRejectedValueOnce(new Error('unavailable'))
    await expect(summarizeLongTerm(1, payload)).resolves.toBeNull()
    await expect(summarizeLongTerm(1, payload)).resolves.toBeNull()
  })
})
