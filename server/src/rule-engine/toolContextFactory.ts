/**
 * 构建 ToolHandlerContext（服务端版）。
 * 迁自 client/src/services/toolContextFactory.ts（Phase A1 规则引擎下沉）。
 * 纯规则引用改为 shared/coc；update* 回调由调用方（会话/房间执行器）注入。
 */
import type { NarrativeToolResolution, ToolHandlerContext } from './types.js'
import type { COCCharacterSheet } from '../../../shared/types/character.js'
import { isMockAiMode } from '../config.js'
import { parseDiceSpec, rollD } from '../../../shared/coc/diceService.js'
import { getSkillName } from '../../../shared/coc/coc7.js'
import {
  resolveSkillCheck as resolveSkillCheckRule,
  SUCCESS_LEVEL_RANK as SUCCESS_LEVEL_RANK_RULE,
  SKILL_CHECK_RESULT_TEXT as SKILL_CHECK_RESULT_TEXT_RULE,
} from '../../../shared/coc/coc7Rules.js'

export interface ToolContextDeps {
  characterSheet: COCCharacterSheet | null
  updateCharacterHP(delta: number): void
  updateCharacterMP(delta: number): void
  updateCharacterSAN(delta: number): void
  updateCharacterLuck(delta: number): void
  updateCharacterPOW(delta: number): void
  addCharacterDailySanLoss(amount: number): void
  resetCharacterDailySanLoss(): void
  updateCharacterInsanityState(
    state: 'normal' | 'temporary' | 'indefinite' | 'permanent',
    phobias?: string[],
    manias?: string[],
  ): void
  setCharacterMajorWound(hasMajorWound: boolean): void
  setCharacterDying(isDying: boolean): void
  growCharacterSkill(skillId: string, newValue: number): void
  increaseCthulhuMythos(gain: number): void
  transitionToScene(sceneName: string): void
  addClue(description: string, clueId?: string): void
  resolveNarrativeToolCall?: (toolName: string, args: Record<string, unknown>) => NarrativeToolResolution
  endGame(ending: { outcome: string; title: string; summary: string; epilogueOptions?: string[]; keyFacts?: string[]; keyTurnIds?: string[] }): void
  generateId(): string
}

function drawD(sides: number): number {
  if (isMockAiMode()) return Math.max(1, Math.min(sides, Math.ceil(sides / 4)))
  return rollD(sides)
}

function parseDiceExpr(expr: string): number {
  const s = String(expr).trim()
  const spec = parseDiceSpec(s)
  if (spec) {
    let total = 0
    for (let i = 0; i < spec.count; i++) total += drawD(spec.sides)
    return Math.max(0, total + spec.modifier)
  }
  return Math.max(0, Math.floor(Number(s)) || 0)
}

function rollDamageBonus(db: string): number {
  const s = String(db ?? '0').trim().toUpperCase()
  if (s === '' || s === '0') return 0
  const neg = s.match(/^-(\d+)$/)
  if (neg) return -Math.min(2, parseInt(neg[1]!, 10))
  const plus = s.match(/^\+(\d+)?D(\d+)$/)
  if (plus) return parseDiceExpr((plus[1] || '1') + 'd' + plus[2])
  return 0
}

function d100Value(tens: number, ones: number): number {
  return tens === 0 && ones === 0 ? 100 : tens * 10 + ones
}

function rollD100WithModifiers(bonusDice: number, penaltyDice: number): number {
  const base = drawD(100)
  const net = Math.max(-2, Math.min(2, (bonusDice || 0) - (penaltyDice || 0)))
  if (net === 0) return base
  const ones = base === 100 ? 0 : base % 10
  if (net > 0) {
    let best = base
    for (let i = 0; i < net; i++) {
      const r = drawD(10)
      const t = r === 10 ? 0 : r
      const candidate = d100Value(t, ones)
      if (candidate < best) best = candidate
    }
    return best
  } else {
    let worst = base
    for (let i = 0; i < -net; i++) {
      const r = drawD(10)
      const t = r === 10 ? 0 : r
      const candidate = d100Value(t, ones)
      if (candidate > worst) worst = candidate
    }
    return worst
  }
}

export function buildToolContext(deps: ToolContextDeps): ToolHandlerContext {
  const resolveSkillCheck = resolveSkillCheckRule
  const SUCCESS_LEVEL_RANK = SUCCESS_LEVEL_RANK_RULE
  const SKILL_CHECK_RESULT_TEXT = SKILL_CHECK_RESULT_TEXT_RULE

  return {
    characterSheet: deps.characterSheet,
    getSkillName,
    rollD: drawD,
    parseDiceExpr,
    rollD100WithModifiers,
    rollDamageBonus,
    resolveSkillCheck,
    SUCCESS_LEVEL_RANK,
    SKILL_CHECK_RESULT_TEXT,
    updateCharacterHP: deps.updateCharacterHP,
    updateCharacterMP: deps.updateCharacterMP,
    updateCharacterSAN: deps.updateCharacterSAN,
    updateCharacterLuck: deps.updateCharacterLuck,
    updateCharacterPOW: deps.updateCharacterPOW,
    addCharacterDailySanLoss: deps.addCharacterDailySanLoss,
    resetCharacterDailySanLoss: deps.resetCharacterDailySanLoss,
    updateCharacterInsanityState: deps.updateCharacterInsanityState,
    setCharacterMajorWound: deps.setCharacterMajorWound,
    setCharacterDying: deps.setCharacterDying,
    growCharacterSkill: deps.growCharacterSkill,
    increaseCthulhuMythos: deps.increaseCthulhuMythos,
    transitionToScene: deps.transitionToScene,
    addClue: deps.addClue,
    resolveNarrativeToolCall: deps.resolveNarrativeToolCall,
    endGame: deps.endGame,
    generateId: deps.generateId,
  }
}
