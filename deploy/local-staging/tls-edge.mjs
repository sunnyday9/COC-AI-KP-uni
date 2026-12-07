import { readFileSync } from 'node:fs'
import { createConnection } from 'node:net'
import { createServer } from 'node:tls'

const tls = {
  cert: readFileSync('/tls/cert.pem'),
  key: readFileSync('/tls/key.pem'),
}
for (const [port, gateway] of [[3443, 'gateway-a'], [3444, 'gateway-b']]) {
  const server = createServer(tls, client => {
    const upstream = createConnection({ host: gateway, port: 3000 })
    client.on('error', () => upstream.destroy())
    upstream.on('error', () => client.destroy())
    client.once('close', () => upstream.destroy())
    upstream.once('close', () => client.destroy())
    client.pipe(upstream).pipe(client)
  })
  server.listen(port, '0.0.0.0', () => console.log(gateway + ' HTTPS ready on ' + port))
}
