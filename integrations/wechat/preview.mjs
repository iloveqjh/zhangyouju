import { createServer } from 'node:http'
import { readFile } from 'node:fs/promises'
import { once } from 'node:events'
import { pathToFileURL } from 'node:url'

export async function preview(port = 0) {
  const base = new URL('./dist/build/h5/', import.meta.url)
  const types = { html: 'text/html', js: 'text/javascript', css: 'text/css', png: 'image/png' }
  const server = createServer(async (req, res) => {
    const path = req.url === '/' ? 'index.html' : req.url.slice(1)
    if (req.method !== 'GET' || req.headers.host !== '127.0.0.1:' + server.address().port
      || !/^(index\.html|assets\/[a-zA-Z0-9_.-]+\.(css|js|png))$/.test(path)) return res.writeHead(404).end()
    try {
      const body = await readFile(new URL(path, base))
      res.writeHead(200, { 'Content-Type': types[path.split('.').pop()] + '; charset=utf-8', 'Cache-Control': 'no-store' })
      res.end(body)
    } catch { res.writeHead(404).end() }
  })
  server.listen(port, '127.0.0.1')
  await once(server, 'listening')
  return { server, url: 'http://127.0.0.1:' + server.address().port + '/' }
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
  const { url } = await preview(4177)
  console.log('小粤记账 · 合成账本预览 ' + url)
}
