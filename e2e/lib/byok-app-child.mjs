import { createApp } from '../../server/src/app.ts'
import { createWsServer } from '../../server/src/ws/index.ts'
import { getDb } from '../../server/src/db/index.ts'

getDb()
if (process.env.STAGING_BYOK_REGRESSION_FIXTURE === '1' && process.send) {
  process.on('message', async ({ type, roomId, userId } = {}) => {
    if (type !== 'seed_summary') return
    try {
      const { getOrCreateRoom } = await import('../../server/src/services/roomService.ts')
      const owner = getDb().prepare('SELECT owner_id FROM rooms WHERE room_id = ?').get(roomId)
      if (owner?.owner_id !== userId) throw new Error('fixture room owner mismatch')
      const room = await getOrCreateRoom(roomId, userId, 'Synthetic Investigator')
      if (room.getMessages().length || room.turnCount !== 0) throw new Error('summary fixture needs a new room')
      const characterId = room.getCharacters().keys().next().value
      const sheet = room.getCharacters().get(characterId)
      if (!sheet) throw new Error('summary fixture needs a character')
      room.patchCharacter(characterId, {
        derived: { ...sheet.derived, hp: 0, mp: 3, san: 24 },
        hasMajorWound: true, isDying: true, insanityState: 'indefinite',
      })
      const author = { userId, roleName: 'fixture' }
      for (let t = 0; t < 9; t++) {
        const playerName = t % 2 ? 'Bob' : 'Alice'
        room.appendMessage({ id: `summary-seed-player-${t}`, timestamp: t, role: 'player',
          playerName, content: `预置档案线索 ${t}` }, author)
        room.appendMessage({ id: `summary-seed-kp-${t}`, timestamp: t, role: 'kp',
          content: `预置调查经过 ${t}` }, author)
      }
      for (let i = 0; i < 22; i++) {
        room.appendMessage({ id: `summary-seed-tool-${i}`, timestamp: i + 9, role: 'system',
          content: `预置检定记录 ${i}` }, author)
      }
      // The periodic trigger uses an in-memory counter. Prime it only in this test child.
      room.turnCount = 9
      await room.persistSnapshot()
      process.send({ type: 'summary_seeded' })
    } catch {
      process.send({ type: 'summary_seed_failed' })
    }
  })
}

const server = createApp().listen(0, '127.0.0.1', () => {
  createWsServer(server)
  if (process.send) process.send({ type: 'ready', port: server.address().port })
})

const shutdown = () => server.close(() => process.exit(0))
process.once('SIGTERM', shutdown)
process.once('SIGINT', shutdown)
process.once('disconnect', shutdown)
