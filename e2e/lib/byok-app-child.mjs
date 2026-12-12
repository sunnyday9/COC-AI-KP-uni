import { createApp } from '../../server/src/app.ts'
import { createWsServer } from '../../server/src/ws/index.ts'
import { getDb } from '../../server/src/db/index.ts'

getDb()
const server = createApp().listen(0, '127.0.0.1', () => {
  createWsServer(server)
  if (process.send) process.send({ type: 'ready', port: server.address().port })
})

const shutdown = () => server.close(() => process.exit(0))
process.once('SIGTERM', shutdown)
process.once('SIGINT', shutdown)
process.once('disconnect', shutdown)
