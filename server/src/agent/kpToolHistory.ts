import type { KpMessage } from './kpGraph.js'
import { classifyIntentByRules, COMBAT_SKILLS } from './kpIntent.js'

export type ResolveTarget = (name: string, args: Record<string, unknown>) => string | null
export type ReadSanity = (id: string) => { sanAfter: number; dailySanLoss: number; intValue: number } | undefined
export type InsanityCheck = { characterId?: string; sanLost: number; intValue?: number }

export function parseToolResultContent(content: string | null | undefined): Record<string, unknown> | null {
  const s = String(content ?? '').trim()
  const jsonStart = s.indexOf('{')
  if (jsonStart < 0) return null
  try {
    const v = JSON.parse(s.slice(jsonStart))
    return v && typeof v === 'object' && !Array.isArray(v) ? v : null
  } catch {
    return null
  }
}

export function isToolError(content: string): boolean {
  const trimmed = content.trimStart()
  if (trimmed.startsWith('error:')) return true
  const firstLine = trimmed.split('\n', 1)[0]
  if (firstLine.startsWith('【结果摘要】') && /(?:^】|；)error:/.test(firstLine.slice('【结果摘要】'.length - 1))) return true
  const data = parseToolResultContent(content)
  return typeof data?.error === 'string' && data.error.trim().length > 0
}

export function* toolBatches(messages: KpMessage[]) {
  for (let i = 0; i < messages.length; i++) {
    const assistant = messages[i]
    if (assistant.role !== 'assistant' || !assistant.tool_calls?.length) continue
    const calls = new Map(assistant.tool_calls.map(c => [c.id, c.function]))
    const results = []
    while (messages[i + 1]?.role === 'tool') {
      const { tool_call_id: id, content } = messages[++i]
      const fn = id && calls.get(id)
      if (!fn || !fn.name || isToolError(content)) continue
      calls.delete(id)
      results.push({ id, name: fn.name, args: fn.arguments, content })
    }
    yield { results, last: i === messages.length - 1 }
  }
}

export function parseObjectArgs(args: unknown): Record<string, unknown> | null {
  try {
    const parsed: unknown = typeof args === 'string' ? JSON.parse(args) : args ?? {}
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? (parsed as Record<string, unknown>) : null
  } catch {
    return null
  }
}

export function combatFollowUps(messages: KpMessage[]): string[] {
  let user = messages.length - 1
  while (user >= 0 && messages[user].role !== 'user') user--
  const userCombat = user >= 0 && classifyIntentByRules(messages[user].content) === 'combat'
  let previousHit = false
  for (const { results, last } of toolBatches(messages.slice(user + 1))) {
    const hasIntegratedAttack = results.some(r => r.name === 'melee_attack' || r.name === 'ranged_attack')
    const hit = results.some(({ name, args, content }) => {
      const data = parseToolResultContent(content)
      if (name === 'opposed_check') {
        const sideAName = parseObjectArgs(args)?.sideAName
        return data?.winner === 'A' && (userCombat || (typeof sideAName === 'string' && COMBAT_SKILLS.some(skill => sideAName.includes(skill))))
      }
      return name === 'skill_check' && data?.success === true &&
        COMBAT_SKILLS.some(skill => String(data.skillName).includes(skill))
    })
    if (last) {
      if (hasIntegratedAttack) return []
      const tools = hit ? ['roll_dice'] : []
      if (previousHit && results.some(r => r.name === 'roll_dice' && typeof parseToolResultContent(r.content)?.roll === 'number')
          && !results.some(r => r.name === 'adjust_hp')) tools.push('adjust_hp')
      return tools
    }
    previousHit = hit && !hasIntegratedAttack
  }
  return []
}

export interface SanState {
  currentSan: number
  totalSanLost: number
  largestLoss?: number
  sanAfter?: number
}

export function shouldTriggerInsanity(state: SanState | null): boolean {
  if (!state || state.totalSanLost <= 0) return false
  const sanAfter = state.sanAfter ?? state.currentSan - state.totalSanLost
  const oneFifth = Math.floor((sanAfter + state.totalSanLost) / 5)
  return sanAfter <= 0 || (state.largestLoss ?? state.totalSanLost) >= 5 ||
    (oneFifth > 0 && state.totalSanLost >= oneFifth)
}

function sanHistory(messages: KpMessage[], resolveTarget?: ResolveTarget) {
  const states = new Map<string | null, { state: SanState; loss: number }>()
  for (const { results } of toolBatches(messages)) {
    for (const { name, args, content } of results) {
      if (name !== 'san_check' && name !== 'reset_day' && name !== 'trigger_insanity') continue
      const params = parseObjectArgs(args)
      if (!params) continue
      const id = resolveTarget ? resolveTarget(name, params) : typeof params.characterId === 'string' ? params.characterId : null
      if (name !== 'san_check') {
        states.delete(id)
        continue
      }
      const data = parseToolResultContent(content)
      if (!data || typeof data.currentSan !== 'number' || typeof data.sanLost !== 'number') continue
      const previous = states.get(id)?.state
      states.delete(id)
      const loss = Math.max(0, data.sanLost)
      const state: SanState = { currentSan: data.currentSan, totalSanLost: (previous?.totalSanLost ?? 0) + loss }
      if (previous) {
        state.largestLoss = Math.max(previous.largestLoss ?? previous.totalSanLost, loss)
        state.sanAfter = Math.max(0, data.currentSan - loss)
      }
      states.set(id, { state, loss })
    }
  }
  return states
}

export function extractSanStateFromHistory(messages: KpMessage[]): SanState | null {
  return [...sanHistory(messages).values()].at(-1)?.state ?? null
}

export function pendingInsanity(messages: KpMessage[], resolveTarget?: ResolveTarget, readSanity?: ReadSanity): InsanityCheck[] {
  const pending: InsanityCheck[] = []
  for (const [id, { state, loss }] of sanHistory(messages, resolveTarget)) {
    const sheet = id ? readSanity?.(id) : undefined
    const largest = state.largestLoss ?? state.totalSanLost
    if (sheet) {
      state.largestLoss = largest
      state.sanAfter = sheet.sanAfter
      state.totalSanLost = sheet.dailySanLoss
    }
    if (largest > 0 && shouldTriggerInsanity(state)) {
      pending.push({ characterId: id ?? undefined, sanLost: largest >= 5 ? largest : loss, intValue: sheet?.intValue })
    }
  }
  return pending
}
