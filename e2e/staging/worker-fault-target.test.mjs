import assert from 'node:assert/strict'
import test from 'node:test'
import { selectWorkerFaultTarget } from './worker-fault-target.mjs'

test('selects a room with a live lease owned by the exact worker to stop', () => {
  const stale = { room: 'rollover', gateway: 1 }
  const otherWorker = { room: 'another-worker', gateway: 1 }
  const expired = { room: 'expired', gateway: 1 }
  const healthy = { room: 'target', gateway: 0 }
  const leases = [
    { room_id: stale.room, worker_id: 'before-restart', lease_ms: 9_000 },
    { room_id: otherWorker.room, worker_id: 'another-live-worker', lease_ms: 12_000 },
    { room_id: expired.room, worker_id: 'planned-worker', lease_ms: 0 },
    { room_id: healthy.room, worker_id: 'planned-worker', lease_ms: 14_000 },
  ]

  const target = selectWorkerFaultTarget([stale, otherWorker, expired, healthy], leases, 'planned-worker')
  assert.equal(target?.room, healthy.room)
})

test('waits for a lease when the replacement has yet to own an eligible room', () => {
  const rooms = [{ room: 'previous-owner', gateway: 1 }, { room: 'unassigned', gateway: 0 }]
  const leases = [
    { room_id: rooms[0].room, worker_id: 'before-restart', lease_ms: 6_000 },
    { room_id: rooms[1].room, worker_id: null, lease_ms: null },
  ]

  assert.equal(selectWorkerFaultTarget(rooms, leases, 'replacement'), undefined)
})

test('prefers an applicable room away from the drained gateway', () => {
  const rooms = [{ room: 'same-gateway', gateway: 0 }, { room: 'other-gateway', gateway: 1 }]
  const leases = rooms.map(({ room }) => ({ room_id: room, worker_id: 'planned-worker', lease_ms: 14_000 }))

  assert.equal(selectWorkerFaultTarget(rooms, leases, 'planned-worker')?.room, 'other-gateway')
})
