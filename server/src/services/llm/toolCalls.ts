import { randomUUID } from 'node:crypto'

export function toolCallId(id?: string): string {
  return id?.trim() ? id : `call_${randomUUID()}`
}
