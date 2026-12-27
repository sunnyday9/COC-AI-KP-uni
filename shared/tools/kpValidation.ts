const target = /目标(?:值\s*(?:[:：=≤]\s*)?|≤\s*)\d+\b/
const outcome = /→\s*(?:大?成功|大?失败|极难成功|困难成功)(?=$|[\s，。！？；,.!?;*）)])/
const statChange = /\b(?:HP|MP|SAN)\s*(?:下降|降低?|变[成化]?|减少?|损失?|失去|消耗?|耗费?|低|[至为到])[至到为掉]?了?[:：=]?\s*/
const statValue = /\d+(?:d\d+)?\b(?:\s*\/\s*\d+(?:d\d+)?\b)?(?:\s*点)?/

export const TEXT_SIMULATION_PATTERNS: RegExp[] = [
  /(?:(?:投骰(?:结果)?|伤害)[:：]?\s*)?\b(?:\d*d\d+\s*[:=：]\s*|d100[ \t]+)\d+\b/i,
  /投骰(?:结果)?\s*[:：=]\s*\d+\b/,
  new RegExp(statChange.source + statValue.source, 'i'),
  /(?:损失|消耗|失去)\s*\d+\s*(?:点\s*)?\b(?:HP|MP|SAN)\b/i,
  /受到\s*\d+\s*点[ \tA-Za-z()（）\u4e00-\u9fff]{0,24}?伤害[，,]?/,
  /伤害\s*\d+d\d+\b(?:[ \t]*[+-][ \t]*\d+\b)?/i,
  target,
]

const simulation = new RegExp(TEXT_SIMULATION_PATTERNS.map(pattern => pattern.source).join('|'), 'i')
const rawSpans = new RegExp(simulation.source, 'gi')
const rollSuffix = new RegExp('^(?:[ \\t]*/[ \\t]*' + target.source + ')?(?:[ \\t]*' + outcome.source + ')?')
const wrapped = /\*\*([^*]+)\*\*|（([^（）]+)）|\(([^()]+)\)/
const spans = new RegExp(wrapped.source + '|' + simulation.source, 'gi')

export function hasTextSimulation(text: string | null | undefined): boolean {
  return !!text && simulation.test(text)
}

function stripSimulation(text: string, unwrap = true): string {
  let cleaned = ''
  let start = 0
  for (const match of text.matchAll(unwrap ? spans : rawSpans)) {
    if (match.index < start) continue
    const [span, bold, wide, narrow] = match
    const body = unwrap ? (bold ?? wide ?? narrow) : undefined
    if (body && !hasTextSimulation(body)) continue
    cleaned += text.slice(start, match.index)
    start = match.index + span.length
    if (body) {
      const rest = stripAll(body)
      const heading = /^(?:检定|伤害结算)[:：]?$/.test(rest) ||
        (/^[A-Z\u4e00-\u9fff]{1,5}检定[:：]?$/.test(rest) && (target.test(body) || outcome.test(body)))
      if (rest && !(heading && body.trimStart().startsWith(rest))) {
        cleaned += span.replace(body, () => rest)
        continue
      }
    } else if (cleaned.endsWith('（') && span.split('）').length > span.split('（').length) {
      cleaned = cleaned.slice(0, -1)
    } else if (cleaned.endsWith('(') && span.split(')').length > span.split('(').length) {
      cleaned = cleaned.slice(0, -1)
    }
    start += text.slice(start).match(rollSuffix)?.[0].length ?? 0
    const punctuation = text.slice(start).match(/^[ \t]*[，。！？；,.!?;]/)
    if (!punctuation) continue
    if (!cleaned.trim() || /[。！？.!?]\s*$/.test(cleaned)) start += punctuation[0].length
    else cleaned = cleaned.replace(/[，,]?[ \t]*$/, '')
  }
  return (cleaned + text.slice(start)).trim()
}

function stripAll(text: string): string {
  let current = text
  while (hasTextSimulation(current)) {
    let next = stripSimulation(current, true)
    if (next.length >= current.length) next = stripSimulation(current, false)
    if (next.length >= current.length || !next) return next
    current = next
  }
  return current
}

export function cleanTextSimulation(text: string | null | undefined): string {
  if (!text || !hasTextSimulation(text)) return text ?? ''
  return stripAll(text).replace(/\n{3,}/g, '\n\n') || '…'
}

/**
 * 单向等价：调用了 key 工具即隐含满足了全部 value 工具。
 * e.g. melee_attack 内部完成 skill_check + roll_dice + adjust_hp。
 * 反向不成立——调了 skill_check+roll_dice+adjust_hp 不算满足 melee_attack。
 */
export const TOOL_EQUIVALENTS: Record<string, string[]> = {
  'melee_attack': ['skill_check', 'roll_dice', 'adjust_hp'],
  'ranged_attack': ['skill_check', 'roll_dice', 'adjust_hp'],
}

/** requiredTools 满足判定：调用名按等价表展开后，required 逐一在场。 */
export function coversRequiredTools(calledNames: string[], required: string[]): { missing: string[] } {
  const expandedNames = calledNames.slice()
  for (let e = 0; e < calledNames.length; e++) {
    const equiv = TOOL_EQUIVALENTS[calledNames[e]]
    if (equiv) {
      for (let q = 0; q < equiv.length; q++) {
        if (expandedNames.indexOf(equiv[q]) < 0) expandedNames.push(equiv[q])
      }
    }
  }
  const missing: string[] = []
  for (let j = 0; j < required.length; j++) {
    if (expandedNames.indexOf(required[j]) < 0) {
      missing.push(required[j])
    }
  }
  return { missing }
}
