/**
 * rulesHandler — 规则书补充工具单测：
 *  inspiration_check / cast_spell / read_tome / chase_turn / environment_damage / development_phase
 * 迁自 client/src/toolCalling/handlers/__tests__/rulesHandler.spec.ts（Phase A1 规则引擎下沉）
 */
import { describe, it, expect } from 'vitest'
import { rulesHandler } from '../../../src/rule-engine/handlers/rulesHandler.js'
import { createCharacterMutatorFactory } from '../../../src/rule-engine/characterMutators.js'
import { buildToolContext } from '../../../src/rule-engine/toolContextFactory.js'
import { COC_KP_TOOLS } from '../../../../shared/tools/cocTools.js'
import type { COCCharacterSheet } from '../../../../shared/types/character.js'
import { createMockContext } from '../mockContext.js'

describe('rulesHandler inspiration_check', () => {
  it('未达到困难难度仍提供线索，但附带挫折', () => {
    const r = rulesHandler.handle('inspiration_check', {
      skillValue: 58, difficulty: 'hard', clueDescription: '找到钥匙', setback: '错过末班车',
    }, createMockContext({ rollSequence: [55] }))
    expect(JSON.parse(r.content)).toMatchObject({ threshold: 29, passed: false, clueGiven: '找到钥匙', setback: '错过末班车' })
    expect(r.displayMessages[0].content).toContain('目标≤29 → 失败')
  })

  it('技能值超过 100% 时不被钳制到 99', () => {
    const r = rulesHandler.handle('inspiration_check', {
      skillValue: 105, difficulty: 'hard', clueDescription: '找到暗门',
    }, createMockContext({ rollSequence: [52] }))
    expect(JSON.parse(r.content)).toMatchObject({ threshold: 52, passed: true })
  })

  it('成功：无论成败都给出线索，成功无 setback', () => {
    const ctx = createMockContext({ rollSequence: [20] }) // INT 50 常规成功
    const r = rulesHandler.handle('inspiration_check', {
      skillValue: 50,
      difficulty: 'regular',
      clueDescription: '钥匙在书架的暗格里',
      setback: '被邪教徒发现',
    }, ctx)
    const parsed = JSON.parse(r.content)
    expect(parsed.passed).toBe(true)
    expect(parsed.clueGiven).toBe('钥匙在书架的暗格里')
    expect(parsed.setback).toBe('')
  })

  it('失败：千钧一发 — 线索仍给出但伴随 setback', () => {
    const ctx = createMockContext({ rollSequence: [80] }) // INT 50 失败
    const r = rulesHandler.handle('inspiration_check', {
      skillValue: 50,
      difficulty: 'regular',
      clueDescription: '钥匙在书架的暗格里',
      setback: '被邪教徒发现',
    }, ctx)
    const parsed = JSON.parse(r.content)
    expect(parsed.passed).toBe(false)
    expect(parsed.clueGiven).toBe('钥匙在书架的暗格里')
    expect(parsed.setback).toBe('被邪教徒发现')
  })
})

describe('rulesHandler cast_spell', () => {
  it('首次施放：困难 POW 检定成功，扣 MP+SAN', () => {
    let mp = 0
    let san = 0
    const ctx = createMockContext({
      rollSequence: [30], // POW 60 困难=30，成功
      characterSheet: {
        derived: { mp: 10, mpMax: 10, hp: 10, hpMax: 10, san: 60, sanMax: 60 },
        attributes: { str: 50, con: 50, siz: 50, dex: 50, app: 50, int: 50, pow: 60, edu: 50, luck: 50 },
        skills: {},
        occupationSkillKeys: [],
        personalInterestKeys: [],
        playerName: '',
        occupationId: '',
        occupationName: '',
      },
      onUpdateMP: (d) => { mp += d },
      onUpdateSAN: (d) => { san += d },
    })
    const r = rulesHandler.handle('cast_spell', {
      spellName: '克苏鲁之触',
      costMp: 3,
      costSan: 2,
      powValue: 60,
      firstCast: true,
    }, ctx)
    const parsed = JSON.parse(r.content)
    expect(parsed.castResult).toBe('success')
    expect(parsed.mpPaid).toBe(3)
    expect(mp).toBe(-3)
    expect(san).toBe(-2)
  })

  it('MP 不足时溢出扣 HP（1:1）', () => {
    let mp = 0
    let hp = 0
    const ctx = createMockContext({
      rollSequence: [1], // 检定成功
      characterSheet: {
        derived: { mp: 2, mpMax: 10, hp: 8, hpMax: 10, san: 60, sanMax: 60 },
        attributes: { str: 50, con: 50, siz: 50, dex: 50, app: 50, int: 50, pow: 60, edu: 50, luck: 50 },
        skills: {},
        occupationSkillKeys: [],
        personalInterestKeys: [],
        playerName: '',
        occupationId: '',
        occupationName: '',
      },
      onUpdateMP: (d) => { mp += d },
      onUpdateHP: (d) => { hp += d },
    })
    const r = rulesHandler.handle('cast_spell', {
      spellName: '召唤',
      costMp: 5,
      costSan: 0,
      powValue: 60,
      firstCast: false,
    }, ctx)
    const parsed = JSON.parse(r.content)
    expect(parsed.mpPaid).toBe(2)
    expect(parsed.mpOverflow).toBe(3)
    expect(parsed.hpDamage).toBe(3)
    expect(hp).toBe(-3)
  })

  it('首次施放失败未 push：法术未生效，提示可孤注一掷', () => {
    const ctx = createMockContext({ rollSequence: [80] }) // POW 60 困难=30，失败
    const r = rulesHandler.handle('cast_spell', {
      spellName: '变形术',
      costMp: 2,
      costSan: 1,
      powValue: 60,
      firstCast: true,
    }, ctx)
    const parsed = JSON.parse(r.content)
    expect(parsed.castResult).toBe('failed_first_cast')
    expect(parsed.checkDetail).toContain('孤注一掷')
  })

  it('首次施放 powValue=1 掷出自然 01 时判定大成功生效', () => {
    const ctx = createMockContext({ rollSequence: [1] })
    const r = rulesHandler.handle('cast_spell', {
      spellName: '旧印',
      costMp: 0,
      costSan: 0,
      powValue: 1,
      firstCast: true,
    }, ctx)
    expect(JSON.parse(r.content).castResult).toBe('success')
  })

  it('扣除 costPow 并同步下调 mpMax 与当前 MP（A-6）', () => {
    const sheet = {
      derived: { mp: 12, mpMax: 12, hp: 10, hpMax: 10, san: 60, sanMax: 60 },
      attributes: { str: 50, con: 50, siz: 50, dex: 50, app: 50, int: 50, pow: 60, edu: 50, luck: 50 },
      skills: {},
      occupationSkillKeys: [],
      personalInterestKeys: [],
      playerName: '测试员',
      occupationId: '',
      occupationName: '',
    } as COCCharacterSheet
    const m = createCharacterMutatorFactory({ resolveSheet: () => sheet })(null)
    const ctx = buildToolContext({ characterSheet: sheet, ...m })
    const r = rulesHandler.handle('cast_spell', {
      spellName: '旧印',
      costMp: 0,
      costSan: 0,
      costPow: 5,
      powValue: 60,
      firstCast: false,
    }, ctx)
    const parsed = JSON.parse(r.content)
    expect(parsed.powPaid).toBe(5)
    expect(r.displayMessages[0]?.content).toContain('POW -5')
    expect(sheet.attributes.pow).toBe(55)
    expect(sheet.derived.mpMax).toBe(11)
    expect(sheet.derived.mp).toBe(11)
  })

  it('首次施放孤注一掷失败反噬仅按总倍率 1D6× 扣费并在结果与展示中汇总（A-15）', () => {
    let mp = 0
    let hp = 0
    let san = 0
    const ctx = createMockContext({
      rollSequence: [80, 3], // 困难 POW 失败，反噬总倍率 3×
      characterSheet: {
        derived: { mp: 10, mpMax: 10, hp: 10, hpMax: 10, san: 60, sanMax: 60 },
        attributes: { str: 50, con: 50, siz: 50, dex: 50, app: 50, int: 50, pow: 60, edu: 50, luck: 50 },
        skills: {},
        occupationSkillKeys: [],
        personalInterestKeys: [],
        playerName: '',
        occupationId: '',
        occupationName: '',
      },
      onUpdateMP: (d) => { mp += d },
      onUpdateHP: (d) => { hp += d },
      onUpdateSAN: (d) => { san += d },
    })
    const r = rulesHandler.handle('cast_spell', {
      spellName: '召唤',
      costMp: 2,
      costSan: 1,
      powValue: 60,
      firstCast: true,
      push: true,
    }, ctx)
    const parsed = JSON.parse(r.content)
    expect(parsed).toMatchObject({
      castResult: 'success_with_backlash',
      mpPaid: 6,
      mpOverflow: 0,
      hpDamage: 0,
      sanLost: 3,
    })
    expect(mp).toBe(-6)
    expect(hp).toBe(0)
    expect(san).toBe(-3)
    expect(r.displayMessages[0]?.content).toContain('MP -6')
    expect(r.displayMessages[0]?.content).toContain('SAN -3')

    // 反噬导致 MP 溢出到 HP 时也完整汇总
    let mp2 = 0
    let hp2 = 0
    const ctx2 = createMockContext({
      rollSequence: [80, 3], // 3×2 = 6；MP 只有 4 → MP -4，溢出 HP -2
      characterSheet: {
        derived: { mp: 4, mpMax: 10, hp: 10, hpMax: 10, san: 60, sanMax: 60 },
        attributes: { str: 50, con: 50, siz: 50, dex: 50, app: 50, int: 50, pow: 60, edu: 50, luck: 50 },
        skills: {},
        occupationSkillKeys: [],
        personalInterestKeys: [],
        playerName: '',
        occupationId: '',
        occupationName: '',
      },
      onUpdateMP: (d) => { mp2 += d },
      onUpdateHP: (d) => { hp2 += d },
    })
    const r2 = rulesHandler.handle('cast_spell', {
      spellName: '召唤',
      costMp: 2,
      costSan: 0,
      powValue: 60,
      firstCast: true,
      push: true,
    }, ctx2)
    expect(JSON.parse(r2.content)).toMatchObject({ mpPaid: 4, mpOverflow: 2, hpDamage: 2 })
    expect(mp2).toBe(-4)
    expect(hp2).toBe(-2)
    expect(r2.displayMessages[0]?.content).toContain('MP -4')
    expect(r2.displayMessages[0]?.content).toContain('HP -2')
  })
})

describe('rulesHandler read_tome', () => {
  it('泛读成功：克苏鲁神话增长 + 自动 SAN 损失', () => {
    let mythosGain = 0
    let san = 0
    const ctx = createMockContext({
      rollSequence: [40], // 语言技能 60 成功
      characterSheet: {
        derived: { mp: 10, mpMax: 10, hp: 10, hpMax: 10, san: 60, sanMax: 60 },
        attributes: { str: 50, con: 50, siz: 50, dex: 50, app: 50, int: 50, pow: 60, edu: 50, luck: 50 },
        skills: {},
        occupationSkillKeys: [],
        personalInterestKeys: [],
        playerName: '',
        occupationId: '',
        occupationName: '',
      },
      onUpdateSAN: (d) => { san += d },
      onIncreaseCthulhuMythos: (g) => { mythosGain = g },
    })
    const r = rulesHandler.handle('read_tome', {
      tomeId: '死灵之书',
      mode: 'browse',
      languageSkill: 60,
      mythosCurrent: 5,
      mythosGain: 4,
      sanLossExpr: '1d6',
    }, ctx)
    const parsed = JSON.parse(r.content)
    expect(parsed.mythosGained).toBe(4)
    expect(parsed.sanLost).toBeGreaterThan(0)
    expect(mythosGain).toBe(4)
    expect(san).toBeLessThan(0)
  })

  it('查资料：1D100 ≤ MR 找到神话知识', () => {
    const ctx = createMockContext({ rollSequence: [30] }) // MR 50
    const r = rulesHandler.handle('read_tome', {
      tomeId: '伊波恩之书',
      mode: 'consult',
      mythosCurrent: 50,
    }, ctx)
    const parsed = JSON.parse(r.content)
    expect(parsed.consultFound).toBe(true)
  })

  it('泛读 languageSkill=0 掷出自然 01 时判定大成功读懂', () => {
    const ctx = createMockContext({ rollSequence: [1] })
    const r = rulesHandler.handle('read_tome', {
      tomeId: '残卷',
      mode: 'browse',
      languageSkill: 0,
      mythosGain: 1,
      sanLossExpr: '0',
    }, ctx)
    expect(JSON.parse(r.content).languagePassed).toBe(true)
  })

  it('精读按 mythosRating 比较且 mythosGain=0 不赠送 +1 神话值（A-16）', () => {
    let mythosCalled = 0
    const rZero = rulesHandler.handle('read_tome', {
      tomeId: '普通笔记',
      mode: 'study',
      mythosCurrent: 60,
      mythosGain: 0,
      sanLossExpr: '0',
    }, createMockContext({ onIncreaseCthulhuMythos: () => { mythosCalled++ } }))
    expect(JSON.parse(rZero.content).mythosGained).toBe(0)
    expect(mythosCalled).toBe(0)

    const rAtOrAboveMr = rulesHandler.handle('read_tome', {
      tomeId: '低阶典籍',
      mode: 'study',
      mythosCurrent: 20,
      mythosRating: 15,
      mythosGain: 6,
      sanLossExpr: '0',
    }, createMockContext())
    expect(JSON.parse(rAtOrAboveMr.content).mythosGained).toBe(3)

    const rBelowMr = rulesHandler.handle('read_tome', {
      tomeId: '高阶典籍',
      mode: 'study',
      mythosCurrent: 60,
      mythosRating: 70,
      mythosGain: 6,
      sanLossExpr: '0',
    }, createMockContext())
    expect(JSON.parse(rBelowMr.content).mythosGained).toBe(6)

    const tool = COC_KP_TOOLS.find((t) => t.function.name === 'read_tome')
    const props = tool?.function.parameters.properties as Record<string, { type?: string }> | undefined
    expect(props?.mythosRating?.type).toBe('integer')
  })
})

describe('rulesHandler chase_turn', () => {
  it('未达到极难险境难度，造成伤害并消耗额外行动点', () => {
    const r = rulesHandler.handle('chase_turn', {
      participants: [{ name: '调查员', mov: 8, dex: 60, actionPoints: 3, location: 1 }],
      map: [{ id: 2, hazard: { skill: '敏捷', damageExpr: '1d6', difficulty: 'extreme' } }],
      actions: [
        { name: '调查员', action: 'move', targetLocation: 2, skillValue: 58 },
        { name: '调查员', action: 'move', targetLocation: 3 },
      ],
    }, createMockContext({ rollSequence: [12, 2] }))
    const { results } = JSON.parse(r.content)
    expect(results[0]).toMatchObject({ damageTaken: 3, actionPointsLost: 2, newLocation: 2 })
    expect(results[1].outcome).toContain('行动点不足')
  })

  it('移动消耗行动点，险境失败扣行动点', () => {
    const ctx = createMockContext({ rollSequence: [90] }) // 险境检定失败
    const r = rulesHandler.handle('chase_turn', {
      participants: [{ name: '调查员', mov: 8, dex: 60, actionPoints: 2, location: 1 }],
      map: [{ id: 2, hazard: { skill: '敏捷', damageExpr: '1d6', difficulty: 'regular' } }],
      actions: [{ name: '调查员', action: 'move', targetLocation: 2, skillName: '敏捷', skillValue: 50 }],
      speedChecksDone: true,
    }, ctx)
    const parsed = JSON.parse(r.content)
    expect(parsed.results[0].outcome).toContain('险境失败')
    expect(parsed.results[0].damageTaken).toBeGreaterThan(0)
  })

  it('障碍检定技能为 0 时掷出自然 01 仍可通过', () => {
    const ctx = createMockContext({ rollSequence: [1] })
    const r = rulesHandler.handle('chase_turn', {
      participants: [{ name: '调查员', mov: 8, dex: 60, actionPoints: 2, location: 1 }],
      map: [{ id: 2, obstacle: { durability: 5 } }],
      actions: [{ name: '调查员', action: 'move', targetLocation: 2, skillValue: 0 }],
      speedChecksDone: true,
    }, ctx)
    expect(JSON.parse(r.content).results[0].newLocation).toBe(2)
  })

  it('按 DEX 降序结算、累计位置、按格距扣 AP 且消耗展示不超过初始 AP（A-21）', () => {
    // 1) DEX 降序 + 连续移动累计位置
    const rOrder = rulesHandler.handle('chase_turn', {
      participants: [
        { name: '慢者', mov: 7, dex: 40, actionPoints: 1, location: 1 },
        { name: '快者', mov: 8, dex: 80, actionPoints: 2, location: 1 },
      ],
      map: [{ id: 1 }, { id: 2 }, { id: 3 }],
      actions: [
        { name: '慢者', action: 'move' },
        { name: '快者', action: 'move' },
        { name: '快者', action: 'move' },
      ],
      speedChecksDone: true,
    }, createMockContext())
    const orderResults = JSON.parse(rOrder.content).results
    expect(orderResults.map((x: { name: string }) => x.name)).toEqual(['快者', '快者', '慢者'])
    expect(orderResults[0].newLocation).toBe(2)
    expect(orderResults[1].newLocation).toBe(3)

    // 2) 跨多格按距离扣 AP，超出剩余 AP 拒绝移动
    const rMulti = rulesHandler.handle('chase_turn', {
      participants: [{ name: '调查员', mov: 8, dex: 60, actionPoints: 2, location: 1 }],
      map: [{ id: 1 }, { id: 2 }, { id: 3 }, { id: 4 }],
      actions: [
        { name: '调查员', action: 'move', targetLocation: 3 }, // 2 格消耗 2 AP
        { name: '调查员', action: 'move', targetLocation: 4 }, // 剩余 0 AP
      ],
      speedChecksDone: true,
    }, createMockContext())
    const multiResults = JSON.parse(rMulti.content).results
    expect(multiResults[0].newLocation).toBe(3)
    expect(multiResults[1].outcome).toContain('行动点不足')

    const rTooFar = rulesHandler.handle('chase_turn', {
      participants: [{ name: '调查员', mov: 8, dex: 60, actionPoints: 1, location: 1 }],
      map: [{ id: 1 }, { id: 2 }, { id: 3 }, { id: 4 }],
      actions: [{ name: '调查员', action: 'move', targetLocation: 4 }],
      speedChecksDone: true,
    }, createMockContext())
    const tooFar = JSON.parse(rTooFar.content).results[0]
    expect(tooFar.outcome).toContain('行动点不足')
    expect(tooFar.newLocation).toBe(1)

    // 3) 险境额外扣 AP 不使展示消耗超过初始 AP
    const rClamp = rulesHandler.handle('chase_turn', {
      participants: [{ name: '调查员', mov: 8, dex: 60, actionPoints: 2, location: 1 }],
      map: [{ id: 2, hazard: { skill: '敏捷', damageExpr: '1d6', difficulty: 'regular' } }],
      actions: [{ name: '调查员', action: 'move', targetLocation: 2, skillValue: 50 }],
      speedChecksDone: true,
    }, createMockContext({ rollSequence: [90, 3] }))
    expect(rClamp.displayMessages[0]?.content).toContain('本轮消耗 2 行动点，剩余 0')
  })
})

describe('rulesHandler environment_damage', () => {
  it('坠落按表Ⅲ 伤害', () => {
    const ctx = createMockContext({ rollSequence: [5] })
    const r = rulesHandler.handle('environment_damage', {
      kind: 'fall',
      severity: 'moderate',
      targetIsInvestigator: false,
    }, ctx)
    const parsed = JSON.parse(r.content)
    // mockContext parseDiceExpr 取 count*ceil(sides/2)：1d6 → 3
    expect(parsed.damageDealt).toBe(3)
  })

  it('溺水：CON 检定失败受伤害', () => {
    let hp = 0
    const ctx = createMockContext({
      rollSequence: [80],
      characterSheet: {
        derived: { mp: 10, mpMax: 10, hp: 10, hpMax: 10, san: 60, sanMax: 60 },
        attributes: { str: 50, con: 50, siz: 50, dex: 50, app: 50, int: 50, pow: 60, edu: 50, luck: 50 },
        skills: {},
        occupationSkillKeys: [],
        personalInterestKeys: [],
        playerName: '',
        occupationId: '',
        occupationName: '',
      },
      onUpdateHP: (d) => { hp += d },
    })
    const r = rulesHandler.handle('environment_damage', {
      kind: 'drowning',
      severity: 'moderate',
      conValue: 50,
      targetIsInvestigator: true,
    }, ctx)
    const parsed = JSON.parse(r.content)
    expect(parsed.conPassed).toBe(false)
    expect(parsed.damageDealt).toBeGreaterThan(0)
    expect(hp).toBeLessThan(0)
  })

  it('溺水 CON=0 掷出自然 01 时判定大成功无恙', () => {
    const ctx = createMockContext({ rollSequence: [1] })
    const r = rulesHandler.handle('environment_damage', {
      kind: 'drowning',
      severity: 'moderate',
      conValue: 0,
      targetIsInvestigator: false,
    }, ctx)
    expect(JSON.parse(r.content)).toMatchObject({ conPassed: true, damageDealt: 0 })
  })

  it('毒药 CON 极难检定档位单调且展示阈值正确（A-5）', () => {
    // severity=moderate → 2d10 → mockContext 返回 10；conValue=50 → 极难阈值 10
    const rCrit = rulesHandler.handle('environment_damage', {
      kind: 'poison', severity: 'moderate', conValue: 50, targetIsInvestigator: false,
    }, createMockContext({ rollSequence: [1] }))
    expect(JSON.parse(rCrit.content)).toMatchObject({ requiresConCheck: true, conPassed: true, damageDealt: 0 })

    const rExtreme = rulesHandler.handle('environment_damage', {
      kind: 'poison', severity: 'moderate', conValue: 50, targetIsInvestigator: false,
    }, createMockContext({ rollSequence: [5] }))
    expect(JSON.parse(rExtreme.content)).toMatchObject({ requiresConCheck: true, conPassed: true, damageDealt: 5 })

    // 20 与 30 均高于极难阈值 10，必须全额受伤且文案写 > 10（不再 0 伤或误写 > 50）
    const r20 = rulesHandler.handle('environment_damage', {
      kind: 'poison', severity: 'moderate', conValue: 50, targetIsInvestigator: false,
    }, createMockContext({ rollSequence: [20] }))
    expect(JSON.parse(r20.content)).toMatchObject({ requiresConCheck: true, conPassed: false, damageDealt: 10 })
    expect(r20.displayMessages[0]?.content).toContain('> 10')

    const r30 = rulesHandler.handle('environment_damage', {
      kind: 'poison', severity: 'moderate', conValue: 50, targetIsInvestigator: false,
    }, createMockContext({ rollSequence: [30] }))
    expect(JSON.parse(r30.content)).toMatchObject({ requiresConCheck: true, conPassed: false, damageDealt: 10 })
    expect(r30.displayMessages[0]?.content).toContain('> 10')
  })
})

describe('rulesHandler development_phase', () => {
  it('成长检定：d100 > 当前值则 +1D10，可超 100%', () => {
    const grown: { id: string; v: number }[] = []
    const ctx = createMockContext({
      rollSequence: [80, 7], // 成长检定 80 > 70 → +7
      characterSheet: {
        derived: { mp: 10, mpMax: 10, hp: 10, hpMax: 10, san: 60, sanMax: 60 },
        attributes: { str: 50, con: 50, siz: 50, dex: 50, app: 50, int: 50, pow: 60, edu: 50, luck: 50 },
        skills: {},
        occupationSkillKeys: [],
        personalInterestKeys: [],
        playerName: '',
        occupationId: '',
        occupationName: '',
      },
      onGrowCharacterSkill: (id, v) => { grown.push({ id, v }) },
    })
    const r = rulesHandler.handle('development_phase', {
      growthSkills: [{ name: '侦查', value: 70 }],
    }, ctx)
    const parsed = JSON.parse(r.content)
    expect(parsed.growthResults[0].grew).toBe(true)
    expect(parsed.growthResults[0].gain).toBe(7)
    expect(parsed.growthResults[0].newValue).toBe(77)
    expect(grown[0]).toEqual({ id: '侦查', v: 77 })
  })

  it('技能达 90%+ 奖励 +2D6 SAN', () => {
    let san = 0
    const ctx = createMockContext({
      rollSequence: [99, 6, 4], // 99 > 95 → 成长；+1D10=6；90% 奖励 2D6=4
      characterSheet: {
        derived: { mp: 10, mpMax: 10, hp: 10, hpMax: 10, san: 60, sanMax: 60 },
        attributes: { str: 50, con: 50, siz: 50, dex: 50, app: 50, int: 50, pow: 60, edu: 50, luck: 50 },
        skills: {},
        occupationSkillKeys: [],
        personalInterestKeys: [],
        playerName: '',
        occupationId: '',
        occupationName: '',
      },
      onUpdateSAN: (d) => { san += d },
    })
    const r = rulesHandler.handle('development_phase', {
      growthSkills: [{ name: '格斗', value: 85 }],
    }, ctx)
    const parsed = JSON.parse(r.content)
    expect(parsed.growthResults[0].grew).toBe(true)
    expect(parsed.growthResults[0].newValue).toBe(91)
    expect(parsed.sanReward).toBeGreaterThan(0)
    expect(san).toBeGreaterThan(0)
  })

  it('排除克苏鲁神话与信用评级，不消耗成长骰也不写入技能（A-17）', () => {
    const grown: { id: string; v: number }[] = []
    const ctx = createMockContext({
      rollSequence: [99, 5],
      onGrowCharacterSkill: (id, v) => { grown.push({ id, v }) },
    })
    const r = rulesHandler.handle('development_phase', {
      growthSkills: [
        { name: 'Cthulhu Mythos', value: 10 },
        { name: '克苏鲁神话', value: 10 },
        { name: 'Credit Rating', value: 20 },
        { name: '信用评级', value: 20 },
        { name: '侦查', value: 50 },
      ],
    }, ctx)
    const parsed = JSON.parse(r.content)
    expect(grown).toEqual([{ id: '侦查', v: 55 }])
    expect(parsed.growthResults.slice(0, 4).every((g: { grew: boolean; gain: number }) => !g.grew && g.gain === 0)).toBe(true)
    expect(parsed.growthResults[4]).toMatchObject({ name: '侦查', grew: true, gain: 5, newValue: 55 })
  })

  it('90% 自信心奖励使用真 2D6、仅跨过 90% 时触发一次并按 Max SAN 钳制净变化（A-18）', () => {
    // 1) 未达上限时 2D6 可掷出奇数（3+4=7）
    let san1 = 0
    const rOdd = rulesHandler.handle('development_phase', {
      growthSkills: [{ name: '格斗', value: 85 }],
    }, createMockContext({
      rollSequence: [99, 6, 3, 4],
      characterSheet: {
        derived: { mp: 10, mpMax: 10, hp: 10, hpMax: 10, san: 50, sanMax: 99 },
        cthulhuMythos: 0,
        attributes: { str: 50, con: 50, siz: 50, dex: 50, app: 50, int: 50, pow: 60, edu: 50, luck: 50 },
        skills: {},
        occupationSkillKeys: [],
        personalInterestKeys: [],
        playerName: '',
        occupationId: '',
        occupationName: '',
      },
      onUpdateSAN: (d) => { san1 += d },
    }))
    expect(JSON.parse(rOdd.content).sanReward).toBe(7)
    expect(san1).toBe(7)

    // 2) 受 99 - cthulhuMythos 钳制时，返回与展示均反映净增量
    let san2 = 0
    const rClamped = rulesHandler.handle('development_phase', {
      growthSkills: [{ name: '格斗', value: 85 }],
    }, createMockContext({
      rollSequence: [99, 6, 3, 4], // 原掷 7，但 san=85、mythos=10 → maxSan=89，净增仅 +4
      characterSheet: {
        derived: { mp: 10, mpMax: 10, hp: 10, hpMax: 10, san: 85, sanMax: 99 },
        cthulhuMythos: 10,
        attributes: { str: 50, con: 50, siz: 50, dex: 50, app: 50, int: 50, pow: 60, edu: 50, luck: 50 },
        skills: {},
        occupationSkillKeys: [],
        personalInterestKeys: [],
        playerName: '',
        occupationId: '',
        occupationName: '',
      },
      onUpdateSAN: (d) => { san2 += d },
    }))
    expect(JSON.parse(rClamped.content).sanReward).toBe(4)
    expect(san2).toBe(4)
    expect(rClamped.displayMessages.find((m) => m.content.includes('自信心奖励'))?.content).toContain('SAN +4')

    // 3) 原本已 >= 90% 再次成长不重复奖励 SAN
    let san3 = 0
    const rAlready90 = rulesHandler.handle('development_phase', {
      growthSkills: [{ name: '格斗', value: 90 }],
    }, createMockContext({
      rollSequence: [99, 5, 6, 6],
      onUpdateSAN: (d) => { san3 += d },
    }))
    expect(JSON.parse(rAlready90.content).sanReward).toBe(0)
    expect(san3).toBe(0)
  })
})
