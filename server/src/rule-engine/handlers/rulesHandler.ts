/**
 * rulesHandler — COC 7th 规则补充工具（规则书对照新增）：
 *  inspiration_check / cast_spell / read_tome / chase_turn / environment_damage / development_phase
 * 全部为可选新增能力：不改变既有 18 工具的调用语义。
 */
import type { ToolHandler, ToolHandlerContext, ToolHandlerResult } from '../types.js'

const TOOL_NAMES = ['inspiration_check', 'cast_spell', 'read_tome', 'chase_turn', 'environment_damage', 'development_phase'] as const

const NON_GROWABLE_SKILLS = new Set([
  'cthulhu mythos',
  'cthulhu_mythos',
  '克苏鲁神话',
  'credit rating',
  'credit_rating',
  '信用评级',
  '信誉',
])

function finiteNonNegInt(value: unknown, fallback = 0): number {
  const n = Number(value)
  return Number.isFinite(n) ? Math.max(0, Math.floor(n)) : fallback
}

/** 表Ⅲ 环境伤害（规则书 7220-7259）：kind × severity → dice expr。 */
const ENV_DAMAGE: Record<string, Record<string, string>> = {
  fall: { mild: '1d3', moderate: '1d6', severe: '1d10', lethal: '2d10', terminal: '4d10', gory: '8d10' },
  fire: { mild: '1d3', moderate: '1d6', severe: '1d10', lethal: '2d10', terminal: '4d10', gory: '8d10' },
  drowning: { mild: '1d3', moderate: '1d6', severe: '1d10', lethal: '2d10', terminal: '4d10', gory: '8d10' },
  poison: { mild: '1d10', moderate: '2d10', severe: '4d10', lethal: '4d10', terminal: '4d10', gory: '4d10' },
}

function handleInspirationCheck(args: Record<string, unknown>, ctx: ToolHandlerContext): ToolHandlerResult {
  const skillValue = Math.max(0, Math.floor(Number(args.skillValue ?? 50)))
  const difficulty = String(args.difficulty ?? 'regular')
  const clue = String(args.clueDescription ?? '')
  const setback = String(args.setback ?? '')
  const roll = ctx.rollD(100)
  const { threshold, passed } = ctx.resolveSkillCheck(roll, skillValue, difficulty)
  const outcomeText = passed ? '成功' : '失败'
  const displayMessages: ToolHandlerResult['displayMessages'] = [
    {
      id: ctx.generateId(),
      timestamp: Date.now(),
      role: 'system',
      type: 'dice',
      content: `灵感检定 d100: ${roll} / 目标≤${threshold} → ${outcomeText}（无论成败线索都会给出）`,
      result: { roll, target: threshold, outcome: outcomeText },
    },
  ]
  return {
    content: JSON.stringify({
      roll,
      threshold,
      passed,
      clueGiven: clue,
      setback: passed ? '' : setback,
      note: passed ? '线索以迂回方式融入叙事' : '千钧一发：最差局面 + 破局线索同时给出',
    }),
    displayMessages,
  }
}

function handleCastSpell(args: Record<string, unknown>, ctx: ToolHandlerContext): ToolHandlerResult {
  const spellName = String(args.spellName ?? '未知法术')
  const costMp = finiteNonNegInt(args.costMp, 0)
  const costSan = finiteNonNegInt(args.costSan, 0)
  const costPow = finiteNonNegInt(args.costPow, 0)
  const powValue = finiteNonNegInt(args.powValue, 50)
  const firstCast = !!args.firstCast
  const push = !!args.push
  const c = ctx.characterSheet
  const mp = Math.max(0, c?.derived?.mp ?? 0)
  const hp = Math.max(0, c?.derived?.hp ?? 0)
  const currentPow =
    typeof c?.attributes?.pow === 'number' && Number.isFinite(c.attributes.pow)
      ? Math.max(0, c.attributes.pow)
      : null

  // 1) MP 扣除，不足部分 1:1 溢出到 HP（规则书 9.4）
  let mpOverflow = Math.max(0, costMp - mp)
  let mpPaid = Math.min(costMp, mp)
  if (mpPaid > 0) ctx.updateCharacterMP(-mpPaid)
  let hpDamage = 0
  if (mpOverflow > 0) {
    hpDamage = Math.min(hp, mpOverflow)
    if (hpDamage > 0) ctx.updateCharacterHP(-hpDamage)
  }
  // 2) SAN 消耗
  let totalSanLost = 0
  if (costSan > 0) {
    totalSanLost += costSan
    ctx.updateCharacterSAN(-costSan)
    ctx.addCharacterDailySanLoss(costSan)
  }
  // 3) POW 消耗（可选）
  let powPaid = 0
  if (costPow > 0) {
    powPaid = currentPow === null ? costPow : Math.min(costPow, currentPow)
    if (powPaid > 0) ctx.updateCharacterPOW(-powPaid)
  }
  // 4) 首次施放：困难 POW 检定（规则书 9.3）
  let castResult = 'success'
  let checkDetail = ''
  if (firstCast) {
    const roll = ctx.rollD(100)
    const { threshold: powThreshold, passed } = ctx.resolveSkillCheck(roll, powValue, 'hard')
    if (passed) {
      castResult = 'success'
      checkDetail = `困难 POW 检定 d100:${roll} ≤ ${powThreshold} 成功`
    } else if (push) {
      // 孤注一掷失败：法术必然生效，总消耗为 1D6×（基础 1× 已扣，补扣额外 (N-1)×）
      const backlashMultiplier = ctx.rollD(6)
      const extraMultiplier = Math.max(0, backlashMultiplier - 1)
      const extraSan = costSan * extraMultiplier
      const extraMp = costMp * extraMultiplier
      const extraPow = costPow * extraMultiplier
      if (extraSan > 0) {
        totalSanLost += extraSan
        ctx.updateCharacterSAN(-extraSan)
        ctx.addCharacterDailySanLoss(extraSan)
      }
      const remainingMpTracked = Math.max(0, mp - mpPaid)
      const remainingMp =
        typeof c?.derived?.mp === 'number' && Number.isFinite(c.derived.mp)
          ? Math.min(remainingMpTracked, Math.max(0, c.derived.mp))
          : remainingMpTracked
      const extraMpPaid = Math.min(extraMp, remainingMp)
      const extraOverflow = Math.max(0, extraMp - remainingMp)
      if (extraMpPaid > 0) {
        ctx.updateCharacterMP(-extraMpPaid)
        mpPaid += extraMpPaid
      }
      if (extraOverflow > 0) {
        mpOverflow += extraOverflow
        const extraHpDamage = Math.min(Math.max(0, hp - hpDamage), extraOverflow)
        if (extraHpDamage > 0) {
          ctx.updateCharacterHP(-extraHpDamage)
          hpDamage += extraHpDamage
        }
      }
      let extraPowPaid = 0
      if (extraPow > 0) {
        const remainingPow = currentPow === null ? extraPow : Math.max(0, currentPow - powPaid)
        extraPowPaid = Math.min(extraPow, remainingPow)
        if (extraPowPaid > 0) {
          ctx.updateCharacterPOW(-extraPowPaid)
          powPaid += extraPowPaid
        }
      }
      castResult = 'success_with_backlash'
      checkDetail = `孤注一掷失败：法术仍生效，但反噬 ${backlashMultiplier}× 消耗（额外 SAN -${extraSan}，额外 MP -${extraMpPaid}，HP 溢出 -${extraOverflow}${extraPowPaid > 0 ? `，额外 POW -${extraPowPaid}` : ''}）`
    } else {
      castResult = 'failed_first_cast'
      checkDetail = `困难 POW 检定 d100:${roll} > ${powThreshold} 失败（可孤注一掷：法术必然生效但 1D6× 反噬）`
    }
  }
  const displayMessages: ToolHandlerResult['displayMessages'] = [
    {
      id: ctx.generateId(),
      timestamp: Date.now(),
      role: 'system',
      content: `施法「${spellName}」: MP -${mpPaid}${hpDamage > 0 ? `，HP -${hpDamage}（MP 溢出）` : ''}${totalSanLost > 0 ? `，SAN -${totalSanLost}` : ''}${powPaid > 0 ? `，POW -${powPaid}` : ''}${checkDetail ? `；${checkDetail}` : ''}`,
    },
  ]
  return {
    content: JSON.stringify({
      spellName,
      mpPaid,
      mpOverflow,
      hpDamage,
      sanLost: totalSanLost,
      powPaid,
      castResult,
      checkDetail,
    }),
    displayMessages,
  }
}

function handleReadTome(args: Record<string, unknown>, ctx: ToolHandlerContext): ToolHandlerResult {
  const tomeId = String(args.tomeId ?? '未知典籍')
  const mode = String(args.mode ?? 'browse') as 'browse' | 'study' | 'consult'
  const mythosCurrent = Math.max(0, Math.min(99, Math.floor(Number(args.mythosCurrent ?? 0))))
  const mythosGain = Math.max(0, Math.floor(Number(args.mythosGain ?? 0)))
  const sanLossExpr = String(args.sanLossExpr ?? '0')
  const languageSkill = Math.max(0, Math.floor(Number(args.languageSkill ?? 50)))

  let mythosGained = 0
  let sanLost = 0
  let consultFound = false
  let languagePassed: boolean | null = null
  const displayMessages: ToolHandlerResult['displayMessages'] = []

  if (mode === 'browse') {
    // 泛读：语言检定（KP 可自动成功）→ CMI 增长 + 自动 SAN 损失（无理智检定）
    const langRoll = ctx.rollD(100)
    languagePassed = ctx.resolveSkillCheck(langRoll, languageSkill, 'regular').passed
    if (languagePassed) {
      mythosGained = mythosGain
      sanLost = ctx.parseDiceExpr(sanLossExpr)
      if (mythosGained > 0) ctx.increaseCthulhuMythos(mythosGained)
      if (sanLost > 0) {
        ctx.updateCharacterSAN(-sanLost)
        ctx.addCharacterDailySanLoss(sanLost)
      }
      displayMessages.push({
        id: ctx.generateId(),
        timestamp: Date.now(),
        role: 'system',
        content: `泛读「${tomeId}」: 语言检定 d100:${langRoll} ≤ ${languageSkill} 成功 → 克苏鲁神话 +${mythosGained}，SAN -${sanLost}（自动，无理智检定）`,
      })
    } else {
      displayMessages.push({
        id: ctx.generateId(),
        timestamp: Date.now(),
        role: 'system',
        content: `泛读「${tomeId}」: 语言检定 d100:${langRoll} > ${languageSkill} 失败，未能读懂（可孤注一掷）`,
      })
    }
  } else if (mode === 'study') {
    // 精读：比较 mythos 与 MR（此处 mythosGain 视为 CMF 全额；已达 MR 只得 CMI）
    const cmf = mythosGain
    const cmi = Math.floor(cmf / 2)
    const mr = Math.min(99, finiteNonNegInt(args.mythosRating, 50))
    const belowMr = mythosCurrent < mr
    mythosGained = belowMr ? cmf : cmi
    sanLost = ctx.parseDiceExpr(sanLossExpr)
    if (mythosGained > 0) ctx.increaseCthulhuMythos(mythosGained)
    if (sanLost > 0) {
      ctx.updateCharacterSAN(-sanLost)
      ctx.addCharacterDailySanLoss(sanLost)
    }
    displayMessages.push({
      id: ctx.generateId(),
      timestamp: Date.now(),
      role: 'system',
      content: `精读「${tomeId}」: ${belowMr ? `神话值 < MR(${mr})，得 CMF 全额` : `神话值 ≥ MR(${mr})，只得 CMI`} → 克苏鲁神话 +${mythosGained}，SAN -${sanLost}，所用语言技能获得成长标记`,
    })
  } else {
    // 查资料：1D100 ≤ MR 找到目标神话知识
    const mr = mythosCurrent
    const roll = ctx.rollD(100)
    consultFound = roll <= mr
    displayMessages.push({
      id: ctx.generateId(),
      timestamp: Date.now(),
      role: 'system',
      content: `查资料「${tomeId}」: d100:${roll} ${consultFound ? '≤' : '>'} ${mr} → ${consultFound ? '找到目标神话知识' : '一无所获'}`,
    })
  }

  return {
    content: JSON.stringify({ tomeId, mode, mythosGained, sanLost, consultFound, languagePassed }),
    displayMessages,
  }
}

function handleChaseTurn(args: Record<string, unknown>, ctx: ToolHandlerContext): ToolHandlerResult {
  const participants = Array.isArray(args.participants) ? (args.participants as { name: string; mov: number; dex: number; actionPoints: number; location: number }[]) : []
  const map = Array.isArray(args.map) ? (args.map as { id: number; hazard?: { skill: string; damageExpr: string; difficulty: string }; obstacle?: { durability: number } }[]) : []
  const actions = Array.isArray(args.actions) ? (args.actions as { name: string; action: string; targetLocation?: number; skillName?: string; skillValue?: number; difficulty?: string }[]) : []
  const speedChecksDone = !!args.speedChecksDone

  const displayMessages: ToolHandlerResult['displayMessages'] = []
  const results: { name: string; action: string; outcome: string; damageTaken?: number; actionPointsLost?: number; newLocation?: number }[] = []
  const orderedParticipants = [...participants].sort((a, b) => (b.dex ?? 0) - (a.dex ?? 0))

  for (const p of orderedParticipants) {
    const pActions = actions.filter((a) => a.name === p.name)
    const initialAp = Number.isFinite(p.actionPoints) ? Math.max(0, Math.floor(p.actionPoints)) : 0
    let ap = initialAp
    let currentLoc = Number.isFinite(p.location) ? Math.floor(p.location) : 0
    for (const a of pActions) {
      if (ap <= 0) {
        results.push({ name: p.name, action: a.action, outcome: '行动点不足，无法行动' })
        continue
      }
      if (a.action === 'move') {
        const rawTarget = a.targetLocation !== undefined ? Number(a.targetLocation) : currentLoc + 1
        const target = Number.isFinite(rawTarget) ? Math.floor(rawTarget) : currentLoc + 1
        const distance = Math.abs(target - currentLoc)
        if (distance === 0) {
          results.push({ name: p.name, action: a.action, outcome: `停留在地点 ${target}`, newLocation: currentLoc })
          continue
        }
        if (distance > ap) {
          results.push({
            name: p.name,
            action: a.action,
            outcome: `行动点不足，无法移动 ${distance} 格（剩余 ${ap} 行动点）`,
            newLocation: currentLoc,
          })
          continue
        }
        // 险境/障碍判定
        const loc = map.find((l) => l.id === target)
        ap -= distance
        let outcome = `移动到地点 ${target}`
        if (loc?.hazard) {
          const roll = ctx.rollD(100)
          const { passed } = ctx.resolveSkillCheck(roll, a.skillValue ?? 50, loc.hazard.difficulty ?? 'regular')
          if (passed) {
            outcome = `越过险境，移动到地点 ${target}`
          } else {
            const dmg = ctx.parseDiceExpr(loc.hazard.damageExpr ?? '1d6')
            const apLoss = ctx.rollD(3)
            ap = Math.max(0, ap - apLoss)
            currentLoc = target
            outcome = `险境失败：受到 ${dmg} 点伤害，行动点 -${apLoss}`
            results.push({ name: p.name, action: a.action, outcome, damageTaken: dmg, actionPointsLost: apLoss, newLocation: currentLoc })
            continue
          }
        } else if (loc?.obstacle) {
          const roll = ctx.rollD(100)
          const { passed } = ctx.resolveSkillCheck(roll, a.skillValue ?? 50, 'regular')
          if (!passed) {
            outcome = `障碍阻挡，无法通过地点 ${target}`
            results.push({ name: p.name, action: a.action, outcome, newLocation: currentLoc })
            continue
          }
          outcome = `破坏/绕过障碍（耐久 ${loc.obstacle.durability}），移动到地点 ${target}`
        }
        currentLoc = target
        results.push({ name: p.name, action: a.action, outcome, newLocation: currentLoc })
      } else if (a.action === 'attack') {
        ap -= 1
        results.push({ name: p.name, action: a.action, outcome: '同地点攻击（使用战斗工具链结算）' })
      } else {
        ap -= 1
        results.push({ name: p.name, action: a.action, outcome: '其他行动（施法/撬锁等）' })
      }
    }
    const apSpent = initialAp - ap
    if (apSpent > 0) {
      displayMessages.push({
        id: ctx.generateId(),
        timestamp: Date.now(),
        role: 'system',
        content: `追逐: ${p.name} 本轮消耗 ${apSpent} 行动点，剩余 ${ap}`,
      })
    }
  }

  return {
    content: JSON.stringify({
      speedChecksDone,
      roundComplete: true,
      results,
      note: speedChecksDone ? '' : '开场速度检定（CON/驾驶，极难+MOV，失败-MOV，追逐者初始落后 2 地点）尚未完成，请先处理',
    }),
    displayMessages,
  }
}

function handleEnvironmentDamage(args: Record<string, unknown>, ctx: ToolHandlerContext): ToolHandlerResult {
  const kind = String(args.kind ?? 'fall') as 'fall' | 'fire' | 'drowning' | 'poison'
  const severity = String(args.severity ?? 'moderate')
  const conValue = Math.max(0, Math.min(99, Math.floor(Number(args.conValue ?? 50))))
  const targetIsInvestigator = !!args.targetIsInvestigator

  const expr = ENV_DAMAGE[kind]?.[severity] ?? '1d6'
  let damageDealt = 0
  let requiresConCheck = false
  let conPassed: boolean | null = null
  const displayMessages: ToolHandlerResult['displayMessages'] = []

  if (kind === 'drowning') {
    // 窒息/溺水：每轮 CON 检定，失败受伤害（规则书 7252-7257）
    requiresConCheck = true
    const conRoll = ctx.rollD(100)
    conPassed = ctx.resolveSkillCheck(conRoll, conValue, 'regular').passed
    if (!conPassed) {
      damageDealt = ctx.parseDiceExpr(expr)
      displayMessages.push({
        id: ctx.generateId(),
        timestamp: Date.now(),
        role: 'system',
        type: 'dice',
        content: `溺水: CON 检定 d100:${conRoll} > ${conValue} 失败 → 受到 ${damageDealt} 点伤害`,
      })
    } else {
      displayMessages.push({
        id: ctx.generateId(),
        timestamp: Date.now(),
        role: 'system',
        type: 'dice',
        content: `溺水: CON 检定 d100:${conRoll} ≤ ${conValue} 成功，本轮无恙`,
      })
    }
  } else if (kind === 'poison') {
    // 毒药：CON 极难成功伤害减半，大成功豁免，其余全额受伤（规则书 7257-7260）
    requiresConCheck = true
    const conRoll = ctx.rollD(100)
    const { threshold: extremeThreshold, result, passed } = ctx.resolveSkillCheck(conRoll, conValue, 'extreme')
    if (result === 'critical_success') {
      conPassed = true
      displayMessages.push({
        id: ctx.generateId(),
        timestamp: Date.now(),
        role: 'system',
        type: 'dice',
        content: `毒药: CON 极难检定 d100:${conRoll} 大成功 → 完全豁免`,
      })
    } else if (passed) {
      conPassed = true
      damageDealt = Math.ceil(ctx.parseDiceExpr(expr) / 2)
      displayMessages.push({
        id: ctx.generateId(),
        timestamp: Date.now(),
        role: 'system',
        type: 'dice',
        content: `毒药: CON 极难检定 d100:${conRoll} ≤ ${extremeThreshold} 极难成功 → 伤害减半 ${damageDealt}`,
      })
    } else {
      conPassed = false
      damageDealt = ctx.parseDiceExpr(expr)
      displayMessages.push({
        id: ctx.generateId(),
        timestamp: Date.now(),
        role: 'system',
        type: 'dice',
        content: `毒药: CON 极难检定 d100:${conRoll} > ${extremeThreshold} 失败 → 受到 ${damageDealt} 点伤害`,
      })
    }
  } else {
    // fall/fire：直接按表Ⅲ 伤害
    damageDealt = ctx.parseDiceExpr(expr)
    displayMessages.push({
      id: ctx.generateId(),
      timestamp: Date.now(),
      role: 'system',
      type: 'dice',
      content: `${kind === 'fall' ? '坠落' : '火焰'}伤害(${severity}) → ${damageDealt} 点`,
    })
  }

  if (targetIsInvestigator && damageDealt > 0) {
    ctx.updateCharacterHP(-damageDealt)
  }

  return {
    content: JSON.stringify({ kind, severity, damageDealt, requiresConCheck, conPassed }),
    displayMessages,
  }
}

function handleDevelopmentPhase(args: Record<string, unknown>, ctx: ToolHandlerContext): ToolHandlerResult {
  const growthSkills = Array.isArray(args.growthSkills) ? (args.growthSkills as { name: string; value: number }[]) : []
  const mythosGain = finiteNonNegInt(args.cthulhuMythosGain, 0)

  const growthResults: { name: string; roll: number; grew: boolean; gain: number; newValue: number; skipped?: boolean }[] = []
  let rawSanReward = 0
  const displayMessages: ToolHandlerResult['displayMessages'] = []

  for (const s of growthSkills) {
    const skillName = String(s.name ?? '')
    const currentValue = finiteNonNegInt(s.value, 0)
    if (NON_GROWABLE_SKILLS.has(skillName.trim().toLowerCase())) {
      growthResults.push({ name: skillName, roll: 0, grew: false, gain: 0, newValue: currentValue, skipped: true })
      displayMessages.push({
        id: ctx.generateId(),
        timestamp: Date.now(),
        role: 'system',
        content: `幕间成长「${skillName}」: 该技能不可通过幕间成长提升，已跳过`,
      })
      continue
    }
    const roll = ctx.rollD(100)
    const grew = roll > currentValue || roll > 95
    const gain = grew ? ctx.rollD(10) : 0
    const newValue = currentValue + gain
    if (grew) ctx.growCharacterSkill(skillName, newValue)
    growthResults.push({ name: skillName, roll, grew, gain, newValue })
    if (grew && currentValue < 90 && newValue >= 90) {
      rawSanReward += ctx.rollD(6) + ctx.rollD(6)
    }
    displayMessages.push({
      id: ctx.generateId(),
      timestamp: Date.now(),
      role: 'system',
      content: `幕间成长「${skillName}」: d100:${roll} ${grew ? `> ${currentValue} → +${gain}（现 ${newValue}%）` : '未成长'}`,
    })
  }

  const sheet = ctx.characterSheet
  const mythosBefore =
    typeof sheet?.cthulhuMythos === 'number' && Number.isFinite(sheet.cthulhuMythos)
      ? Math.max(0, sheet.cthulhuMythos)
      : 0

  if (mythosGain > 0) {
    ctx.increaseCthulhuMythos(mythosGain)
    displayMessages.push({
      id: ctx.generateId(),
      timestamp: Date.now(),
      role: 'system',
      content: `克苏鲁神话 +${mythosGain}`,
    })
  }

  let sanReward = 0
  if (rawSanReward > 0) {
    const mythosAfter =
      typeof sheet?.cthulhuMythos === 'number' && Number.isFinite(sheet.cthulhuMythos)
        ? Math.max(0, sheet.cthulhuMythos)
        : mythosBefore
    const effectiveMythos = Math.max(0, Math.min(99, Math.max(mythosAfter, mythosBefore + mythosGain)))
    const maxByMythos = 99 - effectiveMythos
    if (sheet?.derived && typeof sheet.derived.san === 'number' && Number.isFinite(sheet.derived.san)) {
      const currentSan = Math.max(0, sheet.derived.san)
      const targetSan = Math.min(currentSan + rawSanReward, maxByMythos)
      sanReward = Math.max(0, targetSan - currentSan)
    } else {
      sanReward = rawSanReward
    }
    if (sanReward > 0) ctx.updateCharacterSAN(sanReward)
    displayMessages.push({
      id: ctx.generateId(),
      timestamp: Date.now(),
      role: 'system',
      content: `技能达 90%+ 自信心奖励: SAN +${sanReward}${sanReward < rawSanReward ? `（原掷 ${rawSanReward}，受最大理智上限 ${maxByMythos} 钳制）` : ''}`,
    })
  }

  return {
    content: JSON.stringify({
      growthResults,
      cthulhuMythosGained: mythosGain,
      sanReward,
      marksCleared: true,
      note: '克苏鲁神话与信用评级不获得成长标记；不定性疯狂可在此阶段恢复（KP 裁定）',
    }),
    displayMessages,
  }
}

export const rulesHandler: ToolHandler = {
  toolNames: [...TOOL_NAMES],
  handle(toolName: string, args: Record<string, unknown>, context: ToolHandlerContext): ToolHandlerResult {
    if (toolName === 'inspiration_check') return handleInspirationCheck(args, context)
    if (toolName === 'cast_spell') return handleCastSpell(args, context)
    if (toolName === 'read_tome') return handleReadTome(args, context)
    if (toolName === 'chase_turn') return handleChaseTurn(args, context)
    if (toolName === 'environment_damage') return handleEnvironmentDamage(args, context)
    if (toolName === 'development_phase') return handleDevelopmentPhase(args, context)
    return { content: 'error: unknown tool', displayMessages: [] }
  },
}
