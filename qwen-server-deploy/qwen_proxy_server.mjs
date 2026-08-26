import { createServer } from 'http'

// Gatekeeper in front of the local Ollama/Qwen server before it's exposed via a
// tunnel to the internet — Ollama itself has no authentication of its own, so
// anyone who found the tunnel URL could otherwise send it arbitrary prompts.
const SHARED_SECRET = process.env.QWEN_PROXY_SECRET
const OLLAMA_URL = process.env.OLLAMA_URL || 'http://localhost:11434/api/generate'
const PORT = Number(process.env.PROXY_PORT || 11500)

if (!SHARED_SECRET) {
  console.error('QWEN_PROXY_SECRET env var is required — generate one with:')
  console.error('  node -e "console.log(require(\'crypto\').randomBytes(24).toString(\'hex\'))"')
  process.exit(1)
}

const server = createServer((req, res) => {
  if (req.method !== 'POST') {
    res.writeHead(405).end('POST only')
    return
  }
  const auth = req.headers['authorization'] || ''
  if (auth !== `Bearer ${SHARED_SECRET}`) {
    res.writeHead(401, { 'Content-Type': 'application/json' }).end(JSON.stringify({ error: 'Unauthorized' }))
    return
  }
  let body = ''
  req.on('data', c => (body += c))
  req.on('end', async () => {
    try {
      const upstream = await fetch(OLLAMA_URL, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body,
      })
      const text = await upstream.text()
      res.writeHead(upstream.status, { 'Content-Type': 'application/json' }).end(text)
    } catch (err) {
      res.writeHead(502, { 'Content-Type': 'application/json' }).end(JSON.stringify({ error: String(err) }))
    }
  })
})

server.listen(PORT, () => {
  console.log(`Qwen proxy listening on http://localhost:${PORT} -> ${OLLAMA_URL}`)
})
