import { describe, expect, it, vi } from 'vitest'
import {
  buildInvestigationReportData,
  buildReportFilename,
  fetchFullRoomTranscript,
  formatInvestigationReportJson,
  formatInvestigationReportMarkdown,
  formatOutcomeLabel,
  formatTimestamp,
} from '../investigationReport'
import type { Message } from '../../../../shared/types/game'

describe('investigationReport', () => {
  it('formats outcomes and timestamps safely', () => {
    expect(formatOutcomeLabel('victory')).toBe('胜利')
    expect(formatOutcomeLabel('defeat')).toBe('失败')
    expect(formatOutcomeLabel('partial')).toBe('部分成功')
    expect(formatOutcomeLabel('survival')).toBe('幸存')
    expect(formatOutcomeLabel('closed')).toBe('房主结束')
    expect(formatOutcomeLabel('other', '已完结')).toBe('已完结')
    expect(formatOutcomeLabel('toString', '已完结')).toBe('已完结')
    expect(formatOutcomeLabel('constructor', '已完结')).toBe('已完结')
    expect(formatOutcomeLabel(undefined)).toBe('未知')

    expect(formatTimestamp(undefined)).toBe('未知')
    expect(formatTimestamp(Number.NaN)).toBe('未知')
    expect(formatTimestamp(0)).toBe('未知')
    expect(formatTimestamp(-10)).toBe('未知')
    const ts = Date.UTC(2026, 0, 2, 3, 4, 5)
    expect(formatTimestamp(ts)).toBe(new Date(ts).toLocaleString('zh-CN'))
  })

  it('paginates backwards into chronological order and deduplicates with fallback messages', async () => {
    const pages: Record<string, { messages: Message[]; nextBefore: string | null }> = {
      start: {
        messages: [
          { id: 'm3', role: 'system', type: 'dice', content: '侦查检定 24/60', result: { skill: '侦查', roll: 24, target: 60, outcome: 'hard' }, timestamp: 30 },
          { id: 'm4', role: 'kp', content: '你发现了密道。', timestamp: 40 },
        ],
        nextBefore: 'm3',
      },
      m3: {
        messages: [
          { id: 'm1', role: 'player', playerName: 'Alice', content: '我检查书架。', timestamp: 10 },
          { id: 'm2', role: 'kp', content: '书架后面有刮痕。', timestamp: 20 },
        ],
        nextBefore: null,
      },
    }
    const fetchPage = vi.fn(async (before: string | null, limit: number) => {
      expect(limit).toBe(100)
      return pages[before ?? 'start']!
    })
    const fallback: Message[] = [
      { id: 'm4', role: 'kp', content: '重复副本应被忽略', timestamp: 40 },
      { id: 'm5', role: 'system', content: '房主结束了调查', timestamp: 50 },
    ]

    const transcript = await fetchFullRoomTranscript(fetchPage, fallback)
    expect(fetchPage).toHaveBeenCalledTimes(2)
    expect(transcript.map((m) => m.id)).toEqual(['m1', 'm2', 'm3', 'm4', 'm5'])
    expect(transcript[3].content).toBe('你发现了密道。')
  })

  it('stops on cyclic cursor and propagates pagination errors', async () => {
    const cyclicFetch = vi.fn(async () => ({
      messages: [{ id: 'm1', role: 'kp' as const, content: 'loop', timestamp: 1 }],
      nextBefore: 'cursor-a',
    }))
    const result = await fetchFullRoomTranscript(cyclicFetch, [], { maxPages: 10 })
    expect(cyclicFetch).toHaveBeenCalledTimes(2)
    expect(result.map((m) => m.id)).toEqual(['m1'])

    const failingFetch = vi.fn()
      .mockResolvedValueOnce({ messages: [{ id: 'm2', role: 'kp', content: 'ok', timestamp: 2 }], nextBefore: 'm2' })
      .mockRejectedValueOnce(new Error('network boom'))
    await expect(fetchFullRoomTranscript(failingFetch, [])).rejects.toThrow('network boom')

    let seq = 0
    const overflowingFetch = vi.fn(async () => ({
      messages: [{ id: `m${++seq}`, role: 'kp' as const, content: 'msg', timestamp: seq }],
      nextBefore: `cursor-${seq}`,
    }))
    await expect(fetchFullRoomTranscript(overflowingFetch, [], { pageSize: 1, maxPages: 2 }))
      .rejects.toThrow('超过单次导出上限')
  })

  it('merges scenes, clues, investigators (plus remaining sheets) and formats MD & JSON', () => {
    const report = buildInvestigationReportData({
      roomId: 'room_42',
      storyId: 'fog-archive',
      storyName: '雾中档案',
      ending: {
        title: '真相大白',
        outcome: 'victory',
        summary: '揭开了档案室秘密。',
        endedAt: Date.UTC(2026, 0, 2, 3, 4, 5),
        keyFacts: ['真凶是馆长'],
        epilogueOptions: ['焚毁手稿'],
        scenesVisited: ['前厅', '档案馆'],
        cluesObtained: ['沾血钥匙'],
      },
      scene: '档案馆',
      clues: [
        { id: 'c1', description: '沾血钥匙' },
        { id: 'c2', description: '残缺日记' },
      ],
      members: [
        { userId: 1, username: 'alice', role: 'owner', characterId: 'char-a', ready: false },
        { userId: 2, username: 'watcher', role: 'observer', characterId: null, ready: false },
      ],
      characters: {
        'char-a': {
          playerName: '阿瑟',
          occupationName: '侦探',
          derived: { hp: 8, hpMax: 12, san: 45, sanMax: 60, mp: 10, mpMax: 10 },
          attributes: { luck: 55 },
          insanityState: 'temporary',
          dailySanLoss: 5,
          hasMajorWound: true,
          isDying: false,
          cthulhuMythos: 4,
          phobias: ['幽闭恐惧'],
          manias: ['收集狂'],
          skills: { 侦查: 70, 图书馆使用: 60 },
        },
        'char-b': {
          playerName: '贝拉',
          occupationName: '医生',
          derived: { hp: 10, hpMax: 10, san: 50, sanMax: 50, mp: 12, mpMax: 12 },
        },
      },
      transcript: [
        { id: 't1', role: 'player', playerName: '阿瑟', content: '我查看卷宗。', timestamp: 1000 },
        { id: 't2', role: 'system', type: 'dice', content: '侦查检定：24/70', result: { skill: '侦查', roll: 24, target: 70, outcome: 'hard' }, timestamp: 2000 },
        { id: 't3', role: 'kp', content: '卷宗里夹着一页密码表。', timestamp: 3000 },
        { id: 't4', role: 'system', content: '场景已切换', timestamp: 4000 },
      ],
      exportedAt: 1_700_000_000_000,
    })

    expect(report.schemaVersion).toBe(1)
    expect(report.scenesVisited).toEqual(['前厅', '档案馆'])
    expect(report.cluesObtained).toEqual(['沾血钥匙', '残缺日记'])
    expect(report.investigators).toHaveLength(2)
    expect(report.investigators[0]).toMatchObject({
      userId: 1,
      playerName: '阿瑟',
      luck: 55,
      insanityState: 'temporary',
      dailySanLoss: 5,
      hasMajorWound: true,
      cthulhuMythos: 4,
      phobias: ['幽闭恐惧'],
      manias: ['收集狂'],
    })

    const md = formatInvestigationReportMarkdown(report)
    expect(md).toContain('# 结局报告：真相大白')
    expect(md).toContain('- **房间**: room_42')
    expect(md).toContain('### 阿瑟（侦探）')
    expect(md).toContain('- 恐惧症: 幽闭恐惧')
    expect(md).toContain('- 躁狂症: 收集狂')
    expect(md).toContain('### 贝拉（医生）')
    expect(md).toContain('### 骰子检定')
    expect(md).toContain('技能: 侦查 · 掷骰: 24 / 70 · 结果: hard')
    expect(md).toContain('### KP')
    expect(md).toContain('卷宗里夹着一页密码表。')
    expect(md).toContain('### 阿瑟')
    expect(md).toContain('### 系统提示')

    const parsed = JSON.parse(formatInvestigationReportJson(report)) as typeof report
    expect(parsed.transcript).toHaveLength(4)
    expect(parsed.cluesObtained).toEqual(['沾血钥匙', '残缺日记'])
  })

  it('falls back to ending.finalSnapshot when no character sheets exist and sanitizes filenames', () => {
    const report = buildInvestigationReportData({
      roomId: 'room/weird:id',
      storyId: null,
      storyName: '',
      ending: {
        title: '撤离',
        outcome: 'survival',
        summary: '侥幸生还。',
        finalSnapshot: { hp: 3, hpMax: 10, san: 20, sanMax: 50, mp: 4, mpMax: 8, luck: 40, insanityState: 'normal', dailySanLoss: 2 },
      },
      scene: null,
      clues: [],
      members: [],
      characters: {},
      transcript: [],
    })
    const md = formatInvestigationReportMarkdown(report)
    expect(md).toContain('- HP: 3 / 10')
    expect(md).toContain('- Luck: 40')
    expect(md).toContain('- Insanity: normal')
    expect(md).toContain('- Daily SAN Loss: 2')
    expect(buildReportFilename('ending-report', 'room/weird:id', 'md')).toBe('ending-report-room-weird-id.md')
  })
})
