import fs from 'node:fs'
import http from 'node:http'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
const root = 'F:/zcode-harness/AI-COC-KP'
const staticRoot = path.join(root, 'client', 'dist', 'build', 'h5')
const apiPort = 3217
const listenPort = 8081
const types = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8', '.json': 'application/json; charset=utf-8', '.svg': 'image/svg+xml', '.png': 'image/png', '.webp': 'image/webp', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.woff': 'font/woff', '.woff2': 'font/woff2', '.ttf': 'font/ttf', '.ico': 'image/x-icon' }
const server = http.createServer((req, res) => {
  const url = new URL(req.url || '/', 'http://local.test')
  if (url.pathname === '/api' || url.pathname.startsWith('/api/')) {
    const upstream = http.request({ hostname: '127.0.0.1', port: apiPort, path: req.url, method: req.method, headers: { ...req.headers, host: `127.0.0.1:${apiPort}` } }, response => {
      res.writeHead(response.statusCode || 502, response.headers)
      response.pipe(res)
    })
    upstream.on('error', () => { if (!res.headersSent) res.writeHead(502); res.end('API proxy unavailable') })
    req.pipe(upstream)
    return
  }
  let pathname
  try { pathname = decodeURIComponent(url.pathname) } catch { res.writeHead(400); res.end('Bad path'); return }
  const base = path.resolve(staticRoot)
  let file = path.resolve(base, '.' + pathname)
  if (file !== base && !file.startsWith(base + path.sep)) { res.writeHead(403); res.end('Forbidden'); return }
  try { if (fs.statSync(file).isDirectory()) file = path.join(file, 'index.html') } catch { if (!path.extname(pathname)) file = path.join(base, 'index.html') }
  fs.createReadStream(file).on('error', () => { if (!res.headersSent) res.writeHead(404); res.end('Not found') }).on('open', () => { res.writeHead(200, { 'content-type': types[path.extname(file).toLowerCase()] || 'application/octet-stream', 'cache-control': 'no-store' }) }).pipe(res)
})
server.on('upgrade', (req, socket, head) => {
  const upstream = http.request({ hostname: '127.0.0.1', port: apiPort, path: req.url, method: req.method, headers: { ...req.headers, host: `127.0.0.1:${apiPort}` } })
  upstream.on('upgrade', (response, upstreamSocket, upstreamHead) => {
    let headers = `HTTP/1.1 ${response.statusCode || 101} ${response.statusMessage || 'Switching Protocols'}\r\n`
    for (const [name, value] of Object.entries(response.headers)) headers += `${name}: ${Array.isArray(value) ? value.join(', ') : value}\r\n`
    socket.write(headers + '\r\n')
    if (upstreamHead?.length) socket.write(upstreamHead)
    if (head?.length) upstreamSocket.write(head)
    upstreamSocket.pipe(socket).pipe(upstreamSocket)
  })
  upstream.on('response', response => { socket.write(`HTTP/1.1 ${response.statusCode || 502} ${response.statusMessage || 'Bad Gateway'}\r\n\r\n`); socket.end() })
  upstream.on('error', () => { try { socket.write('HTTP/1.1 502 Bad Gateway\r\n\r\n') } catch {}; socket.destroy() })
  upstream.end()
})
server.listen(listenPort, '0.0.0.0', () => console.log(`Static H5 + API/WS proxy ready on 0.0.0.0:${listenPort}`))
process.on('SIGINT', () => server.close(() => process.exit(0)))
process.on('SIGTERM', () => server.close(() => process.exit(0)))
