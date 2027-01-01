import assert from 'node:assert/strict'
import { once } from 'node:events'
import { createServer } from 'node:http'
import { test } from 'node:test'
import { observeCatalogPage } from './catalog-observation.mjs'

const gateway = { index: 1, replicaId: 'gateway-1', instanceId: 'gateway-1-before-failure' }
const atFor = (ms) => new Date(Date.UTC(2027, 0, 1) + ms).toISOString()
const privateDetail = 'catalog-fixture-private-detail'

test('catalog evidence distinguishes a socket failure, deadline, and HTTP error', { timeout: 10_000 }, async (t) => {
  const waitForTimeoutRequest = Promise.withResolvers()
  const server = createServer((request, response) => {
    if (request.url === '/reset') {
      request.socket.destroy()
      return
    }
    if (request.url === '/timeout') {
      waitForTimeoutRequest.resolve()
      return
    }
    if (request.url === '/unavailable') {
      response.writeHead(503).end(privateDetail)
      return
    }
    response.writeHead(200, { 'Content-Type': 'application/json' })
    response.end(JSON.stringify({ stories: [], nextCursor: 'next-page' }))
  })
  server.listen(0, '127.0.0.1')
  t.after(async () => {
    const closed = once(server, 'close')
    server.close()
    server.closeAllConnections()
    await closed
  })
  await once(server, 'listening')
  const origin = 'http://127.0.0.1:' + server.address().port

  const reset = { requestIndex: 0 }
  assert.equal(await observeCatalogPage(reset, gateway, () => fetch(origin + '/reset'), atFor), undefined)
  assert.equal(reset.failureKind, 'transport')
  assert.ok(['UND_ERR_SOCKET', 'ECONNRESET'].includes(reset.causeCode), reset.causeCode)
  assert.equal(reset.status, null)

  const deadline = { requestIndex: 1 }
  const currentGateway = { ...gateway }
  const controller = new AbortController()
  const pending = observeCatalogPage(deadline, currentGateway, () => fetch(origin + '/timeout', {
    signal: controller.signal,
  }), atFor)
  await waitForTimeoutRequest.promise
  currentGateway.instanceId = 'gateway-1-replacement'
  controller.abort(new DOMException(privateDetail, 'TimeoutError'))
  assert.equal(await pending, undefined)
  assert.equal(deadline.failureKind, 'timeout')
  assert.equal(deadline.failure, 'TimeoutError')
  assert.equal(deadline.status, null)

  const unavailable = { requestIndex: 2 }
  assert.equal(await observeCatalogPage(unavailable, gateway, () => fetch(origin + '/unavailable'), atFor), undefined)
  assert.equal(unavailable.failureKind, 'http')
  assert.equal(unavailable.status, 503)
  assert.equal(unavailable.causeCode, null)

  for (const [index, record] of [reset, deadline, unavailable].entries()) {
    assert.equal(record.requestIndex, index)
    assert.equal(record.gateway, gateway.index)
    assert.equal(record.replicaId, gateway.replicaId)
    assert.equal(record.instanceId, gateway.instanceId)
    assert.ok(Date.parse(record.finishedAt) >= Date.parse(record.startedAt))
    assert.ok(Number.isFinite(record.elapsedMs) && record.elapsedMs >= 0)
    assert.equal(record.ms, undefined)
    assert.doesNotMatch(JSON.stringify(record), new RegExp(privateDetail))
  }

  t.diagnostic(JSON.stringify({ reset, deadline, unavailable }))

  const success = { requestIndex: 3 }
  const page = await observeCatalogPage(success, gateway, () => fetch(origin + '/ok'), atFor)
  assert.deepEqual(page, { stories: [], nextCursor: 'next-page' })
  assert.equal(success.status, 200)
  assert.equal(success.failure, undefined)
  assert.equal(success.ms, success.elapsedMs)
})

test('catalog evidence preserves unknown failures and discards raw cause details', async () => {
  const record = {}
  await observeCatalogPage(record, gateway, async () => {
    throw new TypeError(privateDetail, { cause: { code: privateDetail, message: privateDetail } })
  }, atFor)

  assert.equal(record.failure, 'TypeError')
  assert.equal(record.failureKind, 'unknown')
  assert.equal(record.causeCode, null)
  assert.equal(record.status, null)
  assert.doesNotMatch(JSON.stringify(record), new RegExp(privateDetail))
})

test('catalog evidence classifies UND_ERR_ABORTED as cancelled', async () => {
  const beforeHeaders = {}
  await observeCatalogPage(beforeHeaders, gateway, async () => {
    throw new TypeError(privateDetail, { cause: { code: 'UND_ERR_ABORTED', message: privateDetail } })
  }, atFor)
  assert.equal(beforeHeaders.failureKind, 'cancelled')
  assert.equal(beforeHeaders.causeCode, 'UND_ERR_ABORTED')
  assert.equal(beforeHeaders.status, null)
  assert.doesNotMatch(JSON.stringify(beforeHeaders), new RegExp(privateDetail))

  const afterHeaders = {}
  await observeCatalogPage(afterHeaders, gateway, async () => ({
    ok: true,
    status: 200,
    async json() {
      throw Object.assign(new Error(privateDetail), { code: 'UND_ERR_ABORTED' })
    },
  }), atFor)
  assert.equal(afterHeaders.failureKind, 'cancelled')
  assert.equal(afterHeaders.causeCode, 'UND_ERR_ABORTED')
  assert.equal(afterHeaders.status, 200)
  assert.doesNotMatch(JSON.stringify(afterHeaders), new RegExp(privateDetail))
})
