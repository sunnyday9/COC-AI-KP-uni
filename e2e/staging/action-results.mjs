export function isAcknowledgedActionStatus(status) {
  return ['pending', 'completed', 'cancelled'].includes(status)
}

export function observeActionResult(person, action, frame, gateway, arrivedAt) {
  person.status.set(frame.actionId, { ...frame, arrivedAt, gateway })
  if (action?.userId !== person.id) return

  const ms = arrivedAt - action.started
  action.replies.push({ status: frame.status, code: frame.code, ms })
  if (isAcknowledgedActionStatus(frame.status)) {
    action.ack ??= ms
    action.wireReceipts.push({ roomId: frame.roomId, status: frame.status, messageId: frame.messageId })
  }
}

/**
 * The durable queue acknowledgement is not a delivery receipt: it says the
 * mailbox committed the row. Record it separately so `ack` keeps meaning the
 * same thing across the baseline and the Shape B run, and never put it in
 * `person.status` (the admit path would treat it as a receipt and resend).
 */
export function observeActionQueued(person, action, frame, gateway, arrivedAt) {
  if (action?.userId !== person.id) return

  const ttlMs = typeof frame.ttlMs === 'number' ? frame.ttlMs : Math.max(0, frame.expiresAt - arrivedAt)
  const ms = arrivedAt - action.started
  action.queueAck ??= ms
  action.queueExpiresAt = frame.expiresAt
  action.queueTtlMs = ttlMs
  action.replies.push({ status: 'queued', ttlMs, ms })
}
