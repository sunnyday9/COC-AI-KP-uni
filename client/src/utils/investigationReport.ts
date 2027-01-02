import { roleCapabilities } from '../../../shared/constants/roomRoles'
import type { COCCharacterSheet, COCDerivedStats, InsanityState } from '../../../shared/types/character'
import type { DiceMessage, Message } from '../../../shared/types/game'
import type { RoomHistoryPage, RoomMemberInfo } from '../../../shared/types/room'

export interface EndingView {
  title?: string
  outcome?: string
  summary?: string
  storyName?: string
  endedAt?: number
  keyFacts?: string[]
  epilogueOptions?: string[]
  scenesVisited?: string[]
  cluesObtained?: string[]
  finalSnapshot?: Record<string, unknown>
}

export interface InvestigationReportInvestigator {
  userId?: number
  username: string
  characterId: string
  playerName?: string
  occupationName?: string
  derived?: Partial<COCDerivedStats>
  luck?: number
  insanityState?: InsanityState
  dailySanLoss?: number
  hasMajorWound?: boolean
  isDying?: boolean
  cthulhuMythos?: number
  phobias?: string[]
  manias?: string[]
  skills?: Record<string, number>
}

export interface InvestigationReportData {
  schemaVersion: 1
  exportedAt: number
  roomId: string
  storyId: string | null
  storyName: string
  ending: EndingView | null
  scenesVisited: string[]
  cluesObtained: string[]
  investigators: InvestigationReportInvestigator[]
  transcript: Message[]
}

export interface InvestigationReportInput {
  roomId: string
  storyId: string | null
  storyName: string
  ending: EndingView | null
  scene: string | null
  clues: readonly { id?: string; description: string }[]
  members: readonly RoomMemberInfo[]
  characters: Readonly<Record<string, unknown>>
  transcript: readonly Message[]
  exportedAt?: number
}

const OUTCOME_LABELS: Record<string, string> = {
  victory: '胜利',
  defeat: '失败',
  partial: '部分成功',
  survival: '幸存',
  closed: '房主结束',
}

export function formatOutcomeLabel(outcome?: string | null, fallback = '未知'): string {
  if (!outcome) return fallback
  return Object.hasOwn(OUTCOME_LABELS, outcome) ? OUTCOME_LABELS[outcome]! : fallback
}

export function formatTimestamp(ts?: number | null): string {
  if (typeof ts === 'number' && Number.isFinite(ts) && ts > 0) {
    return new Date(ts).toLocaleString('zh-CN')
  }
  return '未知'
}

function mergeUniqueStrings(groups: readonly (readonly (string | null | undefined)[] | undefined)[]): string[] {
  const seen = new Set<string>()
  const result: string[] = []
  for (const group of groups) {
    if (!group) continue
    for (const raw of group) {
      if (typeof raw !== 'string') continue
      const trimmed = raw.trim()
      if (!trimmed || seen.has(trimmed)) continue
      seen.add(trimmed)
      result.push(trimmed)
    }
  }
  return result
}

export function mergeScenesVisited(endingScenes: readonly string[] | undefined, currentScene: string | null | undefined): string[] {
  return mergeUniqueStrings([endingScenes, currentScene ? [currentScene] : undefined])
}

export function mergeCluesObtained(
  endingClues: readonly string[] | undefined,
  roomClues: readonly { description: string }[],
): string[] {
  return mergeUniqueStrings([endingClues, roomClues.map((c) => c.description)])
}

export async function fetchFullRoomTranscript(
  fetchPage: (before: string | null, limit: number) => Promise<RoomHistoryPage>,
  fallbackMessages: readonly Message[],
  options: { pageSize?: number; maxPages?: number } = {},
): Promise<Message[]> {
  const pageSize = options.pageSize ?? 100
  const maxPages = options.maxPages ?? 200
  const pages: Message[][] = []
  const seenCursors = new Set<string>()
  let before: string | null = null

  let completed = false
  for (let i = 0; i < maxPages; i++) {
    const page = await fetchPage(before, pageSize)
    if (Array.isArray(page.messages) && page.messages.length > 0) {
      pages.push(page.messages)
    }
    const nextBefore = page.nextBefore
    if (!nextBefore || seenCursors.has(nextBefore)) {
      completed = true
      break
    }
    seenCursors.add(nextBefore)
    before = nextBefore
  }
  if (!completed) {
    throw new Error(`对话记录超过单次导出上限（${maxPages * pageSize} 条），未生成截断文件`)
  }

  const ordered = [...pages.reverse().flat(), ...fallbackMessages]
  const seenIds = new Set<string>()
  const merged: Message[] = []
  for (const msg of ordered) {
    if (!msg || typeof msg.id !== 'string') continue
    if (seenIds.has(msg.id)) continue
    seenIds.add(msg.id)
    merged.push(msg)
  }
  return merged
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function finiteNumber(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) ? value : undefined
}

function stringArray(value: unknown): string[] | undefined {
  if (!Array.isArray(value)) return undefined
  const filtered = value.filter((item): item is string => typeof item === 'string' && item.trim().length > 0)
  return filtered.length > 0 ? filtered : undefined
}

function extractDerived(raw: unknown): Partial<COCDerivedStats> | undefined {
  if (!isRecord(raw)) return undefined
  const derived: Partial<COCDerivedStats> = {}
  const hp = finiteNumber(raw.hp)
  const hpMax = finiteNumber(raw.hpMax)
  const mp = finiteNumber(raw.mp)
  const mpMax = finiteNumber(raw.mpMax)
  const san = finiteNumber(raw.san)
  const sanMax = finiteNumber(raw.sanMax)
  if (hp !== undefined) derived.hp = hp
  if (hpMax !== undefined) derived.hpMax = hpMax
  if (mp !== undefined) derived.mp = mp
  if (mpMax !== undefined) derived.mpMax = mpMax
  if (san !== undefined) derived.san = san
  if (sanMax !== undefined) derived.sanMax = sanMax
  return Object.keys(derived).length > 0 ? derived : undefined
}

function extractSkills(raw: unknown): Record<string, number> | undefined {
  if (!isRecord(raw)) return undefined
  const skills: Record<string, number> = {}
  for (const [key, value] of Object.entries(raw)) {
    const num = finiteNumber(value)
    if (num !== undefined) skills[key] = num
  }
  return Object.keys(skills).length > 0 ? skills : undefined
}

function isInsanityState(value: unknown): value is InsanityState {
  return value === 'normal' || value === 'temporary' || value === 'indefinite' || value === 'permanent'
}

function buildInvestigator(
  characterId: string,
  rawSheet: unknown,
  member?: RoomMemberInfo,
): InvestigationReportInvestigator {
  const sheet = isRecord(rawSheet) ? (rawSheet as Partial<COCCharacterSheet> & Record<string, unknown>) : {}
  const attributes = isRecord(sheet.attributes) ? sheet.attributes : undefined
  const derived = extractDerived(sheet.derived)
  const skills = extractSkills(sheet.skills)
  const phobias = stringArray(sheet.phobias)
  const manias = stringArray(sheet.manias)
  const luck = finiteNumber(attributes?.luck)
  const dailySanLoss = finiteNumber(sheet.dailySanLoss)
  const cthulhuMythos = finiteNumber(sheet.cthulhuMythos)
  const playerName = typeof sheet.playerName === 'string' && sheet.playerName.trim() ? sheet.playerName.trim() : undefined
  const occupationName = typeof sheet.occupationName === 'string' && sheet.occupationName.trim() ? sheet.occupationName.trim() : undefined

  return {
    ...(member ? { userId: member.userId } : {}),
    username: member?.username ?? playerName ?? characterId,
    characterId,
    ...(playerName ? { playerName } : {}),
    ...(occupationName ? { occupationName } : {}),
    ...(derived ? { derived } : {}),
    ...(luck !== undefined ? { luck } : {}),
    ...(isInsanityState(sheet.insanityState) ? { insanityState: sheet.insanityState } : {}),
    ...(dailySanLoss !== undefined ? { dailySanLoss } : {}),
    ...(typeof sheet.hasMajorWound === 'boolean' ? { hasMajorWound: sheet.hasMajorWound } : {}),
    ...(typeof sheet.isDying === 'boolean' ? { isDying: sheet.isDying } : {}),
    ...(cthulhuMythos !== undefined ? { cthulhuMythos } : {}),
    ...(phobias ? { phobias } : {}),
    ...(manias ? { manias } : {}),
    ...(skills ? { skills } : {}),
  }
}

export function buildInvestigationReportData(input: InvestigationReportInput): InvestigationReportData {
  const investigators: InvestigationReportInvestigator[] = []
  const seenCharIds = new Set<string>()

  for (const member of input.members) {
    if (!roleCapabilities(member.role).requiresCharacterToStart) continue
    if (!member.characterId) continue
    const rawSheet = input.characters[member.characterId]
    if (!isRecord(rawSheet)) continue
    seenCharIds.add(member.characterId)
    investigators.push(buildInvestigator(member.characterId, rawSheet, member))
  }

  for (const [characterId, rawSheet] of Object.entries(input.characters)) {
    if (seenCharIds.has(characterId) || !isRecord(rawSheet)) continue
    investigators.push(buildInvestigator(characterId, rawSheet))
  }

  return {
    schemaVersion: 1,
    exportedAt: input.exportedAt ?? Date.now(),
    roomId: input.roomId,
    storyId: input.storyId,
    storyName: input.storyName,
    ending: input.ending,
    scenesVisited: mergeScenesVisited(input.ending?.scenesVisited, input.scene),
    cluesObtained: mergeCluesObtained(input.ending?.cluesObtained, input.clues),
    investigators,
    transcript: [...input.transcript],
  }
}

function isDiceMessage(msg: Message): msg is DiceMessage {
  return msg.role === 'system' && 'type' in msg && msg.type === 'dice'
}

function formatInvestigatorSection(lines: string[], data: InvestigationReportData): void {
  lines.push('## 调查员最终状态')
  if (data.investigators.length > 0) {
    for (const inv of data.investigators) {
      const displayName = inv.playerName || inv.username
      const heading = inv.occupationName ? `${displayName}（${inv.occupationName}）` : displayName
      lines.push(`### ${heading}`)
      if (inv.derived) {
        lines.push(`- HP: ${inv.derived.hp ?? '?'} / ${inv.derived.hpMax ?? '?'}`)
        lines.push(`- SAN: ${inv.derived.san ?? '?'} / ${inv.derived.sanMax ?? '?'}`)
        lines.push(`- MP: ${inv.derived.mp ?? '?'} / ${inv.derived.mpMax ?? '?'}`)
      }
      if (inv.luck !== undefined) lines.push(`- Luck: ${inv.luck}`)
      if (inv.insanityState) lines.push(`- Insanity: ${inv.insanityState}`)
      if (inv.dailySanLoss !== undefined) lines.push(`- Daily SAN Loss: ${inv.dailySanLoss}`)
      if (inv.hasMajorWound) lines.push('- 重伤: 是')
      if (inv.isDying) lines.push('- 濒死: 是')
      if (inv.cthulhuMythos !== undefined) lines.push(`- 克苏鲁神话: ${inv.cthulhuMythos}`)
      if (inv.phobias?.length) lines.push(`- 恐惧症: ${inv.phobias.join('、')}`)
      if (inv.manias?.length) lines.push(`- 躁狂症: ${inv.manias.join('、')}`)
      if (inv.skills) {
        const entries = Object.entries(inv.skills).sort(([a], [b]) => a.localeCompare(b, 'zh-CN'))
        if (entries.length > 0) {
          lines.push(`- 技能: ${entries.map(([k, v]) => `${k} ${v}`).join('、')}`)
        }
      }
      lines.push('')
    }
    return
  }

  const fs = data.ending?.finalSnapshot
  if (fs) {
    lines.push(`- HP: ${fs.hp ?? '?'} / ${fs.hpMax ?? '?'}`)
    lines.push(`- SAN: ${fs.san ?? '?'} / ${fs.sanMax ?? '?'}`)
    lines.push(`- MP: ${fs.mp ?? '?'} / ${fs.mpMax ?? '?'}`)
    if (fs.luck != null) lines.push(`- Luck: ${fs.luck}`)
    if (fs.insanityState) lines.push(`- Insanity: ${fs.insanityState}`)
    if (fs.dailySanLoss != null) lines.push(`- Daily SAN Loss: ${fs.dailySanLoss}`)
    lines.push('')
    return
  }

  lines.push('（无记录）')
  lines.push('')
}

export function formatInvestigationReportMarkdown(data: InvestigationReportData): string {
  const e = data.ending
  const outcome = e?.outcome || 'unknown'
  const investigatorNames = data.investigators.map((inv) => inv.playerName || inv.username).join('、')
  const lines: string[] = [
    `# 结局报告：${e?.title || '结局'}`,
    '',
    `- **故事**: ${e?.storyName || data.storyName || data.storyId || ''}`,
    `- **房间**: ${data.roomId}`,
    `- **调查员**: ${investigatorNames}`,
    `- **结局**: ${formatOutcomeLabel(outcome)} (${outcome})`,
    `- **结束时间**: ${formatTimestamp(e?.endedAt)}`,
    '',
    '## 总结',
    e?.summary || '（无结局摘要）',
    '',
  ]

  if (e?.keyFacts?.length) {
    lines.push('## 关键事实 / 真相')
    for (const fact of e.keyFacts) lines.push(`- ${fact}`)
    lines.push('')
  }
  if (e?.epilogueOptions?.length) {
    lines.push('## 尾声 / 后续选项')
    for (const option of e.epilogueOptions) lines.push(`- ${option}`)
    lines.push('')
  }

  lines.push('## 到访场景')
  if (data.scenesVisited.length) {
    for (const s of data.scenesVisited) lines.push(`- ${s}`)
  } else {
    lines.push('（无记录）')
  }
  lines.push('')

  lines.push('## 获得线索')
  if (data.cluesObtained.length) {
    for (const c of data.cluesObtained) lines.push(`- ${c}`)
  } else {
    lines.push('（无记录）')
  }
  lines.push('')

  formatInvestigatorSection(lines, data)

  lines.push('## 完整对话与骰子记录')
  if (data.transcript.length === 0) {
    lines.push('（无记录）')
    lines.push('')
    return lines.join('\n')
  }

  for (const msg of data.transcript) {
    const timeText = formatTimestamp(msg.timestamp)
    if (msg.role === 'kp') {
      lines.push(`### KP · ${timeText}`)
      lines.push(msg.content)
    } else if (msg.role === 'player') {
      lines.push(`### ${msg.playerName || '调查员'} · ${timeText}`)
      lines.push(msg.content)
    } else if (isDiceMessage(msg)) {
      lines.push(`### 骰子检定 · ${timeText}`)
      if (msg.result) {
        const parts: string[] = []
        if (msg.result.skill) parts.push(`技能: ${msg.result.skill}`)
        parts.push(msg.result.target !== undefined ? `掷骰: ${msg.result.roll} / ${msg.result.target}` : `掷骰: ${msg.result.roll}`)
        if (msg.result.outcome) parts.push(`结果: ${msg.result.outcome}`)
        lines.push(`- ${parts.join(' · ')}`)
      }
      if (msg.content) lines.push(msg.content)
    } else {
      lines.push(`### 系统提示 · ${timeText}`)
      lines.push(msg.content)
    }
    lines.push('')
  }

  return lines.join('\n')
}

export function formatInvestigationReportJson(data: InvestigationReportData): string {
  return JSON.stringify(data, null, 2)
}

function sanitizeSegment(value: string, fallback: string): string {
  const cleaned = value.replace(/[^a-zA-Z0-9_-]+/g, '-').replace(/-+/g, '-').replace(/^-|-$/g, '')
  return cleaned || fallback
}

export function buildReportFilename(prefix: string, roomId: string, ext: string): string {
  return `${sanitizeSegment(prefix, 'report')}-${sanitizeSegment(roomId, 'room')}.${sanitizeSegment(ext, 'txt')}`
}
