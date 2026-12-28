import type { Message } from '../../../shared/types/game.js'
import type { RoomSnapshot } from './roomService.js'

const HOT_TRANSCRIPT_MESSAGES = 40
const HOT_TRANSCRIPT_BYTES = 512 * 1024

export function isNarrative(message: Message): boolean {
  return message?.role === 'player' || message?.role === 'kp'
}

export function boundTranscript(snapshot: Pick<RoomSnapshot, 'messages' | 'transcript' | 'hasNarrative'>): void {
  const { messages } = snapshot
  if (!snapshot.hasNarrative && messages.some(isNarrative)) snapshot.hasNarrative = true
  let cutoff = messages.length
  let bytes = 0
  const earliest = Math.max(0, messages.length - HOT_TRANSCRIPT_MESSAGES)
  while (cutoff > earliest) {
    bytes += Buffer.byteLength(JSON.stringify(messages[cutoff - 1])) + 1
    if (bytes > HOT_TRANSCRIPT_BYTES) break
    cutoff--
  }
  if (cutoff > 0) snapshot.messages = messages.slice(cutoff)
  if (cutoff > 0 || snapshot.transcript) snapshot.transcript = { before: snapshot.messages[0]?.id ?? null }
}

interface SummaryChunk {
  recentMessagesText: string
  recentToolResultsText: string
  throughMessageId: string
}

export function* buildSummaryChunks(messages: readonly Message[], maxChars: number): Generator<SummaryChunk> {
  let chunk: SummaryChunk | undefined
  for (const message of messages) {
    const section = message.role === 'system' ? 'recentToolResultsText' : 'recentMessagesText'
    const content = String(message.content ?? '')
    let line: string
    if (message.role === 'system') {
      const result = 'result' in message ? message.result : undefined
      const facts = [
        result?.skill,
        typeof result?.roll === 'number' ? `骰值=${result.roll}` : undefined,
        typeof result?.target === 'number' ? `目标=${result.target}` : undefined,
        result?.outcome,
      ].filter((fact): fact is string => typeof fact === 'string' && fact.length > 0)
      line = [content, facts.join(' / ')].filter(Boolean).join('；')
    } else {
      const speaker = message.role === 'kp' ? '守密人' : `调查员 [${message.playerName}]`
      line = `${speaker}: ${content}`
    }

    line = message.role === 'system' ? line.slice(-maxChars) : line.slice(0, maxChars)
    if (chunk && line && chunk[section] && chunk[section].length + 1 + line.length > maxChars) {
      yield chunk
      chunk = undefined
    }
    chunk ??= { recentMessagesText: '', recentToolResultsText: '', throughMessageId: message.id }
    if (line) chunk[section] += (chunk[section] ? '\n' : '') + line
    chunk.throughMessageId = message.id
  }
  if (chunk) yield chunk
}
