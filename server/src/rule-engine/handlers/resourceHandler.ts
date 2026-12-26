import type { ToolHandler, ToolHandlerContext, ToolHandlerResult } from '../types.js'

const TOOL_NAMES = ['adjust_mp', 'spend_luck'] as const

export const resourceHandler: ToolHandler = {
  toolNames: [...TOOL_NAMES],
  handle(toolName: string, args: Record<string, unknown>, context: ToolHandlerContext): ToolHandlerResult {
    const displayMessages: ToolHandlerResult['displayMessages'] = []
    const id = context.generateId()
    const ts = Date.now()

    if (toolName === 'adjust_mp') {
      const delta = Number(args.delta ?? 0)
      context.updateCharacterMP(delta)
      displayMessages.push({
        id,
        timestamp: ts,
        role: 'system',
        content: delta >= 0 ? `MP +${delta}` : `MP ${delta}`,
      })
      return { content: `MP adjusted by ${delta}`, displayMessages }
    }

    if (toolName === 'spend_luck') {
      const c = context.characterSheet
      const currentLuck = c?.attributes?.luck ?? 0
      const rawAmount = typeof args.amount === 'boolean' ? Number.NaN : Number(args.amount)
      if (!Number.isFinite(rawAmount) || Math.floor(rawAmount) < 1) {
        displayMessages.push({
          id,
          timestamp: ts,
          role: 'system',
          content: `无效的幸运消耗值，当前幸运: ${currentLuck}`,
        })
        return {
          content: JSON.stringify({
            spent: 0,
            previousLuck: currentLuck,
            newLuck: currentLuck,
            error: 'invalid_amount',
          }),
          displayMessages,
        }
      }
      const amount = Math.floor(rawAmount)
      if (amount > currentLuck) {
        displayMessages.push({
          id,
          timestamp: ts,
          role: 'system',
          content: `幸运不足（需要 ${amount}，当前 ${currentLuck}），无法消耗`,
        })
        return {
          content: JSON.stringify({
            spent: 0,
            previousLuck: currentLuck,
            newLuck: currentLuck,
            error: 'insufficient_luck',
          }),
          displayMessages,
        }
      }
      const newLuck = currentLuck - amount
      context.updateCharacterLuck(-amount)
      displayMessages.push({
        id,
        timestamp: ts,
        role: 'system',
        content: `消耗幸运 ${amount}，当前幸运: ${newLuck}`,
      })
      return {
        content: JSON.stringify({ spent: amount, previousLuck: currentLuck, newLuck }),
        displayMessages,
      }
    }

    return { content: 'error: unknown tool', displayMessages: [] }
  },
}
