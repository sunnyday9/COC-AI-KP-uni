export function selectWorkerFaultTarget(eligible, leases, roomWorkerId) {
  const liveRoomIds = new Set(leases
    .filter((lease) => lease.worker_id === roomWorkerId && Number(lease.lease_ms) > 0)
    .map((lease) => lease.room_id))
  const candidates = eligible.filter((person) => liveRoomIds.has(person.room))
  return candidates.find((person) => person.gateway !== 0) ?? candidates[0]
}
