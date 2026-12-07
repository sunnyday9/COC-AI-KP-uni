import { parseArgs } from 'node:util'

const processStarted = performance.now()
const elapsed = (start) => +(performance.now() - start).toFixed(2)

class StepError extends Error {
  constructor(code, detail = {}) {
    super(code)
    this.code = code
    this.detail = detail
  }
}

function readInputs() {
  let values
  try {
    ({ values } = parseArgs({
      options: {
        'gateway-a': { type: 'string' },
        'gateway-b': { type: 'string' },
        room: { type: 'string' },
        'timeout-ms': { type: 'string', default: '3500' },
        revision: { type: 'string' },
        'instance-a': { type: 'string' },
        'instance-b': { type: 'string' },
      },
    }))
  } catch {
    throw new StepError('INVALID_ARGUMENTS')
  }
  const origin = (name) => {
    const value = URL.parse(values[name] ?? '')
    if (!value || !['http:', 'https:'].includes(value.protocol) ||
        value.username || value.password || value.pathname !== '/' || value.search || value.hash) {
      throw new StepError('INVALID_GATEWAY_ORIGIN', { argument: name })
    }
    return value.origin
  }
  const endpoints = [
    { gateway: 'A', origin: origin('gateway-a'), ...(values['instance-a'] === undefined ? {} : { instance: values['instance-a'].trim() }) },
    { gateway: 'B', origin: origin('gateway-b'), ...(values['instance-b'] === undefined ? {} : { instance: values['instance-b'].trim() }) },
  ]
  if (endpoints[0].origin === endpoints[1].origin) throw new StepError('IDENTICAL_GATEWAY_ORIGINS')
  if (values.revision !== undefined && !values.revision.trim()) throw new StepError('INVALID_REVISION')
  if (values['instance-a'] !== undefined && !values['instance-a'].trim()) throw new StepError('INVALID_INSTANCE_ID', { argument: 'instance-a' })
  if (values['instance-b'] !== undefined && !values['instance-b'].trim()) throw new StepError('INVALID_INSTANCE_ID', { argument: 'instance-b' })
  if (endpoints[0].instance && endpoints[1].instance && endpoints[0].instance === endpoints[1].instance) {
    throw new StepError('IDENTICAL_INSTANCE_IDS')
  }
  if (!values.room?.trim()) throw new StepError('ROOM_ID_REQUIRED')
  const timeoutMs = Number(values['timeout-ms'])
  if (!Number.isSafeInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > 60_000) throw new StepError('INVALID_TIMEOUT')
  const username = process.env.STAGING_PREFLIGHT_USERNAME
  const password = process.env.STAGING_PREFLIGHT_PASSWORD
  if (!username || !password) throw new StepError('SYNTHETIC_CREDENTIALS_REQUIRED')
  return {
    endpoints,
    roomId: values.room.trim(),
    timeoutMs,
    credentials: { username, password },
    ...(values.revision === undefined ? {} : { revision: values.revision.trim() }),
    hasOperatorIdentity: values.revision !== undefined || values['instance-a'] !== undefined || values['instance-b'] !== undefined,
  }
}

async function fetchJson(url, timeoutMs, init = {}) {
  let result
  try {
    result = await fetch(url, { ...init, redirect: 'error', signal: AbortSignal.timeout(timeoutMs) })
  } catch (error) {
    if (error.name === 'TimeoutError') throw new StepError('HTTP_TIMEOUT')
    const systemCode = error.cause?.code
    throw new StepError('HTTP_TRANSPORT_ERROR', {
      ...(typeof systemCode === 'string' && /^[A-Z0-9_]+$/.test(systemCode) ? { systemCode } : {}),
    })
  }
  if (!result.ok) throw new StepError('HTTP_STATUS', { httpStatus: result.status })
  try {
    return { httpStatus: result.status, body: await result.json() }
  } catch (error) {
    if (error.name === 'TimeoutError') throw new StepError('HTTP_TIMEOUT')
    throw new StepError('INVALID_HTTP_RESPONSE', { httpStatus: result.status })
  }
}

function waitOnSocket(socket, stage, timeoutMs, { read, send } = {}) {
  return new Promise((resolve, reject) => {
    const listeners = []
    const timeout = setTimeout(() => finish(new StepError(stage + '_TIMEOUT')), timeoutMs)
    function finish(error, data) {
      clearTimeout(timeout)
      for (const [type, listener] of listeners) socket.removeEventListener(type, listener)
      if (error) reject(error)
      else resolve(data)
    }
    const on = (type, listener) => {
      listeners.push([type, listener])
      socket.addEventListener(type, listener)
    }
    on('error', () => finish(new StepError(stage + '_ERROR')))
    on('close', (event) => finish(new StepError(stage + '_CLOSED', { closeCode: event.code })))
    if (!read) {
      on('open', () => finish(null))
      return
    }
    on('message', (event) => {
      let frame
      try { frame = JSON.parse(event.data) }
      catch { finish(new StepError('INVALID_WEBSOCKET_FRAME')); return }
      try {
        const value = read(frame)
        if (value) finish(null, value)
      } catch (error) {
        finish(error)
      }
    })
    try { send() }
    catch { finish(new StepError('WEBSOCKET_SEND_ERROR')) }
  })
}

async function runStep(report, name, execute) {
  const start = performance.now()
  if (report.failureStep) {
    report.steps.push({ step: name, status: 'skipped', blockedBy: report.failureStep })
    return
  }
  try {
    const detail = await execute()
    report.steps.push({ step: name, status: 'passed', elapsedMs: elapsed(start), ...detail })
  } catch (error) {
    report.failureStep = name
    report.steps.push({
      step: name, status: 'failed', elapsedMs: elapsed(start),
      code: error instanceof StepError ? error.code : 'UNEXPECTED_STEP_ERROR',
      ...(error instanceof StepError ? error.detail : {}),
    })
  }
}

async function probeGateway(endpoint, { roomId, credentials, timeoutMs }, sockets) {
  const result = { ...endpoint, steps: [], failureStep: null }
  let token, identity, socket
  await runStep(result, 'http_readiness', async () => {
    const { httpStatus, body } = await fetchJson(endpoint.origin + '/health/ready', timeoutMs)
    if (body?.status !== 'ready') throw new StepError('NOT_READY', { httpStatus })
    return { httpStatus }
  })
  await runStep(result, 'login', async () => {
    const { httpStatus, body } = await fetchJson(endpoint.origin + '/api/auth/login', timeoutMs, {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(credentials),
    })
    if (typeof body?.token !== 'string' || !body.token || !['number', 'string'].includes(typeof body?.user?.id)) {
      throw new StepError('INVALID_LOGIN_RESPONSE', { httpStatus })
    }
    token = body.token
    identity = String(body.user.id)
    return { httpStatus }
  })
  await runStep(result, 'websocket_handshake', async () => {
    const url = new URL('/ws', endpoint.origin)
    url.protocol = url.protocol === 'https:' ? 'wss:' : 'ws:'
    url.searchParams.set('token', token)
    socket = new WebSocket(url)
    sockets.add(socket)
    await waitOnSocket(socket, 'WEBSOCKET_HANDSHAKE', timeoutMs)
  })
  await runStep(result, 'room_subscription', async () => {
    if (socket.readyState !== WebSocket.OPEN) throw new StepError('WEBSOCKET_CLOSED_BEFORE_JOIN')
    return waitOnSocket(socket, 'ROOM_SUBSCRIPTION', timeoutMs, {
      send: () => socket.send(JSON.stringify({ type: 'room:join', roomId })),
      read(frame) {
        if (frame?.type === 'room:error') throw new StepError('ROOM_JOIN_REJECTED')
        if (frame?.type !== 'room:state') return
        if (frame.roomId !== roomId || !frame.snapshot || !Number.isSafeInteger(frame.seq) ||
            typeof frame.snapshot.phase !== 'string') {
          throw new StepError('UNEXPECTED_ROOM_STATE')
        }
        return { roomId: frame.roomId, seq: frame.seq, phase: frame.snapshot.phase }
      },
    })
  })
  return { result, identity, socket }
}

async function run(inputs) {
  const sockets = new Set()
  try {
    const states = await Promise.all(inputs.endpoints.map(endpoint => probeGateway(endpoint, inputs, sockets)))
    for (const { socket, result } of states) {
      if (!result.failureStep && socket?.readyState !== WebSocket.OPEN) {
        result.failureStep = 'socket_continuity'
        result.steps.push({ step: 'socket_continuity', status: 'failed', code: 'SOCKET_CLOSED_AFTER_JOIN' })
      }
    }
    const failedGateways = states.filter(row => row.result.failureStep).map(row => ({
      gateway: row.result.gateway, step: row.result.failureStep,
    }))
    const sameAccount = failedGateways.length === 0 && states[0].identity === states[1].identity
    return {
      status: sameAccount ? 'passed' : 'failed',
      roomId: inputs.roomId,
      ...(inputs.revision === undefined ? {} : { revision: inputs.revision }),
      ...(inputs.hasOperatorIdentity ? { identitySource: 'operator' } : {}),
      gateways: states.map(({ result }) => ({ ...result, status: result.failureStep ? 'failed' : 'passed' })),
      crossGatewaySubscription: {
        status: sameAccount ? 'passed' : 'failed',
        ...(sameAccount ? { bothSocketsOpen: true, sameAccount: true } :
          { code: failedGateways.length ? 'GATEWAY_STEP_FAILED' : 'ACCOUNT_MISMATCH', failedGateways }),
      },
    }
  } finally {
    for (const socket of sockets) {
      try { socket.close() } catch { /* A failed handshake may already be closed. */ }
    }
  }
}

let result
try {
  result = await run(readInputs())
} catch (error) {
  result = {
    status: error instanceof StepError ? 'invalid_input' : 'failed',
    code: error instanceof StepError ? error.code : 'PREFLIGHT_ERROR',
    ...(error instanceof StepError ? error.detail : {}),
  }
}
console.log(JSON.stringify({ schemaVersion: 1, elapsedMs: elapsed(processStarted), ...result }, null, 2))
process.exitCode = result.status === 'passed' ? 0 : result.status === 'invalid_input' ? 2 : 1
