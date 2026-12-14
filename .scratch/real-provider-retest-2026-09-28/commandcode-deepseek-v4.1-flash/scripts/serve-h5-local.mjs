import fs from 'node:fs'
import http from 'node:http'
import net from 'node:net'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const SCRIPT_DIR = path.dirname(fileURLToPath(import.meta.url))
const ROOT = path.resolve(SCRIPT_DIR, '../../../../')
const WEB_ROOT = path.join(ROOT, 'client', 'dist', 'build', 'h5')
const PORT = Number(process.argv[2] || process.env.H5_TEST_PORT || 5175)
const API_PORT = Number(process.argv[3] || process.env.API_TEST_PORT || 3000)
const LOG_PATH = path.join(path.resolve(SCRIPT_DIR, '..'), 'logs', 'byok-ui-static-server.log')
const MIME = {
  '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8', '.json': 'application/json; charset=utf-8', '.svg': 'image/svg+xml',
  '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.webp': 'image/webp', '.woff': 'font/woff',
  '.woff2': 'font/woff2', '.ttf': 'font/ttf', '.ico': 'image/x-icon',
}

function log(method, pathname, status) {
  fs.appendFileSync(LOG_PATH, `${new Date().toISOString()} ${method} ${pathname} ${status}\n`)
}

const server = http.createServer((req, res) => {
  const url = new URL(req.url || '/', 'http://localhost')
  if (url.pathname === '/api' || url.pathname.startsWith('/api/')) {
    const proxy = http.request({
      hostname: '127.0.0.1', port: API_PORT, method: req.method, path: req.url,
      headers: { ...req.headers, host: `127.0.0.1:${API_PORT}` },
    }, (upstream) => {
      res.writeHead(upstream.statusCode || 502, upstream.headers)
      log(req.method || 'GET', url.pathname, upstream.statusCode || 502)
      upstream.pipe(res)
    })
    proxy.on('error', () => { res.writeHead(502); res.end('API proxy unavailable'); log(req.method || 'GET', url.pathname, 502) })
    req.pipe(proxy)
    return
  }

  let decoded
  try { decoded = decodeURIComponent(url.pathname) } catch { res.writeHead(400); res.end(); return }
  const candidate = path.resolve(WEB_ROOT, `.${decoded}`)
  const resolvedWebRoot = path.resolve(WEB_ROOT)
  if (!candidate.startsWith(resolvedWebRoot + path.sep) && candidate !== path.join(resolvedWebRoot, 'index.html') && candidate !== resolvedWebRoot) {
    res.writeHead(403); res.end(); return
  }
  const file = fs.existsSync(candidate) && fs.statSync(candidate).isDirectory() ? path.join(candidate, 'index.html') : candidate
  if (!fs.existsSync(file) || !fs.statSync(file).isFile()) {
    res.writeHead(404); res.end('Not found'); log(req.method || 'GET', url.pathname, 404); return
  }
  res.writeHead(200, { 'Content-Type': MIME[path.extname(file).toLowerCase()] || 'application/octet-stream', 'Cache-Control': 'no-store' })
  log(req.method || 'GET', url.pathname, 200)
  fs.createReadStream(file).pipe(res)
})

server.on('upgrade', (req, socket, head) => {
  if (!req.url?.startsWith('/ws')) { socket.destroy(); return }
  const upstream = net.connect(API_PORT, '127.0.0.1', () => {
    const headers = { ...req.headers, host: `127.0.0.1:${API_PORT}` }
    const raw = `${req.method} ${req.url} HTTP/${req.httpVersion}\r\n${Object.entries(headers).map(([k, v]) => `${k}: ${v}`).join('\r\n')}\r\n\r\n`
    upstream.write(raw)
    if (head.length) upstream.write(head)
    socket.pipe(upstream).pipe(socket)
  })
  upstream.on('error', () => socket.destroy())
})

if (!fs.existsSync(path.join(WEB_ROOT, 'index.html'))) throw new Error(`H5 build missing at ${WEB_ROOT}`)
fs.writeFileSync(LOG_PATH, '')
server.listen(PORT, '127.0.0.1', () => console.log(JSON.stringify({ webRoot: WEB_ROOT, url: `http://127.0.0.1:${PORT}`, apiProxy: `http://127.0.0.1:${API_PORT}` })))
for (const signal of ['SIGINT', 'SIGTERM']) process.on(signal, () => server.close(() => process.exit(0)))
