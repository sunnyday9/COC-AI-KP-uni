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
