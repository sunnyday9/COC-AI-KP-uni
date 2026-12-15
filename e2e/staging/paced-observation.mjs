export const PACED_OBSERVATION_GRACE_MS = 10_000

export function observePacedActions(rows, deadline) {
  return rows.map((row) => {
    const observed = (ms) => row.started + ms <= deadline ? ms : undefined
    return {
      ...row,
      ack: observed(row.ack),
      queueAck: observed(row.queueAck),
      echo: observed(row.echo),
      turn: observed(row.turn),
      replayEcho: observed(row.replayEcho),
      replayTurn: observed(row.replayTurn),
      replies: row.replies.filter((reply) => observed(reply.ms) !== undefined),
    }
  })
}

export function recordActionDelivery(action, role, replaying, arrivedAt) {
  const ms = arrivedAt - action.started
  if (role === 'player') {
    if (replaying) action.replayEcho ??= ms
    else action.echo ??= ms
  }
  if (role === 'kp') {
    if (replaying) action.replayTurn ??= ms
    else action.turn ??= ms
  }
}
