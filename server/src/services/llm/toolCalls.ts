import { randomUUID } from 'node:crypto'

export function toolCallId(id?: string): string {
  return id?.trim() ? id : `call_${randomUUID()}`
}

export function parseObjectArgs(raw: unknown): Record<string, unknown> {
  if (typeof raw === 'string') {
    if (!raw.trim()) return {}
    try {
      const parsed: unknown = JSON.parse(raw)
      return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? (parsed as Record<string, unknown>) : {}
    } catch {
      return {}
    }
  }
  return raw && typeof raw === 'object' && !Array.isArray(raw) ? (raw as Record<string, unknown>) : {}
}

export function normalizeJsonArgs(raw: unknown): string {
  return JSON.stringify(parseObjectArgs(raw))
}

export interface PendingToolCall {
  id: string
  originalId: string
  name: string
}

export interface PairedToolResult {
  id: string
  name: string
  callIndex: number
}

export function pairToolBatch(
  calls: readonly { id?: string; function?: { name?: string } }[],
  toolMsgs: readonly { tool_call_id?: string }[],
): { resolved: PendingToolCall[]; results: PairedToolResult[] } {
  const resolved: PendingToolCall[] = calls.map((tc) => ({
    id: toolCallId(tc.id),
    originalId: tc.id?.trim() ?? '',
    name: tc.function?.name ?? '',
  }))
  const matched = new Array<boolean>(resolved.length).fill(false)
  const results = new Array<PairedToolResult | undefined>(toolMsgs.length)

  for (let i = 0; i < toolMsgs.length; i++) {
    const rawId = toolMsgs[i].tool_call_id?.trim() ?? ''
    if (!rawId) continue
    const idx = resolved.findIndex((entry, j) => !matched[j] && (entry.originalId === rawId || entry.id === rawId))
    if (idx >= 0) {
      matched[idx] = true
      results[i] = { id: resolved[idx].id, name: resolved[idx].name, callIndex: idx }
    }
  }

  let nextUnmatched = 0
  for (let i = 0; i < toolMsgs.length; i++) {
    if (results[i]) continue
    while (nextUnmatched < resolved.length && matched[nextUnmatched]) nextUnmatched++
    if (nextUnmatched < resolved.length) {
      matched[nextUnmatched] = true
      results[i] = { id: resolved[nextUnmatched].id, name: resolved[nextUnmatched].name, callIndex: nextUnmatched }
      nextUnmatched++
    } else {
      const rawId = toolMsgs[i].tool_call_id?.trim() ?? ''
      results[i] = { id: rawId || toolCallId(), name: 'unknown', callIndex: -1 }
    }
  }

  return { resolved, results: results as PairedToolResult[] }
}

export async function* readSseData(body: ReadableStream<Uint8Array>): AsyncGenerator<string> {
  const reader = body.getReader()
  const decoder = new TextDecoder()
  let buffer = ''
  try {
    while (true) {
      const { done, value } = await reader.read()
      buffer += done ? decoder.decode() : decoder.decode(value, { stream: true })
      const lines = buffer.split(/\r?\n/)
      buffer = done ? '' : (lines.pop() ?? '')
      for (const line of lines) {
        if (!line.startsWith('data:')) continue
        const raw = line.slice(5).trim()
        if (raw && raw !== '[DONE]') yield raw
      }
      if (done) break
    }
  } finally {
    reader.releaseLock()
  }
}
