import { createServer } from 'node:http'
import { parse } from 'node:querystring'
import { env } from 'cloudflare:workers'
import { handleAsNodeRequest } from 'cloudflare:node'
import type { VercelRequest, VercelResponse } from '@vercel/node'

export { digestOf } from '../../lib/agent-skills.js'

// As in fx-proto, use a service binding for the same-account workers.dev origin.
const publicFetch = globalThis.fetch.bind(globalThis)
globalThis.fetch = Object.assign((input: Parameters<typeof fetch>[0], init?: RequestInit) => {
  const url = new URL(input instanceof Request ? input.url : String(input))
  if (url.origin === process.env.FXTWITTER_BASE_URL) return (env as { FX: Fetcher }).FX.fetch(input, init)
  return publicFetch(input, init)
}, publicFetch)

// Only initialize the handler needed by this request.
type Handler = (req: VercelRequest, res: VercelResponse) => unknown
const notfound = () => import('../../api/notfound.js')
const handlers = new Map<string, () => Promise<{ default: Handler }>>([
  ['/api/admin/keys', () => import('../../api/admin/keys.js')],
  ['/api/admin/pool', () => import('../../api/admin/pool.js')],
  ['/api/admin/upstream', () => import('../../api/admin/upstream.js')],
  ['/api/browse', () => import('../../api/browse.js')],
  ['/api/convert', () => import('../../api/convert.js')],
  ['/api/import', () => import('../../api/import.js')],
  ['/api/index', () => import('../../api/index.js')],
  ['/api/mcp', () => import('../../api/mcp.js')],
  ['/api/oembed', () => import('../../api/oembed.js')],
  ['/api/notfound', notfound],
])

// Cloudflare's Node bridge preserves streaming imports, finish/close and backpressure.
createServer(async (incoming, outgoing) => {
  const req = incoming as VercelRequest
  const res = outgoing as VercelResponse
  try {
    const [path, query] = (req.url ?? '/').split('?')
    req.query = parse(query ?? '') as VercelRequest['query']
    req.headers['x-forwarded-for'] = req.headers['cf-connecting-ip']
    req.headers['x-forwarded-proto'] = 'https'
    res.status = code => { res.statusCode = code; return res }
    res.send = body => res.end(body)
    const admin = path.startsWith('/api/admin/')
    if (admin) {
      res.setHeader('Cache-Control', 'private, no-store')
      res.json = body => {
        res.setHeader('Content-Type', 'application/json; charset=utf-8')
        return res.end(JSON.stringify(body))
      }
    }
    if ((admin || path === '/api/mcp') && ['POST', 'PATCH', 'DELETE'].includes(req.method ?? '')) {
      let size = 0
      const chunks: Buffer[] = []
      for await (const chunk of req) {
        size += chunk.length
        if (size > 1024 * 1024) return res.status(413).end()
        chunks.push(chunk)
      }
      req.body = Buffer.concat(chunks).toString('utf8')
    }
    const { default: handler } = await (handlers.get(path) ?? notfound)()
    await handler(req, res)
  } catch (error) {
    console.error('Mirror handler failed', error instanceof Error ? error.name : 'unknown')
    if (!res.headersSent) res.writeHead(500, { 'Cache-Control': 'no-store' })
    res.end()
  }
}).listen(8080)

export default {
  fetch(request: Request) {
    return handleAsNodeRequest(8080, request)
  },
}
