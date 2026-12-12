import assert from 'node:assert/strict'
import { request } from 'node:http'
import { setTimeout as delay } from 'node:timers/promises'
import test from 'node:test'
import { createByokGuard } from './byok-guard.mjs'
import { startByokRelay } from './byok-relay.mjs'

const model = 'gemini-3.5-flash-lite'
const reservation = 480_000
const usageCharge = 350
const used = () => Response.json({ usage: { prompt_tokens: 1000, completion_tokens: 20, total_tokens: 1020 } })

for (const outcome of ['known usage', 'unknown usage']) {
  test(`close accounts for the disconnected 50th provider request with ${outcome}`, { timeout: 10_000 }, async t => {
    const finalRequestStarted = Promise.withResolvers()
    const finalResponse = Promise.withResolvers()
    const guard = createByokGuard({
      durationMs: 10_000, requestLimit: 50, turnLimit: 20,
      spendCapMicros: 5_000_000, requestCostMicros: reservation,
    })
    let calls = 0
    const relay = await startByokRelay({
      token: 'relay-token', guard, liveUrl: 'https://generativelanguage.googleapis.com/v1beta/openai/',
      apiKey: 'synthetic-key', model, usageEnabled: true,
      fetchImpl: async () => {
        calls++
        if (calls < 40) return used()
        if (calls < 50) return Response.json({ error: { status: 'INVALID_ARGUMENT' } }, { status: 400 })
        finalRequestStarted.resolve()
        return finalResponse.promise
      },
    })
    const url = relay.url + '/v1/chat/completions'
    const headers = { authorization: 'Bearer relay-token', 'content-type': 'application/json' }
    const body = JSON.stringify({ model, max_tokens: 128, stream: false })
    try {
      for (let index = 0; index < 49; index++) {
        const response = await fetch(url, { method: 'POST', headers, body, signal: AbortSignal.timeout(2000) })
        assert.equal(response.status, index < 39 ? 200 : 400)
        await response.arrayBuffer()
      }
      const client = request(url, { method: 'POST', headers, signal: AbortSignal.timeout(2_000) })
      const disconnected = new Promise(resolve => client.once('close', resolve))
      client.on('error', () => {})
      client.end(body)
      await Promise.race([
        finalRequestStarted.promise,
        disconnected.then(() => assert.fail('client disconnected before the 50th upstream dispatch')),
      ])
      client.destroy()
      await disconnected
      assert.equal(relay.summary().spending.pendingRequests, 1)

      const closed = relay.close().then(() => relay.summary())
      const earlySummary = await Promise.race([closed, delay(80, null)])
      assert.equal(earlySummary?.spending.pendingRequests ?? 0, 0,
        'the exit snapshot must not contain a pending 50th request')
      if (outcome === 'known usage') finalResponse.resolve(used())
      else finalResponse.reject(new Error('simulated upstream connection loss'))

      const summary = await closed
      const known = outcome === 'known usage'
      assert.equal(summary.providerRequests, 50)
      assert.equal(guard.reason, 'request_limit')
      assert.equal(summary.spending.pendingRequests, 0)
      assert.equal(summary.spending.pendingMicros, 0)
      assert.equal(summary.spending.releasedRequests, 10)
      assert.equal(summary.spending.settledRequests, known ? 40 : 39)
      assert.equal(summary.usage.usageEstimateRequests, known ? 40 : 39)
      assert.equal(summary.spending.settledMicros, (known ? 40 : 39) * usageCharge)
      assert.equal(summary.spending.unknownRequests, known ? 0 : 1)
      assert.equal(summary.spending.unknownMicros, known ? 0 : reservation)
      assert.equal(summary.spending.committedMicros, summary.spending.settledMicros + summary.spending.unknownMicros)
      await relay.close()
      assert.deepEqual(relay.summary(), summary)
      t.diagnostic(JSON.stringify({ outcome, providerRequests: summary.providerRequests, ...summary.spending }))
    } finally {
      finalResponse.resolve(used())
      await relay.close()
    }
  })
}
