import assert from 'node:assert/strict'
import { test } from 'node:test'
import { observeActionResult } from './action-results.mjs'

test('a retry frame arriving after the admission wait is still an observed wire response', () => {
  const person = { id: 5, status: new Map() }
  const action = { userId: 5, started: 100, replies: [], wireReceipts: [] }
  const frame = { actionId: 'load-paced-1', roomId: 'archive', status: 'retry', code: 'storage_unavailable' }

  observeActionResult(person, action, frame, 2, 2610)

  assert.deepEqual(action.replies, [{ status: 'retry', code: 'storage_unavailable', ms: 2510 }])
  assert.deepEqual(action.wireReceipts, [])
  assert.equal(action.ack, undefined)
  assert.equal(action.durableStatus, undefined)
  assert.deepEqual(person.status.get(frame.actionId), { ...frame, arrivedAt: 2610, gateway: 2 })
})

test('a resend keeps each observed reply and the first acknowledged receipt time', () => {
  const person = { id: 5, status: new Map() }
  const action = { userId: 5, started: 100, replies: [], wireReceipts: [] }
  const frame = { actionId: 'load-recovery-0', roomId: 'archive' }

  observeActionResult(person, action, { ...frame, status: 'busy', code: 'room_busy' }, 0, 200)
  person.status.delete(frame.actionId)
  observeActionResult(person, action, { ...frame, status: 'pending', messageId: 'a' }, 1, 300)
  observeActionResult(person, action, { ...frame, status: 'completed', messageId: 'a' }, 2, 400)

  assert.deepEqual(action.replies.map(({ status, ms }) => [status, ms]), [
    ['busy', 100], ['pending', 200], ['completed', 300],
  ])
  assert.equal(action.ack, 200)
  assert.deepEqual(action.wireReceipts, [
    { roomId: 'archive', status: 'pending', messageId: 'a' },
    { roomId: 'archive', status: 'completed', messageId: 'a' },
  ])
  assert.equal(person.status.get(frame.actionId).gateway, 2)
})
