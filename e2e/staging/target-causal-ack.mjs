const CORRELATION_FIELDS = [
  'runId',
  'actionId',
  'replicaId',
  'instanceId',
  'challengeId',
  'controllerEpoch',
]

function causalAckError(code, message, cause) {
  const error = new Error(message, cause === undefined ? undefined : { cause })
  error.code = code
  return error
}

function validateRequest(input) {
  if (!input || typeof input !== 'object') {
    throw causalAckError('CAUSAL_ACK_INVALID_REQUEST', 'Causal acknowledgement request must be an object')
  }
  const { child, timeoutMs } = input
  if (!child || typeof child.send !== 'function' || typeof child.on !== 'function' || typeof child.off !== 'function') {
    throw causalAckError('CAUSAL_ACK_INVALID_REQUEST', 'Causal acknowledgement requires a child process with IPC methods')
  }
  for (const field of CORRELATION_FIELDS) {
    if (typeof input[field] !== 'string' || input[field].length === 0) {
      throw causalAckError('CAUSAL_ACK_INVALID_REQUEST', `Causal acknowledgement requires a non-empty ${field}`)
    }
  }
  if (typeof timeoutMs !== 'number' || !Number.isFinite(timeoutMs) || timeoutMs <= 0) {
    throw causalAckError('CAUSAL_ACK_INVALID_REQUEST', 'Causal acknowledgement requires a positive finite timeoutMs')
  }
  return {
    child,
    timeoutMs,
    expected: Object.fromEntries(CORRELATION_FIELDS.map((field) => [field, input[field]])),
  }
}

const ACK_KEYS = ['type', ...CORRELATION_FIELDS]
const isPlainObject = (value) =>
  value !== null && typeof value === 'object' && !Array.isArray(value) &&
  Object.getPrototypeOf(value) === Object.prototype

function matchesAcknowledgement(message, expected) {
  if (!isPlainObject(message) || message.type !== 'lifecycle-causal-ack') return false
  const keys = Object.keys(message)
  if (keys.length !== ACK_KEYS.length || !ACK_KEYS.every((field) => Object.hasOwn(message, field))) return false
  return CORRELATION_FIELDS.every((field) => message[field] === expected[field])
}

export async function requestChildCausalAck(input) {
  const { child, timeoutMs, expected } = validateRequest(input)
  if (child.exitCode != null || child.signalCode != null) {
    throw causalAckError('CAUSAL_ACK_CHILD_EXITED', 'Child process has already exited')
  }
  if (child.connected === false) {
    throw causalAckError('CAUSAL_ACK_IPC_DISCONNECTED', 'Child process IPC channel is not connected')
  }

  const challenge = { type: 'lifecycle-causal-challenge', ...expected }

  return new Promise((resolve, reject) => {
    let settled = false
    let timer

    const cleanup = () => {
      if (timer !== undefined) {
        clearTimeout(timer)
        timer = undefined
      }
      child.off('message', onMessage)
      child.off('exit', onExit)
      child.off('disconnect', onDisconnect)
      child.off('close', onClose)
      child.off('error', onError)
    }

    const finish = (error, acknowledgement) => {
      if (settled) return
      settled = true
      cleanup()
      if (error) reject(error)
      else resolve(acknowledgement)
    }

    const onMessage = (message) => {
      if (matchesAcknowledgement(message, expected)) finish(null, message)
    }
    const onExit = () => finish(causalAckError('CAUSAL_ACK_CHILD_EXITED', 'Child process exited before acknowledging'))
    const onDisconnect = () => finish(causalAckError('CAUSAL_ACK_IPC_DISCONNECTED', 'Child process IPC channel disconnected before acknowledging'))
    const onClose = () => finish(causalAckError('CAUSAL_ACK_CHILD_EXITED', 'Child process closed before acknowledging'))
    const onError = (cause) => finish(causalAckError('CAUSAL_ACK_IPC_ERROR', 'Child process IPC error before acknowledging', cause))

    child.on('message', onMessage)
    child.once('exit', onExit)
    child.once('disconnect', onDisconnect)
    child.once('close', onClose)
    child.once('error', onError)

    timer = setTimeout(() => {
      finish(causalAckError('CAUSAL_ACK_TIMEOUT', `Causal acknowledgement timed out after ${timeoutMs}ms`))
    }, timeoutMs)

    try {
      child.send(challenge, (sendError) => {
        if (sendError) finish(causalAckError('CAUSAL_ACK_SEND_FAILED', 'Failed to send causal acknowledgement challenge', sendError))
      })
    } catch (cause) {
      finish(causalAckError('CAUSAL_ACK_SEND_FAILED', 'Failed to send causal acknowledgement challenge', cause))
    }
  })
}
