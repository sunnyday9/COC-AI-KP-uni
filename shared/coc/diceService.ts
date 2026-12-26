/** 通用骰子原语：rollD(sides) —— rule-engine 唯一依赖的随机源（COC 判定真源在 coc7Rules.ts） */

export interface DiceSpec {
  count: number
  sides: number
  modifier: number
}

export function rollD(sides: number): number {
  return Math.floor(Math.random() * sides) + 1
}

export function parseDiceSpec(expr: string): DiceSpec | null {
  const match = String(expr).trim().match(/^(\d+)?d(\d+)\s*([+-]\s*\d+)?$/i)
  if (!match) return null
  const count = Math.max(1, Math.min(10, parseInt(match[1] || '1', 10)))
  const sides = Math.max(1, Math.min(100, parseInt(match[2]!, 10)))
  const modifier = match[3] ? parseInt(match[3].replace(/\s+/g, ''), 10) : 0
  return { count, sides, modifier }
}

/** Max possible total of a dice expression like "2d6" → 12 or "1d10+2" → 12. */
export function maxDiceTotal(expr: string): number {
  const s = String(expr).trim()
  const spec = parseDiceSpec(s)
  if (spec) return Math.max(0, spec.count * spec.sides + spec.modifier)
  return Math.max(0, Math.floor(Number(s)) || 0)
}
