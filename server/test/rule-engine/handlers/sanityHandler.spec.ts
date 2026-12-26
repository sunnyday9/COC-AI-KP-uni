/**
 * 第八章 理智 — SAN 检定、疯狂判定、新日重置
 * 迁自 client/src/toolCalling/handlers/__tests__/sanityHandler.spec.ts（Phase A1 规则引擎下沉）
 */
import { describe, it, expect } from 'vitest'
import { PHOBIA_TABLE } from '../../../../shared/coc/insanityTables.js'
import { COC_KP_TOOLS } from '../../../../shared/tools/cocTools.js'
import { sanityHandler } from '../../../src/rule-engine/handlers/sanityHandler.js'
import { createMockContext } from '../mockContext.js'

describe('sanityHandler san_check', () => {
  it('失败时扣 failureLoss 并累加当日 SAN', () => {
    let sanDelta = 0
    let dailyAdded = 0
    const ctx = createMockContext({
      rollSequence: [80],
      onUpdateSAN: (d) => { sanDelta = d },
      onAddDailySanLoss: (a) => { dailyAdded = a },
    })
    const r = sanityHandler.handle('san_check', {
      currentSan: 50,
      successLoss: '0',
      failureLoss: '1d6',
    }, ctx)
    const parsed = JSON.parse(r.content)
    expect(parsed.passed).toBe(false)
    expect(parsed.sanLost).toBeGreaterThanOrEqual(1)
    expect(sanDelta).toBe(-parsed.sanLost)
    expect(dailyAdded).toBe(parsed.sanLost)
  })

  it('大失败(roll=100)时按 failureLoss 表达式解析损失', () => {
    let sanDelta = 0
    const ctx = createMockContext({
      rollSequence: [100],
      onUpdateSAN: (d) => { sanDelta = d },
    })
    const r = sanityHandler.handle('san_check', {
      currentSan: 50,
      successLoss: '0',
      failureLoss: '2d10',
    }, ctx)
    const parsed = JSON.parse(r.content)
    expect(parsed.isFumble).toBe(true)
    expect(parsed.sanLost).toBeGreaterThanOrEqual(1)
    expect(sanDelta).toBe(-parsed.sanLost)
  })

  it('大失败遇到大写或带常数修正的 failureLoss（1D6 / 1d4+1）时取最大值', () => {
    const upper = sanityHandler.handle('san_check', {
      currentSan: 50,
      successLoss: '0',
      failureLoss: '1D6',
    }, createMockContext({ rollSequence: [100] }))
    expect(JSON.parse(upper.content).sanLost).toBe(6)

    const modded = sanityHandler.handle('san_check', {
      currentSan: 50,
      successLoss: '0',
      failureLoss: ' 1d4+1 ',
    }, createMockContext({ rollSequence: [100] }))
    expect(JSON.parse(modded.content).sanLost).toBe(5)
  })

  it('PHOBIA_TABLE 不包含重复条目', () => {
    expect(new Set(PHOBIA_TABLE).size).toBe(PHOBIA_TABLE.length)
  })
})

describe('sanityHandler trigger_insanity', () => {
  it('SAN 归零时为永久疯狂', () => {
    let state = ''
    const sheet = {
      derived: { san: 0 },
      dailySanLoss: 0,
      attributes: {},
      skills: {},
      occupationSkillKeys: [],
      personalInterestKeys: [],
      playerName: '',
      occupationId: '',
      occupationName: '',
    }
    const ctx = createMockContext({
      characterSheet: sheet as any,
      onInsanityState: (s) => { state = s },
    })
    const r = sanityHandler.handle('trigger_insanity', { sanLost: 5, intValue: 50 }, ctx)
    const parsed = JSON.parse(r.content)
    expect(parsed.insanityState).toBe('permanent')
    expect(state).toBe('permanent')
  })

  it('当日 SAN 损失达 1/5 时为不定性疯狂', () => {
    let state = ''
    const sheet = {
      derived: { san: 10 },
      dailySanLoss: 2,
      phobias: [],
      manias: [],
      attributes: {},
      skills: {},
      occupationSkillKeys: [],
      personalInterestKeys: [],
      playerName: '',
      occupationId: '',
      occupationName: '',
    }
    const ctx = createMockContext({
      characterSheet: sheet as any,
      rollSequence: [5],
      onInsanityState: (s) => { state = s },
    })
    const r = sanityHandler.handle('trigger_insanity', { sanLost: 0, intValue: 50 }, ctx)
    const parsed = JSON.parse(r.content)
    expect(parsed.insanityState).toBe('indefinite')
    expect(state).toBe('indefinite')
  })

  it('sanLost>=5 且 INT 检定成功为临时疯狂', () => {
    let state = ''
    const sheet = {
      derived: { san: 30 },
      dailySanLoss: 0,
      phobias: [],
      manias: [],
      attributes: {},
      skills: {},
      occupationSkillKeys: [],
      personalInterestKeys: [],
      playerName: '',
      occupationId: '',
      occupationName: '',
    }
    const ctx = createMockContext({
      characterSheet: sheet as any,
      rollSequence: [25, 3],
      onInsanityState: (s) => { state = s },
    })
    const r = sanityHandler.handle('trigger_insanity', { sanLost: 6, intValue: 50 }, ctx)
    const parsed = JSON.parse(r.content)
    expect(parsed.insanityState).toBe('temporary')
    expect(state).toBe('temporary')
  })

  it('不定性疯狂 1D10=9 时添加恐惧症', () => {
    const sheet = {
      derived: { san: 10 },
      dailySanLoss: 2,
      phobias: [] as string[],
      manias: [] as string[],
      attributes: {},
      skills: {},
      occupationSkillKeys: [],
      personalInterestKeys: [],
      playerName: '',
      occupationId: '',
      occupationName: '',
    }
    const ctx = createMockContext({
      characterSheet: sheet as any,
      rollSequence: [9],
      onInsanityState: (_s, phobias) => { if (phobias?.length) sheet.phobias = phobias },
    })
    const r = sanityHandler.handle('trigger_insanity', { sanLost: 0, intValue: 50 }, ctx)
    const parsed = JSON.parse(r.content)
    expect(parsed.insanityState).toBe('indefinite')
    expect(parsed.phobiaAdded).toBeTruthy()
    expect(parsed.phobiaAdded).not.toBe('随机恐惧症')
  })

  it('不定性疯狂 1D10=10 时添加躁狂症', () => {
    const sheet = {
      derived: { san: 10 },
      dailySanLoss: 2,
      phobias: [] as string[],
      manias: [] as string[],
      attributes: {},
      skills: {},
      occupationSkillKeys: [],
      personalInterestKeys: [],
      playerName: '',
      occupationId: '',
      occupationName: '',
    }
    const ctx = createMockContext({
      characterSheet: sheet as any,
      rollSequence: [10],
      onInsanityState: (_s, _p, manias) => { if (manias?.length) sheet.manias = manias },
    })
    const r = sanityHandler.handle('trigger_insanity', { sanLost: 0, intValue: 50 }, ctx)
    const parsed = JSON.parse(r.content)
    expect(parsed.insanityState).toBe('indefinite')
    expect(parsed.maniaAdded).toBeTruthy()
    expect(parsed.maniaAdded).not.toBe('随机躁狂症')
  })

  it('临时疯狂 1D10=9 时添加恐惧症', () => {
    let state = ''
    const ctx = createMockContext({
      characterSheet: {
        derived: { san: 30 },
        dailySanLoss: 0,
        phobias: [],
        manias: [],
        attributes: {},
        skills: {},
        occupationSkillKeys: [],
        personalInterestKeys: [],
        playerName: '',
        occupationId: '',
        occupationName: '',
      } as any,
      rollSequence: [20, 9],
      onInsanityState: (s) => { state = s },
    })
    const r = sanityHandler.handle('trigger_insanity', { sanLost: 6, intValue: 50 }, ctx)
    const parsed = JSON.parse(r.content)
    expect(parsed.insanityState).toBe('temporary')
    expect(parsed.phobiaAdded).toBeTruthy()
    expect(parsed.phobiaAdded).not.toBe('随机恐惧症')
    expect(state).toBe('temporary')
  })

  it('临时疯狂 1D10=10 时添加躁狂症', () => {
    const ctx = createMockContext({
      characterSheet: {
        derived: { san: 30 },
        dailySanLoss: 0,
        phobias: [],
        manias: [],
        attributes: {},
        skills: {},
        occupationSkillKeys: [],
        personalInterestKeys: [],
        playerName: '',
        occupationId: '',
        occupationName: '',
      } as any,
      rollSequence: [20, 10],
    })
    const r = sanityHandler.handle('trigger_insanity', { sanLost: 6, intValue: 50 }, ctx)
    const parsed = JSON.parse(r.content)
    expect(parsed.insanityState).toBe('temporary')
    expect(parsed.maniaAdded).toBeTruthy()
    expect(parsed.maniaAdded).not.toBe('随机躁狂症')
  })

  it('sanLost>=5 且 INT 检定失败为压抑', () => {
    const sheet = {
      derived: { san: 30 },
      dailySanLoss: 0,
      phobias: [],
      manias: [],
      attributes: {},
      skills: {},
      occupationSkillKeys: [],
      personalInterestKeys: [],
      playerName: '',
      occupationId: '',
      occupationName: '',
    }
    const ctx = createMockContext({
      characterSheet: sheet as any,
      rollSequence: [60],
    })
    const r = sanityHandler.handle('trigger_insanity', { sanLost: 6, intValue: 50 }, ctx)
    const parsed = JSON.parse(r.content)
    expect(parsed.insanityState).toBe('normal')
    expect(parsed.boutText).toContain('压抑')
  })

  it('既有疯狂状态（indefinite / temporary / permanent）不会被后续低损或压抑降级', () => {
    let persisted = ''
    const indefiniteSheet: any = {
      derived: { san: 45 },
      dailySanLoss: 1,
      insanityState: 'indefinite',
      phobias: [],
      manias: [],
    }
    const r1 = sanityHandler.handle('trigger_insanity', { sanLost: 1, intValue: 50 }, createMockContext({
      characterSheet: indefiniteSheet,
      onInsanityState: (s) => { persisted = s },
    }))
    expect(JSON.parse(r1.content).insanityState).toBe('indefinite')
    expect(persisted).toBe('indefinite')

    const tempSheet: any = {
      derived: { san: 40 },
      dailySanLoss: 5,
      insanityState: 'temporary',
      phobias: [],
      manias: [],
    }
    const r2 = sanityHandler.handle('trigger_insanity', { sanLost: 5, intValue: 50 }, createMockContext({
      characterSheet: tempSheet,
      rollSequence: [90],
      onInsanityState: (s) => { persisted = s },
    }))
    expect(JSON.parse(r2.content).insanityState).toBe('temporary')
    expect(persisted).toBe('temporary')

    const permSheet: any = {
      derived: { san: 0 },
      dailySanLoss: 0,
      insanityState: 'permanent',
      phobias: [],
      manias: [],
    }
    const r3 = sanityHandler.handle('trigger_insanity', { sanLost: 0, intValue: 50 }, createMockContext({
      characterSheet: permSheet,
      onInsanityState: (s) => { persisted = s },
    }))
    expect(JSON.parse(r3.content).insanityState).toBe('permanent')
    expect(persisted).toBe('permanent')
  })

  it('不定性疯狂 1/5 阈值按当日初始 SAN（sanAfter + dailySanLoss）计算', () => {
    // 当日初始 SAN=50（1/5 线为 10）：先后失 4、4、1（累计 9，剩余 41）不应触发不定性疯狂
    const sheet9: any = {
      derived: { san: 41 },
      dailySanLoss: 9,
      insanityState: 'normal',
      phobias: [],
      manias: [],
    }
    const r9 = sanityHandler.handle('trigger_insanity', { sanLost: 1, intValue: 50 }, createMockContext({
      characterSheet: sheet9,
      rollSequence: [5],
    }))
    expect(JSON.parse(r9.content).insanityState).toBe('normal')

    // 再失 1 点（累计 10，剩余 40）达到 10/50 时触发不定性疯狂
    const sheet10: any = {
      derived: { san: 40 },
      dailySanLoss: 10,
      insanityState: 'normal',
      phobias: [],
      manias: [],
    }
    const r10 = sanityHandler.handle('trigger_insanity', { sanLost: 1, intValue: 50 }, createMockContext({
      characterSheet: sheet10,
      rollSequence: [5],
    }))
    expect(JSON.parse(r10.content).insanityState).toBe('indefinite')
  })

  it('trigger_insanity 工具 schema 暴露 boutStyle 参数（immediate / summary）', () => {
    const tool = COC_KP_TOOLS.find((t) => t.function.name === 'trigger_insanity')
    const props = tool?.function.parameters.properties as Record<string, { enum?: string[] }> | undefined
    expect(props?.boutStyle?.enum).toEqual(['immediate', 'summary'])
  })
})

describe('sanityHandler adjust_san', () => {
  it('调用 updateCharacterSAN 与 addCharacterDailySanLoss(delta<0)', () => {
    let sanDelta = 0
    let dailyAdded = 0
    const ctx = createMockContext({
      onUpdateSAN: (d) => { sanDelta = d },
      onAddDailySanLoss: (a) => { dailyAdded = a },
    })
    const r = sanityHandler.handle('adjust_san', { delta: -3 }, ctx)
    expect(sanDelta).toBe(-3)
    expect(dailyAdded).toBe(3)
    expect(r.content).toContain('adjusted')
  })

  it('delta>=0 时只更新 SAN 不累加当日损失', () => {
    let sanDelta = 0
    let dailyAdded = 0
    const ctx = createMockContext({
      onUpdateSAN: (d) => { sanDelta = d },
      onAddDailySanLoss: (a) => { dailyAdded = a },
    })
    sanityHandler.handle('adjust_san', { delta: 5 }, ctx)
    expect(sanDelta).toBe(5)
    expect(dailyAdded).toBe(0)
  })
})

describe('sanityHandler Max SAN clamp', () => {
  it('当 cthulhuMythos 存在时，SAN 提升不会超过 Max SAN = 99 - cthulhuMythos', () => {
    let sanDelta = 0
    const sheet: any = {
      derived: { san: 95, sanMax: 99 },
      cthulhuMythos: 10,
      attributes: {},
      skills: {},
      occupationSkillKeys: [],
      personalInterestKeys: [],
      playerName: '',
      occupationId: '',
      occupationName: '',
    }
    const ctx = createMockContext({
      characterSheet: sheet,
      onUpdateSAN: (d) => {
        sanDelta += d
        sheet.derived.san += d
      },
    })
    sanityHandler.handle('adjust_san', { delta: 10 }, ctx)
    // Max SAN = 99 - 10 = 89，初始 95，应被 clamp 到 89
    expect(sheet.derived.san).toBe(89)
  })

  it('当 cthulhuMythos 提升导致 Max SAN 下降时，当前 SAN 被重新 clamp 到新的 Max SAN', () => {
    let sanDelta = 0
    const sheet: any = {
      derived: { san: 90, sanMax: 99 },
      cthulhuMythos: 0,
      attributes: {},
      skills: {},
      occupationSkillKeys: [],
      personalInterestKeys: [],
      playerName: '',
      occupationId: '',
      occupationName: '',
    }
    const ctx = createMockContext({
      characterSheet: sheet,
      onUpdateSAN: (d) => {
        sanDelta += d
        sheet.derived.san += d
      },
    })
    // 模拟神话值变为 20 之后再进行一次正向 SAN 调整触发 clamp
    sheet.cthulhuMythos = 20
    sanityHandler.handle('adjust_san', { delta: 1 }, ctx)
    // 新 Max SAN = 99 - 20 = 79
    expect(sheet.derived.san).toBe(79)
    expect(sanDelta).toBeLessThanOrEqual(0)
  })

  it('负向 SAN 变化（delta<0）时不受 Max SAN 限制，按原规则扣减', () => {
    let sanDelta = 0
    let daily = 0
    const sheet: any = {
      derived: { san: 50, sanMax: 99 },
      cthulhuMythos: 40,
      attributes: {},
      skills: {},
      occupationSkillKeys: [],
      personalInterestKeys: [],
      playerName: '',
      occupationId: '',
      occupationName: '',
    }
    const ctx = createMockContext({
      characterSheet: sheet,
      onUpdateSAN: (d) => {
        sanDelta += d
        sheet.derived.san += d
      },
      onAddDailySanLoss: (a) => {
        daily += a
      },
    })
    sanityHandler.handle('adjust_san', { delta: -7 }, ctx)
    expect(sheet.derived.san).toBe(43)
    expect(sanDelta).toBe(-7)
    expect(daily).toBe(7)
  })

  it('cthulhuMythos 超过 99 时 Max SAN 钳制为 0，且展示文本反映钳制后的净变化', () => {
    const sheet: any = {
      derived: { san: 0, sanMax: 60 },
      cthulhuMythos: 100,
    }
    const ctx = createMockContext({
      characterSheet: sheet,
      onUpdateSAN: (d) => { sheet.derived.san = Math.max(0, sheet.derived.san + d) },
    })
    const r = sanityHandler.handle('adjust_san', { delta: 50 }, ctx)
    expect(sheet.derived.san).toBe(0)
    expect(r.displayMessages[0]?.content).toBe('SAN +0')
    expect(r.content).toBe('SAN adjusted by 0')
  })
})

describe('sanityHandler reset_day', () => {
  it('调用 resetCharacterDailySanLoss', () => {
    let reset = false
    const ctx = createMockContext({ onResetDailySanLoss: () => { reset = true } })
    const r = sanityHandler.handle('reset_day', {}, ctx)
    expect(reset).toBe(true)
    expect(r.content).toContain('reset')
  })
})

describe('sanityHandler unknown tool', () => {
  it('非 san_check/trigger_insanity/adjust_san/reset_day 时返回 error: unknown tool', () => {
    const ctx = createMockContext()
    const r = sanityHandler.handle('other_tool', {}, ctx)
    expect(r.content).toBe('error: unknown tool')
    expect(r.displayMessages).toHaveLength(0)
  })
})
