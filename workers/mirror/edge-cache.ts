import { apiKeyRequired } from '../../lib/http.js'
import { embedFlavor, EMBED_PARAM } from '../../lib/embed.js'

const publicReads = new Set(['/api/convert', '/api/browse', '/api/index'])

export function edgeKey(request: Request, target: URL): string | undefined {
  if (process.env.CACHE_DISABLED === '1' || process.env.CACHE_DISABLED === 'true') return
  if (request.method !== 'GET' || !publicReads.has(target.pathname) || apiKeyRequired()) return
  const { headers } = request
  if (['authorization', 'cookie', 'range', 'if-none-match', 'if-modified-since'].some(h => headers.has(h))) return
  if (/no-cache|no-store|max-age=0/i.test(headers.get('cache-control') ?? '')) return
  if (target.searchParams.has('nocache') || target.searchParams.has('require_live') || target.searchParams.has(EMBED_PARAM)) return
  if (embedFlavor(headers.get('user-agent') ?? '')) return
  // Cache API doesn't partition on Vary. Keep the original URL (including aliases)
  // and the exact representation request separate from the internal rewrite.
  const url = new URL(request.url)
  return `${url.href}${url.search ? '&' : '?'}__xmd_accept=${encodeURIComponent(headers.get('accept') ?? '')}`
}

export function cacheCopy(response: Response): Response | undefined {
  const h = response.headers
  if (response.status !== 200 || h.has('set-cookie') || h.get('vary')?.toLowerCase() !== 'accept') return
  if (h.has('x-api-key-status') && h.get('x-api-key-status') !== 'anonymous') return
  const browser = h.get('cache-control') ?? ''
  if (!browser.startsWith('public,') || /private|no-store/i.test(browser)) return
  const policy = h.get('vercel-cdn-cache-control') ?? browser
  const ttl = policy.match(/\bs-maxage=(\d+)/)?.[1] ?? policy.match(/\bmax-age=(\d+)/)?.[1]
  if (!ttl || Number(ttl) <= 0 || /no-store|private/i.test(policy)) return
  const headers = new Headers(h)
  // A hit is not charged. Never replay another caller's balance or reset time.
  for (const key of ['ratelimit', 'ratelimit-remaining', 'ratelimit-reset', 'ratelimit-limit', 'vercel-cdn-cache-control']) headers.delete(key)
  headers.set('X-Xmd-Browser-Cache', browser)
  headers.set('Cache-Control', `public, max-age=${ttl}`)
  return new Response(response.clone().body, { headers })
}
