// 预览页本地静态服务器（临时，不参与构建）
// 用法：node scripts/serve.cjs [port]
const http = require('http')
const fs = require('fs')
const path = require('path')

const port = Number(process.argv[2] || 7788)
const root = path.resolve(__dirname, '..')
const mime = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
}

http
  .createServer((req, res) => {
    const urlPath = decodeURIComponent(req.url.split('?')[0])
    const rel = urlPath === '/' ? 'index.html' : urlPath.replace(/^\/+/, '')
    const file = path.join(root, rel)
    if (!file.startsWith(root)) {
      res.writeHead(403)
      return res.end('forbidden')
    }
    fs.readFile(file, (err, data) => {
      if (err) {
        res.writeHead(404, { 'content-type': 'text/plain; charset=utf-8' })
        return res.end('not found: ' + rel)
      }
      res.writeHead(200, { 'content-type': mime[path.extname(file)] || 'application/octet-stream' })
      res.end(data)
    })
  })
  .listen(port, '127.0.0.1', () => console.log(`group-icons preview: http://127.0.0.1:${port}/`))
