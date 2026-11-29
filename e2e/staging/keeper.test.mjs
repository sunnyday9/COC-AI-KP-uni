import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { on } from 'node:events'
import { test } from 'node:test'

const fixture = new URL('./keeper.mjs', import.meta.url)
const workerScript = String.raw`
  const { runKpTurn } = await import(${JSON.stringify(fixture.href)})
  process.on('message', async (message) => {
    if (message.type === 'probe') {
      // The selected paced IDs take at most 100 ms without a fault hold.
      await new Promise((resolve) => setTimeout(resolve, 500))
      process.send({ type: 'still_running' })
      return
    }
    if (message.type !== 'turn') return
    try {
      await runKpTurn(1, { messages: [{ role: 'user', content: message.content }] }, {
        mutatorFactory: () => ({
          updateCharacterHP: (amount) => process.send({ type: 'hp', amount }),
        }),
        handlers: { onEnd: () => process.send({ type: 'ended' }) },
      })
    } catch (error) {
      process.send({ type: 'test_error', name: error.name, message: error.message })
    }
  })
  process.send({ type: 'ready' })
`

async function startKeeper(t) {
  const child = spawn(process.execPath, [
    '--import', import.meta.resolve('tsx'), '--input-type=module', '--eval', workerScript,
  ], {
    env: { ...process.env, AIKP_SYNTHETIC_CHILD: '1', MOCK_AI: '1', AIKP_FIXTURE_SEED: '126' },
    stdio: ['ignore', 'ignore', 'inherit', 'ipc'],
    windowsHide: true,
  })
  const closed = new Promise((resolve) => child.once('close', resolve))
  const messages = on(child, 'message', { signal: AbortSignal.timeout(10_000), close: ['close'] })
  async function stop() {
    await messages.return()
    if (child.pid && child.exitCode === null && child.signalCode === null) child.kill('SIGKILL')
    await closed
  }
  t.after(stop)
  async function nextOutcome() {
    while (true) {
      const { done, value } = await messages.next()
      assert.equal(done, false, 'Keeper fixture exited before the expected outcome')
      const [message] = value
      if (message.type !== 'provider') return message
    }
  }
  assert.deepEqual(await nextOutcome(), { type: 'ready' })
  async function assertHeld() {
    child.send({ type: 'probe' })
    assert.deepEqual(await nextOutcome(), { type: 'still_running' })
  }
  return { child, nextOutcome, assertHeld, stop }
}

test('a mixed turn holds at the armed acknowledged action even when a paced action comes later', async (t) => {
  const { child, nextOutcome, assertHeld } = await startKeeper(t)
  child.send({ type: 'arm', id: 'load-ack-0' })
  child.send({ type: 'turn', content: 'I check the lock load-ack-0\nI examine the gallery load-paced-9' })

  assert.deepEqual(await nextOutcome(), { type: 'fault', stage: 'ack', id: 'load-ack-0' })
  await assertHeld()
})

test('a mixed turn stages the rule effect before the fault and replays it on an unarmed worker', async (t) => {
  const content = 'I examine the desk load-paced-9\nI open the lock load-effect-1 load-effect-1\nI search the drawer load-paced-10'
  const armed = await startKeeper(t)
  armed.child.send({ type: 'arm', id: 'load-effect-1' })
  armed.child.send({ type: 'turn', content })
  assert.deepEqual(await armed.nextOutcome(), { type: 'hp', amount: -2 })
  assert.deepEqual(await armed.nextOutcome(), { type: 'fault', stage: 'effect', id: 'load-effect-1' })
  await armed.assertHeld()
  await armed.stop()

  const replacement = await startKeeper(t)
  replacement.child.send({ type: 'turn', content })
  assert.deepEqual(await replacement.nextOutcome(), { type: 'hp', amount: -2 })
  assert.deepEqual(await replacement.nextOutcome(), { type: 'ended' })
})
