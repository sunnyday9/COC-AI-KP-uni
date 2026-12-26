/**
 * 第六章 战斗 — 近战、远程、重伤/濒死/即死
 * 迁自 client/src/toolCalling/handlers/__tests__/combatHandler.spec.ts（Phase A1 规则引擎下沉）
 */
import { describe, it, expect, vi } from 'vitest'
import { COC_KP_TOOLS } from '../../../../shared/tools/cocTools.js'
import { combatHandler } from '../../../src/rule-engine/handlers/combatHandler.js'
import { createMockContext } from '../mockContext.js'

describe('combatHandler apply_major_wound', () => {
  it('单次伤害 > HP 最大值时为即死，设置 majorWound 与 dying', () => {
    let majorWound = false
    let dying = false
    const ctx = createMockContext({
      onSetMajorWound: (v) => { majorWound = v },
      onSetDying: (v) => { dying = v },
    })
    const r = combatHandler.handle('apply_major_wound', {
      hpMax: 10,
      damageDealt: 12,
      hpAfter: 0,
    }, ctx)
    const parsed = JSON.parse(r.content)
    expect(parsed.instantDeath).toBe(true)
    expect(parsed.hasMajorWound).toBe(true)
    expect(parsed.isDying).toBe(true)
    expect(majorWound).toBe(true)
    expect(dying).toBe(true)
  })

  it('重伤 CON=0 掷出自然 01 时判定大成功不昏迷', () => {
    const ctx = createMockContext({
      rollSequence: [1],
      characterSheet: {
        derived: { hp: 5, hpMax: 10 },
        attributes: { con: 0 },
      } as any,
    })
    const r = combatHandler.handle('apply_major_wound', {
      hpMax: 10,
      damageDealt: 5,
      hpAfter: 5,
    }, ctx)
    expect(JSON.parse(r.content)).toMatchObject({ hasMajorWound: true, unconscious: false })
  })

  it('伤害 >= HP/2 且 hpAfter<=0 为重伤+濒死', () => {
    let dying = false
    const ctx = createMockContext({
      rollSequence: [99],
      onSetDying: (v) => { dying = v },
    })
    const r = combatHandler.handle('apply_major_wound', {
      hpMax: 10,
      damageDealt: 5,
      hpAfter: 0,
    }, ctx)
    const parsed = JSON.parse(r.content)
    expect(parsed.instantDeath).toBe(false)
    expect(parsed.hasMajorWound).toBe(true)
    expect(parsed.isDying).toBe(true)
    expect(dying).toBe(true)
  })

  it('已有重伤且生命归零（本次非重伤）时仍进入濒死并昏迷', () => {
    let dying = false
    const ctx = createMockContext({
      rollSequence: [1],
      characterSheet: {
        derived: { hp: 0, hpMax: 10 },
        attributes: { con: 50 },
        hasMajorWound: true,
        isDying: false,
      } as any,
      onSetDying: (v) => { dying = v },
    })
    const r = combatHandler.handle('apply_major_wound', {
      hpMax: 10,
      damageDealt: 3,
      hpAfter: 0,
    }, ctx)
    expect(JSON.parse(r.content)).toMatchObject({
      instantDeath: false,
      hasMajorWound: true,
      isDying: true,
      unconscious: true,
    })
    expect(dying).toBe(true)
  })

  it('生命归零即使重伤 CON 检定成功也必然昏迷', () => {
    const ctx = createMockContext({
      rollSequence: [1],
      characterSheet: {
        derived: { hp: 0, hpMax: 10 },
        attributes: { con: 50 },
      } as any,
    })
    const r = combatHandler.handle('apply_major_wound', {
      hpMax: 10,
      damageDealt: 5,
      hpAfter: 0,
    }, ctx)
    expect(JSON.parse(r.content)).toMatchObject({ hasMajorWound: true, isDying: true, unconscious: true })
  })

  it('apply_major_wound 工具 schema 说明 damageDealt 为扣甲后伤害', () => {
    const tool = COC_KP_TOOLS.find((t) => t.function.name === 'apply_major_wound')
    const desc = (tool?.function.parameters.properties as Record<string, { description?: string }>)?.damageDealt?.description ?? ''
    expect(desc).toContain('after armor')
    expect(desc).not.toContain('before armor')
  })
})

describe('combatHandler melee_attack', () => {
  it('调查员为败方时扣 HP', () => {
    let hpDelta = 0
    const ctx = createMockContext({
      rollSequence: [10, 80, 3],
      characterSheet: {
        derived: { hp: 10, hpMax: 10 },
        attributes: { con: 50 },
        skills: {},
        occupationSkillKeys: [],
        personalInterestKeys: [],
        playerName: '',
        occupationId: '',
        occupationName: '',
      } as any,
      onUpdateHP: (d) => { hpDelta = d },
    })
    const r = combatHandler.handle('melee_attack', {
      sideAName: 'NPC',
      sideAValue: 50,
      sideBName: '调查员',
      sideBValue: 50,
      tieBreaker: 'attacker',
      damageExpr: '1d6',
      investigatorSide: 'B',
    }, ctx)
    const parsed = JSON.parse(r.content)
    expect(parsed.winner).toBe('A')
    expect(parsed.investigatorTookDamage).toBe(true)
    expect(parsed.damageDealt).toBeGreaterThanOrEqual(0)
    expect(hpDelta).toBe(-parsed.damageDealt)
  })

  it('B 胜时用 defenderDamageBonus 计算伤害', () => {
    const ctx = createMockContext({
      rollSequence: [80, 10, 2],
      characterSheet: {
        derived: { hp: 10, hpMax: 10 },
        attributes: { con: 50 },
        skills: {},
        occupationSkillKeys: [],
        personalInterestKeys: [],
        playerName: '',
        occupationId: '',
        occupationName: '',
      } as any,
    })
    const r = combatHandler.handle('melee_attack', {
      sideAName: '怪物',
      sideAValue: 50,
      sideBName: '调查员',
      sideBValue: 50,
      tieBreaker: 'defender',
      damageExpr: '1d6',
      defenderDamageBonus: '0',
      investigatorSide: 'B',
    }, ctx)
    const parsed = JSON.parse(r.content)
    expect(parsed.winner).toBe('B')
    expect(parsed.investigatorTookDamage).toBe(false)
    expect(parsed.damageDealt).toBeGreaterThanOrEqual(0)
  })

  it('调查员败方且重伤时 CON 检定失败则昏迷', () => {
    let hpDelta = 0
    const ctx = createMockContext({
      rollSequence: [30, 80, 99], // rollA=30（技能50普通成功），rollB=80（失败），CON=99（失败）
      characterSheet: {
        derived: { hp: 5, hpMax: 10 },
        attributes: { con: 50 },
        skills: {},
        occupationSkillKeys: [],
        personalInterestKeys: [],
        playerName: '',
        occupationId: '',
        occupationName: '',
      } as any,
      onUpdateHP: (d) => { hpDelta = d },
    })
    const r = combatHandler.handle('melee_attack', {
      sideAName: 'NPC',
      sideAValue: 50,
      sideBName: '调查员',
      sideBValue: 50,
      damageExpr: '2d6',
      investigatorSide: 'B',
    }, ctx)
    const parsed = JSON.parse(r.content)
    expect(parsed.winner).toBe('A')
    expect(hpDelta).toBeLessThan(0)
    const hasConFail = r.displayMessages.some((m: { content?: string }) =>
      typeof m.content === 'string' && m.content.includes('CON') && m.content.includes('昏迷')
    )
    expect(hasConFail).toBe(true)
  })

  it('闪避成功（tieBreaker=defender 且 B 胜）不造成伤害也不扣调查员 HP', () => {
    const onUpdateHP = vi.fn()
    const ctx = createMockContext({
      rollSequence: [80, 10],
      characterSheet: {
        derived: { hp: 10, hpMax: 10 },
        attributes: { con: 50 },
      } as any,
      onUpdateHP,
    })
    const r = combatHandler.handle('melee_attack', {
      sideAName: '调查员',
      sideAValue: 50,
      sideBName: 'NPC闪避',
      sideBValue: 50,
      tieBreaker: 'defender',
      damageExpr: '1d6',
      investigatorSide: 'A',
    }, ctx)
    expect(JSON.parse(r.content)).toMatchObject({
      winner: 'B',
      damageDealt: 0,
      investigatorTookDamage: false,
    })
    expect(onUpdateHP).not.toHaveBeenCalled()
  })

  it('反击（tieBreaker=attacker 且 B 胜）使用 defenderDamageBonus 造成伤害', () => {
    const ctx = createMockContext({
      rollSequence: [80, 30],
      characterSheet: null,
    })
    const r = combatHandler.handle('melee_attack', {
      sideAName: '怪物',
      sideAValue: 50,
      sideBName: '调查员反击',
      sideBValue: 50,
      tieBreaker: 'attacker',
      damageExpr: '1d6',
      defenderDamageBonus: '+1D4',
      investigatorSide: 'B',
    }, ctx)
    expect(JSON.parse(r.content)).toMatchObject({
      winner: 'B',
      damageDealt: 5,
      investigatorTookDamage: false,
    })
  })

  it('近战同级成功严格按 tieBreaker 判定（不先比技能值）', () => {
    const dodgeTie = combatHandler.handle('melee_attack', {
      sideAName: '攻方',
      sideAValue: 70,
      sideBName: '闪避方',
      sideBValue: 30,
      tieBreaker: 'defender',
      damageExpr: '1d6',
      investigatorSide: 'none',
    }, createMockContext({ rollSequence: [50, 20] }))
    expect(JSON.parse(dodgeTie.content)).toMatchObject({ winner: 'B', damageDealt: 0 })

    const fightBackTie = combatHandler.handle('melee_attack', {
      sideAName: '攻方',
      sideAValue: 40,
      sideBName: '反击方',
      sideBValue: 80,
      tieBreaker: 'attacker',
      damageExpr: '1d6',
      investigatorSide: 'none',
    }, createMockContext({ rollSequence: [30, 60] }))
    expect(JSON.parse(fightBackTie.content)).toMatchObject({ winner: 'A' })
  })

  it('近战命中使已有重伤的调查员生命归零时进入濒死', () => {
    let dying = false
    const sheet: any = {
      derived: { hp: 3, hpMax: 10 },
      attributes: { con: 50 },
      hasMajorWound: true,
      isDying: false,
    }
    const ctx = createMockContext({
      rollSequence: [20, 80],
      characterSheet: sheet,
      onUpdateHP: (d) => { sheet.derived.hp = Math.max(0, sheet.derived.hp + d) },
      onSetDying: (v) => { dying = v; sheet.isDying = v },
    })
    combatHandler.handle('melee_attack', {
      sideAName: 'NPC',
      sideAValue: 50,
      sideBName: '调查员',
      sideBValue: 50,
      tieBreaker: 'attacker',
      damageExpr: '1d6',
      investigatorSide: 'B',
    }, ctx)
    expect(sheet.derived.hp).toBe(0)
    expect(dying).toBe(true)
  })
})

describe('combatHandler unknown tool', () => {
  it('非 melee_attack/ranged_attack/adjust_hp/apply_major_wound 时返回 error: unknown tool', () => {
    const ctx = createMockContext()
    const r = combatHandler.handle('other_tool', {}, ctx)
    expect(r.content).toBe('error: unknown tool')
    expect(r.displayMessages).toHaveLength(0)
  })
})

describe('combatHandler ranged_attack', () => {
  it('极难检定只掷出困难成功：未中、不掷伤害、不扣 HP', () => {
    const onUpdateHP = vi.fn()
    const ctx = createMockContext({ rollSequence: [29], onUpdateHP })
    const damageRoll = vi.spyOn(ctx, 'parseDiceExpr')
    const r = combatHandler.handle('ranged_attack', {
      skillValue: 58, difficulty: 'extreme', damageExpr: '1d6', targetIsInvestigator: true,
    }, ctx)
    expect(JSON.parse(r.content)).toMatchObject({ threshold: 11, result: 'hard_success', hit: false, damageDealt: 0 })
    expect(r.displayMessages[0].content).toContain('未中')
    expect(damageRoll).not.toHaveBeenCalled()
    expect(onUpdateHP).not.toHaveBeenCalled()
  })

  it('命中、调查员受伤且重伤时 CON 检定失败则昏迷', () => {
    let dying = false
    const ctx = createMockContext({
      rollSequence: [25, 99],
      characterSheet: {
        derived: { hp: 4, hpMax: 10 },
        attributes: { con: 50 },
        skills: {},
        occupationSkillKeys: [],
        personalInterestKeys: [],
        playerName: '',
        occupationId: '',
        occupationName: '',
      } as any,
      onUpdateHP: vi.fn(),
      onSetMajorWound: vi.fn(),
      onSetDying: (v) => { dying = v },
    })
    const r = combatHandler.handle('ranged_attack', {
      skillName: '射击',
      skillValue: 50,
      difficulty: 'regular',
      damageExpr: '2d6',
      targetArmor: 0,
      targetIsInvestigator: true,
    }, ctx)
    const parsed = JSON.parse(r.content)
    expect(parsed.hit).toBe(true)
    expect(parsed.damageDealt).toBeGreaterThanOrEqual(5)
    const hasConFail = r.displayMessages.some((m: { content?: string }) =>
      typeof m.content === 'string' && m.content.includes('CON') && m.content.includes('昏迷')
    )
    expect(hasConFail).toBe(true)
  })

  it('命中且 targetIsInvestigator 时扣 HP', () => {
    let hpDelta = 0
    const ctx = createMockContext({
      rollSequence: [30, 4],
      characterSheet: {
        derived: { hp: 10, hpMax: 10 },
        attributes: { con: 50 },
        skills: {},
        occupationSkillKeys: [],
        personalInterestKeys: [],
        playerName: '',
        occupationId: '',
        occupationName: '',
      } as any,
      onUpdateHP: (d) => { hpDelta = d },
    })
    const r = combatHandler.handle('ranged_attack', {
      skillName: '枪械',
      skillValue: 50,
      difficulty: 'regular',
      damageExpr: '1d6',
      targetArmor: 0,
      targetIsInvestigator: true,
    }, ctx)
    const parsed = JSON.parse(r.content)
    expect(parsed.hit).toBe(true)
    if (parsed.damageDealt > 0) {
      expect(hpDelta).toBe(-parsed.damageDealt)
    }
  })

  it('近战双方都失败（failure）时无人受伤（规则书 6238-6241）', () => {
    let hpDelta = 0
    const ctx = createMockContext({
      rollSequence: [80, 90], // 双方普通失败（技能 50）
      characterSheet: {
        derived: { hp: 10, hpMax: 10 },
        attributes: { con: 50 },
        skills: {},
        occupationSkillKeys: [],
        personalInterestKeys: [],
        playerName: '',
        occupationId: '',
        occupationName: '',
      } as any,
      onUpdateHP: (d) => { hpDelta = d },
    })
    const r = combatHandler.handle('melee_attack', {
      sideAName: '调查员',
      sideAValue: 50,
      sideBName: 'NPC',
      sideBValue: 50,
      tieBreaker: 'attacker',
      damageExpr: '1d6',
      attackerDamageBonus: '0',
      defenderDamageBonus: '0',
      investigatorSide: 'A',
    }, ctx)
    const parsed = JSON.parse(r.content)
    expect(parsed.winner).toBe('tie')
    expect(parsed.damageDealt).toBe(0)
    expect(hpDelta).toBe(0)
  })

  it('近战极难成功 + 贯穿武器：伤害取满再骰一份（规则书 6263-6285）', () => {
    // rollA=1（critical，技能 10 → 极难阈值 2 命中），rollB=90（失败），
    // 贯穿额外骰 1d6；mockContext 的 parseDiceExpr 取 count*ceil(sides/2)=3
    const ctx = createMockContext({
      rollSequence: [1, 90, 3],
      characterSheet: null,
    })
    const r = combatHandler.handle('melee_attack', {
      sideAName: '调查员',
      sideAValue: 10,
      sideBName: 'NPC',
      sideBValue: 50,
      tieBreaker: 'attacker',
      damageExpr: '1d6',
      attackerDamageBonus: '+1d4',
      defenderDamageBonus: '0',
      investigatorSide: 'A',
      isImpaling: true,
    }, ctx)
    const parsed = JSON.parse(r.content)
    expect(parsed.winner).toBe('A')
    // 极难/大成功：1d6 取满 6 + 贯穿额外 1d6(=3) + DB +1d4 取满 4 = 13
    expect(parsed.damageDealt).toBe(13)
  })

  it('远程大成功计算带常数修正的武器最大伤害（1d10+2 → 12）', () => {
    const ctx = createMockContext({ rollSequence: [1] })
    const r = combatHandler.handle('ranged_attack', {
      skillName: '左轮',
      skillValue: 50,
      difficulty: 'regular',
      damageExpr: '1d10+2',
      targetArmor: 0,
      targetIsInvestigator: false,
    }, ctx)
    expect(JSON.parse(r.content)).toMatchObject({ hit: true, damageDealt: 12 })
  })

  it('远程技能超过 100% 时不被钳制到 99', () => {
    const ctx = createMockContext({ rollSequence: [52, 4] })
    const r = combatHandler.handle('ranged_attack', {
      skillName: '射击',
      skillValue: 105,
      difficulty: 'hard',
      damageExpr: '1d6',
      targetIsInvestigator: false,
    }, ctx)
    expect(JSON.parse(r.content)).toMatchObject({ threshold: 52, hit: true })
  })

  it('远程投掷/弓箭仅叠加半额正伤害加值（常规与最大伤害均折半）', () => {
    const regular = combatHandler.handle('ranged_attack', {
      skillName: '投掷',
      skillValue: 50,
      difficulty: 'regular',
      damageExpr: '1d4',
      damageBonus: '+1D6',
      targetIsInvestigator: false,
    }, createMockContext({ rollSequence: [30] }))
    // mockContext: 1d4 -> 2, +1D6 -> 3, half DB -> floor(3/2) = 1 => total 3
    expect(JSON.parse(regular.content)).toMatchObject({ hit: true, damageDealt: 3 })

    const maxed = combatHandler.handle('ranged_attack', {
      skillName: '投掷',
      skillValue: 50,
      difficulty: 'regular',
      damageExpr: '1d4',
      damageBonus: '+1D6',
      targetIsInvestigator: false,
    }, createMockContext({ rollSequence: [1] }))
    // max: 1d4 -> 4, +1D6 -> 6, half DB -> 3 => total 7
    expect(JSON.parse(maxed.content)).toMatchObject({ hit: true, damageDealt: 7 })
  })

  it('极限难度远程攻击仅自然 01 大成功触发贯穿，普通极难命中不贯穿', () => {
    const extremeOnly = combatHandler.handle('ranged_attack', {
      skillName: '步枪',
      skillValue: 50,
      difficulty: 'extreme',
      damageExpr: '1d10',
      isImpaling: true,
      targetIsInvestigator: false,
    }, createMockContext({ rollSequence: [10] }))
    // mockContext: 1d10 -> 5 (not maxed 10 + extra 5)
    expect(JSON.parse(extremeOnly.content)).toMatchObject({ hit: true, damageDealt: 5 })

    const crit = combatHandler.handle('ranged_attack', {
      skillName: '步枪',
      skillValue: 50,
      difficulty: 'extreme',
      damageExpr: '1d10',
      isImpaling: true,
      targetIsInvestigator: false,
    }, createMockContext({ rollSequence: [1] }))
    expect(JSON.parse(crit.content)).toMatchObject({ hit: true, damageDealt: 15 })
  })

  it('远程命中使已有重伤的调查员生命归零时进入濒死', () => {
    let dying = false
    const sheet: any = {
      derived: { hp: 3, hpMax: 10 },
      attributes: { con: 50 },
      hasMajorWound: true,
      isDying: false,
    }
    const ctx = createMockContext({
      rollSequence: [20],
      characterSheet: sheet,
      onUpdateHP: (d) => { sheet.derived.hp = Math.max(0, sheet.derived.hp + d) },
      onSetDying: (v) => { dying = v; sheet.isDying = v },
    })
    combatHandler.handle('ranged_attack', {
      skillName: '手枪',
      skillValue: 50,
      difficulty: 'regular',
      damageExpr: '1d6',
      targetIsInvestigator: true,
    }, ctx)
    expect(sheet.derived.hp).toBe(0)
    expect(dying).toBe(true)
  })
})
