import { describe, expect, it, vi } from 'vitest'
import { resolveSkillCheck } from '../../../../shared/coc/coc7Rules.js'
import { checkHandler } from '../handlers/checkHandler.js'
import { combatHandler } from '../handlers/combatHandler.js'
import { sanityHandler } from '../handlers/sanityHandler.js'
import { rulesHandler } from '../handlers/rulesHandler.js'
import type { DiceMessage } from '../../../../shared/types/game.js'
import type { ToolHandlerContext } from '../types.js'

const RESULT_TEXT: Record<string, string> = {
  critical_success: '大成功',
  extreme_success: '极难成功',
  hard_success: '困难成功',
  regular_success: '成功',
  failure: '失败',
  fumble: '大失败',
}

const RANK: Record<string, number> = {
  fumble: 1,
  failure: 2,
  regular_success: 3,
  hard_success: 4,
  extreme_success: 5,
  critical_success: 6,
}

function makeCtx(rolls: number[]): ToolHandlerContext {
  let idx = 0
  let seq = 0
  const nextRoll = () => rolls[Math.min(idx++, rolls.length - 1)] ?? 50
  return {
    characterSheet: {
      derived: { hp: 10, hpMax: 12, mp: 6, mpMax: 6, san: 60, sanMax: 99 },
      attributes: { con: 50, luck: 50, pow: 50, int: 50 },
      skills: {},
      insanityState: 'normal',
    } as never,
    getSkillName: (id) => id,
    rollD: () => nextRoll(),
    parseDiceExpr: () => 2,
    rollD100WithModifiers: () => nextRoll(),
    rollDamageBonus: () => 0,
    resolveSkillCheck,
    SUCCESS_LEVEL_RANK: RANK,
    SKILL_CHECK_RESULT_TEXT: RESULT_TEXT,
    updateCharacterHP: vi.fn(),
    updateCharacterMP: vi.fn(),
    updateCharacterSAN: vi.fn(),
    updateCharacterLuck: vi.fn(),
    updateCharacterPOW: vi.fn(),
    addCharacterDailySanLoss: vi.fn(),
    resetCharacterDailySanLoss: vi.fn(),
    updateCharacterInsanityState: vi.fn(),
    setCharacterMajorWound: vi.fn(),
    setCharacterDying: vi.fn(),
    growCharacterSkill: vi.fn(),
    increaseCthulhuMythos: vi.fn(),
    transitionToScene: vi.fn(),
    addClue: vi.fn(),
    endGame: vi.fn(),
    generateId: () => `msg_${++seq}`,
  }
}

describe('structured dice result.outcome and tie wording (C-15)', () => {
  it('skill_check populates result.outcome', () => {
    const res = checkHandler.handle('skill_check', { skillName: '侦查', skillValue: 60 }, makeCtx([25]))
    const msg = res.displayMessages[0] as DiceMessage
    expect(msg.result).toEqual({ roll: 25, target: 30, outcome: '困难成功' })
  })

  it('opposed_check formats ties as → 平局 and populates result.outcome', () => {
    const tieRes = checkHandler.handle(
      'opposed_check',
      { sideAName: '甲', sideAValue: 50, sideBName: '乙', sideBValue: 50 },
      makeCtx([80, 90]),
    )
    const tieMsg = tieRes.displayMessages[0] as DiceMessage
    expect(tieMsg.content).toMatch(/→ 平局$/)
    expect(tieMsg.content).not.toContain('平局胜')
    expect(tieMsg.result).toEqual({ roll: 80, target: 50, outcome: '平局' })

    const winRes = checkHandler.handle(
      'opposed_check',
      { sideAName: '甲', sideAValue: 60, sideBName: '乙', sideBValue: 50 },
      makeCtx([30, 80]),
    )
    const winMsg = winRes.displayMessages[0] as DiceMessage
    expect(winMsg.content).toMatch(/→ 甲胜$/)
    expect(winMsg.result).toEqual({ roll: 30, target: 60, outcome: '甲胜' })
  })

  it('melee_attack formats ties as → 平局 and populates result.outcome', () => {
    const tieRes = combatHandler.handle(
      'melee_attack',
      { sideAName: '甲', sideAValue: 50, sideBName: '乙', sideBValue: 50 },
      makeCtx([80, 90]),
    )
    const tieMsg = tieRes.displayMessages[0] as DiceMessage
    expect(tieMsg.content).toMatch(/→ 平局$/)
    expect(tieMsg.content).not.toContain('平局胜')
    expect(tieMsg.result).toEqual({ roll: 80, target: 50, outcome: '平局' })

    const winRes = combatHandler.handle(
      'melee_attack',
      { sideAName: '甲', sideAValue: 60, sideBName: '乙', sideBValue: 50 },
      makeCtx([25, 80]),
    )
    const winMsg = winRes.displayMessages[0] as DiceMessage
    expect(winMsg.result).toEqual({ roll: 25, target: 60, outcome: '甲胜' })
  })

  it('ranged_attack populates result.outcome', () => {
    const hitRes = combatHandler.handle('ranged_attack', { skillName: '射击', skillValue: 60 }, makeCtx([20]))
    expect((hitRes.displayMessages[0] as DiceMessage).result).toEqual({ roll: 20, target: 60, outcome: '命中' })

    const missRes = combatHandler.handle('ranged_attack', { skillName: '射击', skillValue: 60 }, makeCtx([85]))
    expect((missRes.displayMessages[0] as DiceMessage).result).toEqual({ roll: 85, target: 60, outcome: '未中' })
  })

  it('san_check populates result.outcome', () => {
    const okRes = sanityHandler.handle('san_check', { currentSan: 60, successLoss: '0', failureLoss: '1d6' }, makeCtx([30]))
    expect((okRes.displayMessages[0] as DiceMessage).result).toEqual({ roll: 30, target: 60, outcome: '成功' })

    const fumbleRes = sanityHandler.handle('san_check', { currentSan: 40, successLoss: '0', failureLoss: '1d6' }, makeCtx([98]))
    expect((fumbleRes.displayMessages[0] as DiceMessage).result).toEqual({ roll: 98, target: 40, outcome: '大失败' })
  })

  it('inspiration_check populates result.outcome', () => {
    const res = rulesHandler.handle('inspiration_check', { skillValue: 50, clueDescription: '线索' }, makeCtx([40]))
    expect((res.displayMessages[0] as DiceMessage).result).toEqual({ roll: 40, target: 50, outcome: '成功' })
  })
})
