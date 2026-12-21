// Authenticated node-local Keeper FaultTransport and synthetic relay.
//
// Existing child-process IPC message shapes stay the single source of truth for
// the payloads flowing through this transport. A target preload connects over
// an explicitly guarded loopback listener (or TLS for a private staging control
// address); the controller side receives the same message fields plus the bound
// run/revision/replica/instance identity, relay sequence and UTC arrival time.
// This module never listens from server application code and never permits an
// unauthenticated connection or an arbitrary command.
import { createHash, timingSafeEqual, X509Certificate } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import { connect as netConnect, createServer as createNetServer } from 'node:net'
import { connect as tlsConnect, createServer as createTlsServer } from 'node:tls'
import { TARGET_ROLES } from './target-manifest.mjs'

export const FAULT_TRANSPORT_VERSION = 1
export const FAULT_TRANSPORT_BOUNDARY = 'staging-mock'
export const KEEPER_ROLES = TARGET_ROLES

export const KEEPER_ENV = Object.freeze({
  transport: 'AIKP_FAULT_TRANSPORT',
  host: 'AIKP_FAULT_RELAY_HOST',
  port: 'AIKP_FAULT_RELAY_PORT',
  token: 'AIKP_FAULT_RELAY_TOKEN',
  caFile: 'AIKP_FAULT_RELAY_CA_FILE',
  runId: 'AIKP_RUN_ID',
  role: 'AIKP_ROLE',
  replicaId: 'AIKP_REPLICA_ID',
  instanceId: 'AIKP_INSTANCE_ID',
  revision: 'AIKP_REVISION',
})

const ROLE_VALUES = new Set(Object.values(TARGET_ROLES))
const ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/
const SHA_PATTERN = /^[0-9a-f]{40}$/
const TOKEN_PATTERN = /^[\x21-\x7e]{16,512}$/
const ERROR_CODE_PATTERN = /^[A-Z0-9_]{1,64}$/
const CORRELATION_FIELDS = ['requestId', 'operationId', 'actionId']

const ROLE_EVENTS = Object.freeze({
  [TARGET_ROLES.gateway]: new Set(['sample', 'provider']),
  [TARGET_ROLES.roomWorker]: new Set(['worker-identity', 'sample', 'disarmed', 'fault', 'provider']),
  [TARGET_ROLES.preparationWorker]: new Set(['sample', 'preparation-ready', 'provider']),
})

const ROLE_COMMANDS = Object.freeze({
  [TARGET_ROLES.gateway]: new Set(['sample', 'drain']),
  [TARGET_ROLES.roomWorker]: new Set(['sample', 'arm', 'disarm']),
  [TARGET_ROLES.preparationWorker]: new Set(['sample']),
})

const IDENTITY_FIELDS = ['role', 'replicaId', 'instanceId', 'revision']
const CLIENT_IDENTITY_FIELDS = ['runId', ...IDENTITY_FIELDS]

export class FaultTransportError extends Error {
  constructor(code, field = null) {
    super(field ? `${code}: ${field}` : code)
    this.name = 'FaultTransportError'
    this.code = code
    this.field = field
  }
}

function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value) &&
    Object.getPrototypeOf(value) === Object.prototype
}

function checkKeys(value, required, optional, code) {
  if (!isPlainObject(value)) throw new FaultTransportError(code)
  const allowed = new Set([...required, ...optional])
  for (const key of Object.keys(value)) {
    if (!allowed.has(key)) throw new FaultTransportError(code)
  }
  for (const key of required) {
    if (!Object.hasOwn(value, key)) throw new FaultTransportError(code, key)
  }
  return value
}

function expectId(value, field, code = 'INVALID_ID') {
  if (typeof value !== 'string' || !ID_PATTERN.test(value)) throw new FaultTransportError(code, field)
  return value
}

function expectSha(value, field, code = 'INVALID_REVISION') {
  if (typeof value !== 'string' || !SHA_PATTERN.test(value) || /^0{40}$/.test(value)) {
    throw new FaultTransportError(code, field)
  }
  return value
}

function expectRole(value, field = 'role', code = 'INVALID_ROLE') {
  if (typeof value !== 'string' || !ROLE_VALUES.has(value)) throw new FaultTransportError(code, field)
  return value
}

function expectToken(value, field = 'token', code = 'INVALID_TOKEN') {
  if (typeof value !== 'string' || !TOKEN_PATTERN.test(value)) throw new FaultTransportError(code, field)
  return value
}

function expectInteger(value, field, min, max, code = 'INVALID_LIMIT') {
  if (!Number.isSafeInteger(value) || value < min || value > max) throw new FaultTransportError(code, field)
  return value
}

function isLoopbackHost(host) {
  return host === '127.0.0.1' || host === '::1'
}

function safeErrorDetail(error) {
  const code = error?.code
  return typeof code === 'string' && /^[A-Z0-9_]{1,32}$/.test(code) ? code : null
}

function sha256(value) {
  return createHash('sha256').update(value, 'utf8').digest()
}

function copyIdentity(identity) {
  return Object.freeze({
    role: identity.role,
    replicaId: identity.replicaId,
    instanceId: identity.instanceId,
    revision: identity.revision,
  })
}

function identityKey(identity) {
  return [identity.role, identity.replicaId, identity.instanceId, identity.revision].join('\u0000')
}

function sameIdentity(left, right) {
  return IDENTITY_FIELDS.every((field) => left[field] === right[field])
}

function validateIdentityFields(value, { includeRunId = false } = {}) {
  const required = includeRunId ? CLIENT_IDENTITY_FIELDS : IDENTITY_FIELDS
  checkKeys(value, required, [], 'INVALID_IDENTITY')
  if (includeRunId) expectId(value.runId, 'runId', 'INVALID_IDENTITY')
  expectRole(value.role, 'role', 'INVALID_IDENTITY')
  expectId(value.replicaId, 'replicaId', 'INVALID_IDENTITY')
  expectId(value.instanceId, 'instanceId', 'INVALID_IDENTITY')
  expectSha(value.revision, 'revision', 'INVALID_IDENTITY')
  return value
}

function validateCorrelation(message, allowed, code = 'INVALID_MESSAGE') {
  for (const field of allowed) {
    if (Object.hasOwn(message, field)) expectId(message[field], field, code)
  }
}

function validateMessage(message, { direction, role }) {
  if (!isPlainObject(message)) throw new FaultTransportError('INVALID_MESSAGE')
  const type = message.type
  if (typeof type !== 'string') throw new FaultTransportError('INVALID_MESSAGE', 'type')
  const allowedTypes = direction === 'command' ? ROLE_COMMANDS[role] : ROLE_EVENTS[role]
  if (!allowedTypes?.has(type)) throw new FaultTransportError('MESSAGE_NOT_AUTHORIZED')
  if (direction === 'command') {
    if (type === 'sample') {
      checkKeys(message, ['type'], ['requestId'], 'INVALID_COMMAND')
      validateCorrelation(message, ['requestId'], 'INVALID_COMMAND')
    } else if (type === 'drain') {
      checkKeys(message, ['type'], CORRELATION_FIELDS, 'INVALID_COMMAND')
      validateCorrelation(message, CORRELATION_FIELDS, 'INVALID_COMMAND')
    } else {
      checkKeys(message, ['type', 'id'], CORRELATION_FIELDS, 'INVALID_COMMAND')
      expectId(message.id, 'id', 'INVALID_COMMAND')
      validateCorrelation(message, CORRELATION_FIELDS, 'INVALID_COMMAND')
    }
    return message
  }
  if (type === 'worker-identity') {
    checkKeys(message, ['type', 'roomWorkerId'], [], 'INVALID_MESSAGE')
    expectId(message.roomWorkerId, 'roomWorkerId', 'INVALID_MESSAGE')
  } else if (type === 'sample') {
    checkKeys(message, ['type', 'rss', 'eventLoopP99Ms'], ['keeper', 'requestId'], 'INVALID_MESSAGE')
    for (const field of ['rss', 'eventLoopP99Ms']) {
      if (typeof message[field] !== 'number' || !Number.isFinite(message[field]) || message[field] < 0) {
        throw new FaultTransportError('INVALID_MESSAGE', field)
      }
    }
    if (Object.hasOwn(message, 'keeper') && !isPlainObject(message.keeper)) {
      throw new FaultTransportError('INVALID_MESSAGE', 'keeper')
    }
    validateCorrelation(message, ['requestId'])
  } else if (type === 'disarmed') {
    checkKeys(message, ['type', 'id'], CORRELATION_FIELDS, 'INVALID_MESSAGE')
    expectId(message.id, 'id', 'INVALID_MESSAGE')
    validateCorrelation(message, CORRELATION_FIELDS)
  } else if (type === 'fault') {
    checkKeys(message, ['type', 'stage', 'id'], CORRELATION_FIELDS, 'INVALID_MESSAGE')
    if (message.stage !== 'ack' && message.stage !== 'effect') {
      throw new FaultTransportError('INVALID_MESSAGE', 'stage')
    }
    expectId(message.id, 'id', 'INVALID_MESSAGE')
    validateCorrelation(message, CORRELATION_FIELDS)
  } else if (type === 'provider') {
    checkKeys(message, ['type', 'id', 'ms', 'rateLimit'], [], 'INVALID_MESSAGE')
    expectId(message.id, 'id', 'INVALID_MESSAGE')
    if (typeof message.ms !== 'number' || !Number.isFinite(message.ms) || message.ms < 0) {
      throw new FaultTransportError('INVALID_MESSAGE', 'ms')
    }
    if (typeof message.rateLimit !== 'boolean') throw new FaultTransportError('INVALID_MESSAGE', 'rateLimit')
  } else if (type === 'preparation-ready') {
    checkKeys(message, ['type'], [], 'INVALID_MESSAGE')
  }
  return message
}

export function assertStagingMockGuard({ boundary, env = process.env } = {}) {
  if (boundary !== FAULT_TRANSPORT_BOUNDARY) {
    throw new FaultTransportError('STAGING_MOCK_GUARD_REQUIRED', 'boundary')
  }
  if (env?.MOCK_AI !== '1' || env?.AIKP_SYNTHETIC_CHILD !== '1') {
    throw new FaultTransportError('STAGING_MOCK_GUARD_REQUIRED', 'env')
  }
}

function credentialFrom(identity, deploymentSha) {
  checkKeys(identity, [...IDENTITY_FIELDS, 'token'], [], 'INVALID_IDENTITY')
  const { token, ...fields } = identity
  validateIdentityFields(fields)
  expectToken(token)
  if (identity.revision !== deploymentSha) throw new FaultTransportError('IDENTITY_REVISION_MISMATCH', 'revision')
  return {
    identity: copyIdentity(identity),
    digest: sha256(token),
  }
}

function validateLimits({ maxConnections, maxMessageBytes, authTimeoutMs, idleTimeoutMs, shutdownGraceMs }) {
  expectInteger(maxConnections, 'maxConnections', 1, 1024)
  expectInteger(maxMessageBytes, 'maxMessageBytes', 64, 65536)
  expectInteger(authTimeoutMs, 'authTimeoutMs', 20, 60000)
  expectInteger(idleTimeoutMs, 'idleTimeoutMs', 20, 300000)
  expectInteger(shutdownGraceMs, 'shutdownGraceMs', 10, 10000)
}

function validateTlsOptions(tls, { server }) {
  if (!isPlainObject(tls)) throw new FaultTransportError('RELAY_TLS_INVALID', 'tls')
  if (server) {
    if (!tls.cert || !tls.key) throw new FaultTransportError('RELAY_TLS_INVALID', 'tls')
  } else if (tls.rejectUnauthorized === false) {
    throw new FaultTransportError('RELAY_TLS_VERIFY_REQUIRED', 'tls')
  }
}

export function createFaultRelayServer({
  boundary,
  env = process.env,
  runId,
  deploymentSha,
  identities,
  host = '127.0.0.1',
  port = 0,
  tls = null,
  maxConnections = 64,
  maxMessageBytes = 8192,
  authTimeoutMs = 2000,
  idleTimeoutMs = 30000,
  shutdownGraceMs = 1000,
  onEvent = null,
} = {}) {
  assertStagingMockGuard({ boundary, env })
  expectId(runId, 'runId', 'INVALID_CONFIG')
  expectSha(deploymentSha, 'deploymentSha', 'INVALID_CONFIG')
  if (typeof host !== 'string' || !host || host.length > 253) throw new FaultTransportError('INVALID_CONFIG', 'host')
  if (!isLoopbackHost(host) && !tls) throw new FaultTransportError('RELAY_TLS_REQUIRED', 'host')
  if (tls) validateTlsOptions(tls, { server: true })
  expectInteger(port, 'port', 0, 65535, 'INVALID_CONFIG')
  validateLimits({ maxConnections, maxMessageBytes, authTimeoutMs, idleTimeoutMs, shutdownGraceMs })
  if (onEvent !== null && typeof onEvent !== 'function') throw new FaultTransportError('INVALID_CONFIG', 'onEvent')
  if (!Array.isArray(identities) || identities.length === 0) {
    throw new FaultTransportError('INVALID_CONFIG', 'identities')
  }

  const credentials = new Map()
  for (const identity of identities) {
    const credential = credentialFrom(identity, deploymentSha)
    const key = identityKey(credential.identity)
    if (credentials.has(key)) throw new FaultTransportError('DUPLICATE_IDENTITY')
    for (const existing of credentials.values()) {
      if (timingSafeEqual(existing.digest, credential.digest)) throw new FaultTransportError('DUPLICATE_TOKEN')
    }
    credentials.set(key, credential)
  }

  const listeners = new Set(onEvent ? [onEvent] : [])
  const events = []
  const sockets = new Set()
  const connections = new Map()
  let server = null
  let listening = false
  let closing = false
  let closed = false
  let closePromise = null
  let listenHost = null
  let listenPort = null
  let sequence = 0

  function emitEvent(state, message) {
    const identity = state.identity
    const record = Object.freeze({
      ...message,
      runId,
      deploymentSha,
      revision: identity.revision,
      role: identity.role,
      replicaId: identity.replicaId,
      instanceId: identity.instanceId,
      sequence: ++sequence,
      receivedAt: new Date().toISOString(),
      source: 'relay',
    })
    events.push(record)
    for (const listener of listeners) {
      try {
        listener(record)
      } catch {
        // A controller listener failure must not corrupt relay ordering or state.
      }
    }
  }

  function removeConnection(state) {
    if (state.key && connections.get(state.key) === state) connections.delete(state.key)
  }

  function cancelPendingWrites(state) {
    for (const pending of [...state.pendingWrites]) pending.cancel()
    state.pendingWrites.clear()
  }

  function failConnection(state, code) {
    if (state.rejecting || state.socket.destroyed) return
    state.rejecting = true
    state.closed = true
    state.buffer = Buffer.alloc(0)
    removeConnection(state)
    cancelPendingWrites(state)
    const socket = state.socket
    try {
      socket.end(JSON.stringify({ kind: 'error', version: FAULT_TRANSPORT_VERSION, code }) + '\n')
    } catch {
      socket.destroy()
    }
    const timer = setTimeout(() => {
      if (!socket.destroyed) socket.destroy()
    }, 200)
    socket.once('close', () => clearTimeout(timer))
  }

  function handleHello(state, frame) {
    try {
      if (!isPlainObject(frame) || frame.kind !== 'hello') throw new FaultTransportError('INVALID_HELLO')
      checkKeys(frame,
        ['kind', 'version', 'token', 'runId', ...IDENTITY_FIELDS], [], 'INVALID_HELLO')
      if (frame.version !== FAULT_TRANSPORT_VERSION) throw new FaultTransportError('INVALID_HELLO', 'version')
      try {
        expectToken(frame.token)
        expectId(frame.runId, 'runId')
        expectRole(frame.role)
        expectId(frame.replicaId, 'replicaId')
        expectId(frame.instanceId, 'instanceId')
        expectSha(frame.revision, 'revision')
      } catch {
        throw new FaultTransportError('INVALID_HELLO')
      }
      const digest = sha256(frame.token)
      let matched = null
      for (const credential of credentials.values()) {
        if (timingSafeEqual(credential.digest, digest)) matched = credential
      }
      if (!matched) {
        failConnection(state, 'UNAUTHORIZED')
        return
      }
      if (frame.runId !== runId || !sameIdentity(frame, matched.identity)) {
        failConnection(state, 'IDENTITY_MISMATCH')
        return
      }
      const key = identityKey(matched.identity)
      const existing = connections.get(key)
      if (existing && existing !== state && !existing.closed && !existing.socket.destroyed) {
        failConnection(state, 'DUPLICATE_IDENTITY_CONNECTION')
        return
      }
      state.authed = true
      state.identity = matched.identity
      state.key = key
      connections.set(key, state)
      state.socket.setTimeout(idleTimeoutMs)
      const helloOk = {
        kind: 'hello-ok',
        version: FAULT_TRANSPORT_VERSION,
        runId,
        deploymentSha,
        identity: { ...matched.identity },
      }
      state.socket.write(JSON.stringify(helloOk) + '\n')
    } catch (error) {
      failConnection(state, error instanceof FaultTransportError ? error.code : 'INVALID_HELLO')
    }
  }

  function handleEventFrame(state, frame) {
    try {
      if (frame.kind !== 'event') throw new FaultTransportError('INVALID_FRAME')
      checkKeys(frame,
        ['kind', 'version', 'runId', ...IDENTITY_FIELDS, 'message'], [], 'INVALID_FRAME')
      if (frame.version !== FAULT_TRANSPORT_VERSION) throw new FaultTransportError('INVALID_FRAME', 'version')
      const identity = state.identity
      if (frame.runId !== runId || frame.role !== identity.role ||
          frame.replicaId !== identity.replicaId || frame.instanceId !== identity.instanceId ||
          frame.revision !== identity.revision) {
        throw new FaultTransportError('IDENTITY_MISMATCH')
      }
      validateMessage(frame.message, { direction: 'event', role: identity.role })
      emitEvent(state, frame.message)
    } catch (error) {
      failConnection(state, error instanceof FaultTransportError ? error.code : 'INVALID_FRAME')
    }
  }

  function handleData(state, chunk) {
    if (state.rejecting || state.closed) return
    state.buffer = state.buffer.length ? Buffer.concat([state.buffer, chunk]) : chunk
    while (!state.rejecting && !state.closed) {
      const newline = state.buffer.indexOf(0x0a)
      if (newline < 0) {
        if (state.buffer.length > maxMessageBytes) failConnection(state, 'MESSAGE_TOO_LARGE')
        return
      }
      if (newline > maxMessageBytes) {
        failConnection(state, 'MESSAGE_TOO_LARGE')
        return
      }
      let line = state.buffer.subarray(0, newline)
      state.buffer = state.buffer.subarray(newline + 1)
      if (line.length > 0 && line[line.length - 1] === 0x0d) line = line.subarray(0, line.length - 1)
      if (line.length === 0) {
        failConnection(state, 'INVALID_JSON')
        return
      }
      let frame
      try {
        frame = JSON.parse(line.toString('utf8'))
      } catch {
        failConnection(state, 'INVALID_JSON')
        return
      }
      if (!isPlainObject(frame)) {
        failConnection(state, 'INVALID_FRAME')
        return
      }
      if (!state.authed) handleHello(state, frame)
      else handleEventFrame(state, frame)
    }
  }

  function attachSocket(socket) {
    const state = {
      socket,
      buffer: Buffer.alloc(0),
      authed: false,
      closed: false,
      rejecting: false,
      identity: null,
      key: null,
      pendingWrites: new Set(),
    }
    sockets.add(socket)
    socket.on('error', () => {})
    socket.on('close', () => {
      state.closed = true
      removeConnection(state)
      cancelPendingWrites(state)
      sockets.delete(socket)
    })
    socket.on('timeout', () => {
      if (state.closed) return
      failConnection(state, state.authed ? 'IDLE_TIMEOUT' : 'AUTH_TIMEOUT')
    })
    socket.on('data', (chunk) => handleData(state, chunk))
    socket.setTimeout(authTimeoutMs)
    socket.setKeepAlive(true, 1000)
  }

  function handleConnection(socket) {
    if (closing || closed) {
      socket.destroy()
      return
    }
    if (sockets.size >= maxConnections) {
      try {
        socket.end(JSON.stringify({ kind: 'error', version: FAULT_TRANSPORT_VERSION, code: 'TOO_MANY_CONNECTIONS' }) + '\n')
      } catch {
        socket.destroy()
      }
      const timer = setTimeout(() => {
        if (!socket.destroyed) socket.destroy()
      }, 200)
      socket.once('close', () => clearTimeout(timer))
      socket.on('error', () => {})
      return
    }
    attachSocket(socket)
  }

  async function listen() {
    if (closing || closed) throw new FaultTransportError('RELAY_CLOSED')
    if (listening) return { host: listenHost, port: listenPort }
    const listener = (socket) => handleConnection(socket)
    const instance = tls ? createTlsServer(tls, listener) : createNetServer(listener)
    await new Promise((resolve, reject) => {
      const onError = (error) => {
        instance.off('listening', onListening)
        reject(new FaultTransportError('RELAY_LISTEN_FAILED', safeErrorDetail(error)))
      }
      const onListening = () => {
        instance.off('error', onError)
        resolve()
      }
      instance.once('error', onError)
      instance.once('listening', onListening)
      instance.listen(port, host)
    })
    instance.on('error', () => {})
    server = instance
    listening = true
    const address = instance.address()
    listenHost = typeof address === 'object' && address ? address.address : host
    listenPort = typeof address === 'object' && address ? address.port : port
    return { host: listenHost, port: listenPort }
  }

  async function dispatch(target, message, metadata = {}) {
    if (closing || closed) throw new FaultTransportError('RELAY_CLOSED')
    if (!listening) throw new FaultTransportError('RELAY_NOT_LISTENING')
    checkKeys(target, IDENTITY_FIELDS, [], 'INVALID_TARGET')
    validateIdentityFields(target)
    if (metadata !== undefined) checkKeys(metadata, [], CORRELATION_FIELDS, 'INVALID_COMMAND')
    validateMessage(message, { direction: 'command', role: target.role })
    for (const field of CORRELATION_FIELDS) {
      if (Object.hasOwn(metadata, field)) {
        expectId(metadata[field], field, 'INVALID_COMMAND')
        if (Object.hasOwn(message, field)) throw new FaultTransportError('INVALID_COMMAND', field)
      }
    }
    const key = identityKey(target)
    if (!credentials.has(key)) throw new FaultTransportError('TARGET_NOT_AUTHORIZED', 'identity')
    const connection = connections.get(key)
    if (!connection || connection.closed || connection.rejecting ||
        connection.socket.destroyed || !connection.socket.writable) {
      throw new FaultTransportError('TARGET_NOT_CONNECTED', 'identity')
    }
    const merged = { ...message, ...metadata }
    const currentSequence = ++sequence
    const requestId = merged.requestId ?? `cmd-${currentSequence}`
    const finalMessage = { ...merged, requestId }
    validateMessage(finalMessage, { direction: 'command', role: target.role })
    const frame = {
      kind: 'command',
      version: FAULT_TRANSPORT_VERSION,
      runId,
      role: target.role,
      replicaId: target.replicaId,
      instanceId: target.instanceId,
      revision: target.revision,
      sequence: currentSequence,
      message: finalMessage,
    }
    const line = JSON.stringify(frame) + '\n'
    const sentAt = new Date().toISOString()
    try {
      await new Promise((resolve, reject) => {
        let settled = false
        let finish
        const pending = { cancel: () => finish(true) }
        finish = (error) => {
          if (settled) return
          settled = true
          connection.pendingWrites.delete(pending)
          if (error) reject(new FaultTransportError('DELIVERY_FAILED'))
          else resolve()
        }
        connection.pendingWrites.add(pending)
        if (connection.socket.destroyed || !connection.socket.writable) {
          finish(true)
          return
        }
        try {
          connection.socket.write(line, (error) => finish(error))
        } catch {
          finish(true)
        }
      })
    } catch (error) {
      if (!connection.socket.destroyed) connection.socket.destroy()
      throw error
    }
    return Object.freeze({
      sequence: currentSequence,
      requestId,
      runId,
      deploymentSha,
      revision: target.revision,
      role: target.role,
      replicaId: target.replicaId,
      instanceId: target.instanceId,
      sentAt,
      message: Object.freeze({ ...finalMessage }),
    })
  }

  function subscribe(listener) {
    if (typeof listener !== 'function') throw new FaultTransportError('INVALID_CONFIG', 'onEvent')
    listeners.add(listener)
    return () => listeners.delete(listener)
  }

  function authorizeInstance(identity) {
    if (closing || closed) throw new FaultTransportError('RELAY_CLOSED')
    const credential = credentialFrom(identity, deploymentSha)
    const key = identityKey(credential.identity)
    if (credentials.has(key)) throw new FaultTransportError('IDENTITY_EXISTS')
    for (const existing of credentials.values()) {
      if (timingSafeEqual(existing.digest, credential.digest)) throw new FaultTransportError('DUPLICATE_TOKEN')
    }
    credentials.set(key, credential)
    return { ...credential.identity }
  }

  function retireInstance(target) {
    if (closing || closed) throw new FaultTransportError('RELAY_CLOSED')
    checkKeys(target, ['replicaId', 'instanceId'], [], 'INVALID_TARGET')
    expectId(target.replicaId, 'replicaId', 'INVALID_TARGET')
    expectId(target.instanceId, 'instanceId', 'INVALID_TARGET')
    let retired = 0
    for (const [key, credential] of credentials) {
      if (credential.identity.replicaId !== target.replicaId ||
          credential.identity.instanceId !== target.instanceId) continue
      credentials.delete(key)
      retired++
      const connection = connections.get(key)
      if (connection) {
        connections.delete(key)
        failConnection(connection, 'IDENTITY_RETIRED')
      }
    }
    return retired
  }

  function close() {
    if (closePromise) return closePromise
    closePromise = (async () => {
      closing = true
      if (!server) {
        closed = true
        closing = false
        return
      }
      const instance = server
      const closeLine = JSON.stringify({
        kind: 'close', version: FAULT_TRANSPORT_VERSION, code: 'RELAY_CLOSED',
      }) + '\n'
      const waits = [...sockets].map((socket) => new Promise((resolve) => {
        if (socket.destroyed) {
          resolve()
          return
        }
        let done = false
        const finish = () => {
          if (done) return
          done = true
          clearTimeout(timer)
          resolve()
        }
        const timer = setTimeout(() => {
          if (!socket.destroyed) socket.destroy()
        }, shutdownGraceMs)
        socket.once('close', finish)
        try {
          socket.end(closeLine)
        } catch {
          socket.destroy()
        }
      }))
      await Promise.all([
        new Promise((resolve) => instance.close(() => resolve())),
        ...waits,
      ])
      for (const socket of sockets) if (!socket.destroyed) socket.destroy()
      listening = false
      closed = true
      closing = false
    })()
    return closePromise
  }

  return {
    get host() { return listenHost },
    get port() { return listenPort },
    get listening() { return listening },
    get events() { return [...events] },
    listen,
    dispatch,
    onEvent: subscribe,
    authorizeInstance,
    retireInstance,
    close,
    connections() {
      return [...connections.values()]
        .map((connection) => ({ ...connection.identity }))
        .sort((left, right) => identityKey(left).localeCompare(identityKey(right)))
    },
  }
}

export function keeperTransportMode(env = process.env) {
  const mode = env?.[KEEPER_ENV.transport]
  if (mode === undefined || mode === '') {
    const configured = Object.entries(KEEPER_ENV)
      .filter(([name]) => name !== 'transport')
      .some(([, key]) => env?.[key] !== undefined && env?.[key] !== '')
    if (configured) throw new FaultTransportError('RELAY_CONFIG_INVALID', KEEPER_ENV.transport)
    return 'ipc'
  }
  if (mode === 'relay') return 'relay'
  throw new FaultTransportError('RELAY_CONFIG_INVALID', KEEPER_ENV.transport)
}

export function resolveKeeperRelayEnv(env = process.env) {
  if (keeperTransportMode(env) !== 'relay') throw new FaultTransportError('RELAY_CONFIG_INVALID', KEEPER_ENV.transport)
  const read = (name, field) => {
    const value = env?.[name]
    if (typeof value !== 'string' || value === '') throw new FaultTransportError('RELAY_CONFIG_MISSING', field)
    return value
  }
  const host = read(KEEPER_ENV.host, KEEPER_ENV.host)
  const caFile = env?.[KEEPER_ENV.caFile]
  if (!isLoopbackHost(host) && !caFile?.trim()) throw new FaultTransportError('RELAY_TLS_REQUIRED', 'host')
  if (caFile !== undefined && !caFile.trim()) throw new FaultTransportError('RELAY_CONFIG_INVALID', 'caFile')
  const portText = read(KEEPER_ENV.port, KEEPER_ENV.port)
  if (!/^[0-9]{1,5}$/.test(portText)) throw new FaultTransportError('RELAY_CONFIG_INVALID', KEEPER_ENV.port)
  const port = Number(portText)
  if (!Number.isSafeInteger(port) || port < 1 || port > 65535) {
    throw new FaultTransportError('RELAY_CONFIG_INVALID', KEEPER_ENV.port)
  }
  const token = read(KEEPER_ENV.token, KEEPER_ENV.token)
  try {
    expectToken(token)
  } catch {
    throw new FaultTransportError('INVALID_TOKEN', KEEPER_ENV.token)
  }
  const runId = read(KEEPER_ENV.runId, KEEPER_ENV.runId)
  const role = read(KEEPER_ENV.role, KEEPER_ENV.role)
  const replicaId = read(KEEPER_ENV.replicaId, KEEPER_ENV.replicaId)
  const instanceId = read(KEEPER_ENV.instanceId, KEEPER_ENV.instanceId)
  const revision = read(KEEPER_ENV.revision, KEEPER_ENV.revision)
  try {
    expectId(runId, 'runId')
    expectRole(role)
    expectId(replicaId, 'replicaId')
    expectId(instanceId, 'instanceId')
    expectSha(revision, 'revision')
  } catch {
    throw new FaultTransportError('RELAY_CONFIG_INVALID', 'identity')
  }
  return {
    host,
    port,
    token,
    ...(caFile ? { caFile } : {}),
    identity: { runId, role, replicaId, instanceId, revision },
  }
}

export async function connectKeeperRelayTransport({
  boundary,
  env = process.env,
  host,
  port,
  token,
  identity,
  tls = null,
  unref = false,
  maxMessageBytes = 8192,
  connectTimeoutMs = 5000,
} = {}) {
  assertStagingMockGuard({ boundary, env })
  if (typeof host !== 'string' || !host) throw new FaultTransportError('INVALID_CONFIG', 'host')
  if (!isLoopbackHost(host) && !tls) throw new FaultTransportError('RELAY_TLS_REQUIRED', 'host')
  if (tls) validateTlsOptions(tls, { server: false })
  expectInteger(port, 'port', 1, 65535, 'INVALID_CONFIG')
  expectToken(token)
  checkKeys(identity, CLIENT_IDENTITY_FIELDS, [], 'INVALID_IDENTITY')
  validateIdentityFields(identity, { includeRunId: true })
  expectInteger(maxMessageBytes, 'maxMessageBytes', 64, 65536)
  expectInteger(connectTimeoutMs, 'connectTimeoutMs', 20, 60000)
  const boundIdentity = Object.freeze({ ...identity })

  return await new Promise((resolve, reject) => {
    let phase = 'connecting'
    let readyResolved = false
    let readyRejected = false
    let explicitClose = false
    let failureCode = null
    let closeCode = null
    let buffer = Buffer.alloc(0)
    const listeners = []
    const undelivered = []
    const pendingWrites = new Set()
    let closedResolve
    const closed = new Promise((resolveClosed) => { closedResolve = resolveClosed })
    let connectTimer = null

    const socket = tls
      ? tlsConnect({ ...tls, host, port })
      : netConnect({ host, port })

    function rejectReady(error) {
      if (readyResolved || readyRejected) return
      readyRejected = true
      clearTimeout(connectTimer)
      reject(error)
    }

    function resolveReady() {
      if (readyResolved || readyRejected) return
      readyResolved = true
      clearTimeout(connectTimer)
      resolve(transport)
    }

    function failProtocol(code) {
      if (!failureCode) failureCode = code
      if (phase !== 'open' && phase !== 'closing') phase = 'failed'
      if (!socket.destroyed) socket.destroy()
    }

    function deliver(message, meta) {
      if (listeners.length === 0) {
        undelivered.push({ message, meta })
        return
      }
      for (const listener of listeners) {
        try {
          listener(message, meta)
        } catch {
          // Keep protocol processing independent from a listener bug.
        }
      }
    }

    function handleOpenFrame(frame) {
      if (!isPlainObject(frame)) {
        failProtocol('INVALID_FRAME')
        return
      }
      if (frame.kind === 'command') {
        try {
          checkKeys(frame,
            ['kind', 'version', 'runId', ...IDENTITY_FIELDS, 'sequence', 'message'], [], 'INVALID_FRAME')
          if (frame.version !== FAULT_TRANSPORT_VERSION) throw new FaultTransportError('INVALID_FRAME', 'version')
          if (frame.runId !== boundIdentity.runId || frame.role !== boundIdentity.role ||
              frame.replicaId !== boundIdentity.replicaId || frame.instanceId !== boundIdentity.instanceId ||
              frame.revision !== boundIdentity.revision) {
            throw new FaultTransportError('IDENTITY_MISMATCH')
          }
          if (!Number.isSafeInteger(frame.sequence) || frame.sequence < 1) {
            throw new FaultTransportError('INVALID_FRAME', 'sequence')
          }
          validateMessage(frame.message, { direction: 'command', role: boundIdentity.role })
          deliver(frame.message, Object.freeze({
            sequence: frame.sequence,
            receivedAt: new Date().toISOString(),
          }))
        } catch (error) {
          failProtocol(error instanceof FaultTransportError ? error.code : 'INVALID_FRAME')
        }
        return
      }
      if (frame.kind === 'error') {
        try {
          checkKeys(frame, ['kind', 'version', 'code'], [], 'INVALID_FRAME')
          if (frame.version !== FAULT_TRANSPORT_VERSION || typeof frame.code !== 'string' ||
              !ERROR_CODE_PATTERN.test(frame.code)) {
            throw new FaultTransportError('INVALID_FRAME')
          }
          closeCode = frame.code
        } catch {
          closeCode = 'RELAY_ERROR'
        }
        if (!socket.destroyed) socket.destroy()
        return
      }
      if (frame.kind === 'close') {
        try {
          checkKeys(frame, ['kind', 'version', 'code'], [], 'INVALID_FRAME')
          if (frame.version !== FAULT_TRANSPORT_VERSION || typeof frame.code !== 'string' ||
              !ERROR_CODE_PATTERN.test(frame.code)) {
            throw new FaultTransportError('INVALID_FRAME')
          }
          closeCode = frame.code
        } catch {
          closeCode = 'RELAY_CLOSED'
        }
        if (!socket.destroyed) socket.destroy()
        return
      }
      failProtocol('INVALID_FRAME')
    }

    function handleHandshakeFrame(frame) {
      if (!isPlainObject(frame)) {
        failProtocol('INVALID_FRAME')
        return
      }
      if (frame.kind === 'error') {
        try {
          checkKeys(frame, ['kind', 'version', 'code'], [], 'INVALID_FRAME')
          if (frame.version !== FAULT_TRANSPORT_VERSION || typeof frame.code !== 'string' ||
              !ERROR_CODE_PATTERN.test(frame.code)) {
            throw new FaultTransportError('INVALID_FRAME')
          }
          failureCode = frame.code
        } catch {
          failureCode = 'RELAY_ERROR'
        }
        if (!socket.destroyed) socket.destroy()
        return
      }
      if (frame.kind !== 'hello-ok') {
        failProtocol('INVALID_FRAME')
        return
      }
      try {
        checkKeys(frame, ['kind', 'version', 'runId', 'deploymentSha', 'identity'], [], 'INVALID_FRAME')
        if (frame.version !== FAULT_TRANSPORT_VERSION) throw new FaultTransportError('INVALID_FRAME', 'version')
        if (frame.runId !== boundIdentity.runId || frame.deploymentSha !== boundIdentity.revision) {
          throw new FaultTransportError('IDENTITY_MISMATCH')
        }
        checkKeys(frame.identity, IDENTITY_FIELDS, [], 'INVALID_FRAME')
        validateIdentityFields(frame.identity)
        if (!sameIdentity(frame.identity, boundIdentity)) throw new FaultTransportError('IDENTITY_MISMATCH')
        phase = 'open'
        resolveReady()
        if (unref) socket.unref()
      } catch (error) {
        failureCode = error instanceof FaultTransportError ? error.code : 'INVALID_FRAME'
        if (!socket.destroyed) socket.destroy()
      }
    }

    function handleData(chunk) {
      if (socket.destroyed) return
      buffer = buffer.length ? Buffer.concat([buffer, chunk]) : chunk
      while (!socket.destroyed) {
        const newline = buffer.indexOf(0x0a)
        if (newline < 0) {
          if (buffer.length > maxMessageBytes) failProtocol('MESSAGE_TOO_LARGE')
          return
        }
        if (newline > maxMessageBytes) {
          failProtocol('MESSAGE_TOO_LARGE')
          return
        }
        let line = buffer.subarray(0, newline)
        buffer = buffer.subarray(newline + 1)
        if (line.length > 0 && line[line.length - 1] === 0x0d) line = line.subarray(0, line.length - 1)
        if (line.length === 0) {
          failProtocol('INVALID_JSON')
          return
        }
        let frame
        try {
          frame = JSON.parse(line.toString('utf8'))
        } catch {
          failProtocol('INVALID_JSON')
          return
        }
        if (phase === 'open') handleOpenFrame(frame)
        else handleHandshakeFrame(frame)
      }
    }

    const transport = {
      identity: boundIdentity,
      closed,
      onMessage(listener) {
        if (typeof listener !== 'function') throw new FaultTransportError('INVALID_CONFIG', 'listener')
        listeners.push(listener)
        while (undelivered.length > 0 && listeners.length > 0) {
          const item = undelivered.shift()
          for (const current of [...listeners]) {
            try {
              current(item.message, item.meta)
            } catch {
              // Listener failures stay isolated from the transport loop.
            }
          }
        }
        return () => {
          const index = listeners.indexOf(listener)
          if (index >= 0) listeners.splice(index, 1)
        }
      },
      send(message) {
        return new Promise((resolveSend, rejectSend) => {
          if (phase !== 'open' || socket.destroyed || !socket.writable) {
            rejectSend(new FaultTransportError('TRANSPORT_CLOSED'))
            return
          }
          try {
            validateMessage(message, { direction: 'event', role: boundIdentity.role })
          } catch (error) {
            rejectSend(error)
            return
          }
          const frame = {
            kind: 'event',
            version: FAULT_TRANSPORT_VERSION,
            runId: boundIdentity.runId,
            role: boundIdentity.role,
            replicaId: boundIdentity.replicaId,
            instanceId: boundIdentity.instanceId,
            revision: boundIdentity.revision,
            message,
          }
          const line = JSON.stringify(frame) + '\n'
          if (Buffer.byteLength(line, 'utf8') - 1 > maxMessageBytes) {
            rejectSend(new FaultTransportError('MESSAGE_TOO_LARGE'))
            return
          }
          const pending = {
            reject: (error) => rejectSend(error),
          }
          pendingWrites.add(pending)
          let settled = false
          const finish = (error) => {
            if (settled) return
            settled = true
            pendingWrites.delete(pending)
            if (error) rejectSend(new FaultTransportError('DELIVERY_FAILED'))
            else resolveSend()
          }
          try {
            socket.write(line, (error) => finish(error))
          } catch {
            finish(true)
          }
        })
      },
      async close() {
        if (!explicitClose) {
          explicitClose = true
          if (phase === 'open') phase = 'closing'
          if (!closeCode) closeCode = 'CLIENT_CLOSED'
          if (!socket.destroyed) socket.destroy()
        }
        await closed
      },
    }

    connectTimer = setTimeout(() => {
      failProtocol('RELAY_CONNECT_TIMEOUT')
    }, connectTimeoutMs)

    socket.on('error', () => {})
    socket.on(tls ? 'secureConnect' : 'connect', () => {
      if (phase !== 'connecting') return
      phase = 'authenticating'
      const hello = {
        kind: 'hello',
        version: FAULT_TRANSPORT_VERSION,
        token,
        runId: boundIdentity.runId,
        role: boundIdentity.role,
        replicaId: boundIdentity.replicaId,
        instanceId: boundIdentity.instanceId,
        revision: boundIdentity.revision,
      }
      try {
        socket.write(JSON.stringify(hello) + '\n')
      } catch {
        failProtocol('RELAY_CONNECT_FAILED')
      }
    })
    socket.on('data', (chunk) => handleData(chunk))
    socket.on('close', () => {
      clearTimeout(connectTimer)
      const code = closeCode ?? failureCode ?? (explicitClose ? 'CLIENT_CLOSED' : 'RELAY_CONNECT_FAILED')
      const info = Object.freeze({
        code,
        reason: code,
        unexpected: !explicitClose,
        phase,
      })
      for (const pending of [...pendingWrites]) {
        pending.reject(new FaultTransportError('TRANSPORT_CLOSED'))
      }
      pendingWrites.clear()
      if (!readyResolved && !readyRejected) {
        rejectReady(new FaultTransportError(failureCode ?? (code === 'CLIENT_CLOSED' ? code : code.startsWith('RELAY_') ? code : 'RELAY_CONNECT_FAILED')))
      }
      closedResolve(info)
    })
  })
}

export async function connectKeeperRelayFromEnv(env = process.env, { unref = false } = {}) {
  const { caFile, ...config } = resolveKeeperRelayEnv(env)
  assertStagingMockGuard({ boundary: FAULT_TRANSPORT_BOUNDARY, env })
  let tls
  if (caFile) {
    try {
      const text = await readFile(caFile, 'utf8')
      const roots = text.match(/-----BEGIN CERTIFICATE-----[\s\S]+?-----END CERTIFICATE-----/g) ?? []
      if (!roots.length || roots.some((pem) => !new X509Certificate(pem).ca)) throw new Error()
      tls = { ca: roots, rejectUnauthorized: true }
    } catch {
      throw new FaultTransportError('RELAY_TLS_INVALID', 'caFile')
    }
  }
  return await connectKeeperRelayTransport({
    boundary: FAULT_TRANSPORT_BOUNDARY,
    env,
    ...config,
    tls,
    unref,
  })
}

let keeperSignalSink = null

export function setKeeperSignalSink(sink) {
  if (typeof sink !== 'function') throw new FaultTransportError('INVALID_CONFIG', 'sink')
  keeperSignalSink = sink
}

export function sendKeeperSignal(message) {
  if (!keeperSignalSink) throw new FaultTransportError('KEEPER_TRANSPORT_UNAVAILABLE')
  const result = keeperSignalSink(message)
  if (result && typeof result.catch === 'function') result.catch(() => {})
  return result
}
