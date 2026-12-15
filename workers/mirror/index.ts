import { match } from 'path-to-regexp'
import { domainFile, domainText, PARALLEL_HOSTS } from '../../lib/domain-pages.js'
import { embedFlavor, EMBED_PARAM } from '../../lib/embed.js'
import type { FetchSource } from '../../lib/tweet-fetch.js'
import middleware from '../../middleware.js'
import vercel from '../../vercel.json'

interface Bindings {
  ASSETS: { fetch(input: Request | string): Promise<Response> }
  VERCEL_ENV?: string
  POSTHOG_HOST?: string
  POSTHOG_PROJECT_TOKEN?: string
  NEXT_PUBLIC_POSTHOG_HOST?: string
  NEXT_PUBLIC_POSTHOG_PROJECT_TOKEN?: string
}

interface Context {
  waitUntil(promise: Promise<unknown>): void
}

interface Origin {
  default: { fetch(request: Request): Promise<Response> }
  digestOf(source: string): string
}

const originPath = './dist/origin.js'
const rewrites = vercel.rewrites.map(({ source, destination }) => ({
  matches: match<Record<string, string | string[]>>(source, { strict: true, sensitive: true }),
  destination,
}))
const headerRules = vercel.headers.map(rule => ({ ...rule, pattern: new RegExp(`^${rule.source}$`) }))
const directRoutes = new Set(['/api/convert', '/api/browse', '/api/index', '/api/oembed', '/api/import', '/api/mcp'])
const cachedRoutes = new Set(['/api/convert', '/api/browse', '/api/index'])
const sources = new Set<string>(['fxtwitter', 'syndication', 'contextdev', 'firecrawl'] satisfies FetchSource[])

function apiRoute(url: URL): URL {
  const routed = new URL(url)
  routed.searchParams.delete('via')
  if (directRoutes.has(url.pathname)) return routed
  for (const { matches, destination } of rewrites) {
    const matched = matches(url.pathname)
    if (!matched || !destination.startsWith('/api/')) continue
    const target = new URL(destination, url.origin)
    routed.pathname = target.pathname
    for (const [key, value] of target.searchParams) {
      const param = matched.params[value.slice(1)]
      routed.searchParams.set(key, key === 'path' ? url.pathname : typeof param === 'string' ? param : value)
    }
    return routed
  }
  throw new Error('Missing catch-all rewrite')
}

function edgeKey(request: Request, routed: URL): string | undefined {
  if (request.method !== 'GET' || !cachedRoutes.has(routed.pathname)
    || ['1', 'true'].includes(process.env.X_MD_REQUIRE_API_KEY ?? '')) return
  const { headers } = request
  if (['authorization', 'cookie', 'range', 'if-none-match', 'if-modified-since'].some(name => headers.has(name))
    || /no-cache|no-store|max-age=0/i.test(headers.get('cache-control') ?? '')
    || routed.searchParams.has('nocache')
    || routed.searchParams.has('require_live')
    || routed.searchParams.has(EMBED_PARAM)
    || embedFlavor(headers.get('user-agent') ?? '')) return
  const url = new URL(request.url)
  return `${url.href}${url.search ? '&' : '?'}__xmd_accept=${encodeURIComponent(headers.get('accept') ?? '')}`
}

function cacheCopy(response: Response): Response | undefined {
  const { headers } = response
  if (response.status !== 200 || headers.has('set-cookie') || headers.get('vary')?.toLowerCase() !== 'accept'
    || (headers.has('x-api-key-status') && headers.get('x-api-key-status') !== 'anonymous')) return
  const browserCache = headers.get('cache-control') ?? ''
  if (!browserCache.startsWith('public,') || /private|no-store/i.test(browserCache)) return
  const cdnCache = headers.get('vercel-cdn-cache-control') ?? browserCache
  const ttl = cdnCache.match(/\bs-maxage=(\d+)/)?.[1] ?? cdnCache.match(/\bmax-age=(\d+)/)?.[1]
  if (!ttl || Number(ttl) <= 0 || /no-store|private/i.test(cdnCache)) return
  const copyHeaders = new Headers(headers)
  for (const name of ['ratelimit', 'ratelimit-remaining', 'ratelimit-reset', 'ratelimit-limit', 'vercel-cdn-cache-control']) {
    copyHeaders.delete(name)
  }
  copyHeaders.set('X-Xmd-Browser-Cache', browserCache)
  copyHeaders.set('Cache-Control', `public, max-age=${ttl}`)
  return new Response(response.clone().body, { headers: copyHeaders })
}

async function sendConversionHit(env: Bindings, request: Request, cached: Response): Promise<void> {
  const token = env.POSTHOG_PROJECT_TOKEN || env.NEXT_PUBLIC_POSTHOG_PROJECT_TOKEN
  const host = env.POSTHOG_HOST || env.NEXT_PUBLIC_POSTHOG_HOST
  if (!token || !host?.startsWith('https://')) return
  try {
    const value = cached.headers.get('X-Source')
    const source = value && sources.has(value) ? value : null
    const response = await fetch(`${host.replace(/\/$/, '')}/batch/`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      signal: AbortSignal.timeout(3000),
      body: JSON.stringify({
        api_key: token,
        batch: [{
          event: 'markdown_conversion_completed',
          uuid: crypto.randomUUID(),
          distinct_id: 'server',
          timestamp: new Date().toISOString(),
          properties: {
            route: 'convert',
            outcome: cached.status !== 200 ? 'error' : source === 'fxtwitter' ? 'full' : 'degraded',
            stage: 'complete',
            source,
            cache: 'hit',
            status: cached.status,
            origin_backend: 'vercel',
            edge_hint: request.headers.get('CF-Ray') ? 'cloudflare' : null,
            environment: 'production',
            $process_person_profile: false,
            $geoip_disable: true,
            $ip: null,
          },
        }],
      }),
    })
    if (!response.ok) console.warn('[analytics] PostHog rejected an event')
  } catch {
    console.warn('[analytics] PostHog event delivery failed')
  }
}

export function createWorker(loadOrigin: () => Promise<Origin> = () => import(originPath)) {
  async function api(request: Request): Promise<Response> {
    return (await loadOrigin()).default.fetch(request)
  }

  async function asset(url: URL, file: string, assets: Bindings['ASSETS']): Promise<Response> {
    const read = (path: string) => assets.fetch(`${url.origin}/${path}`)
    const response = await read(file)
    if (!response.ok || /\.(png|gz)$/.test(file)) return response
    let body = domainText(await response.text(), url.origin)
    if (file === 'openapi.json') {
      const spec = JSON.parse(body)
      spec.servers = [{ url: url.origin, description: 'Current host' }]
      body = JSON.stringify(spec, null, 2) + '\n'
    }
    if (file === '.well-known/agent-skills/index.json') {
      const { digestOf } = await loadOrigin()
      const index = JSON.parse(body)
      for (const skill of index.skills) {
        if (skill.type !== 'skill-md') continue
        const path = domainFile(skill.url)
        if (path) skill.digest = digestOf(domainText(await (await read(path)).text(), url.origin))
      }
      body = JSON.stringify(index, null, 2) + '\n'
    }
    return new Response(body, {
      headers: {
        'Access-Control-Allow-Origin': '*',
        'Cache-Control': 'public, max-age=300',
        'Content-Type': file === 'openapi.json' ? 'application/vnd.oai.openapi+json;version=3.1; charset=utf-8'
          : file.endsWith('.md') ? 'text/markdown; charset=utf-8'
            : response.headers.get('Content-Type') ?? 'text/plain',
      },
    })
  }

  async function route(request: Request, env: Bindings, ctx: Context, production: boolean): Promise<Response> {
    const url = new URL(request.url)
    if (/^\/api\/admin\/(keys|pool|upstream)$/.test(url.pathname)) return api(request)
    if (url.pathname === '/admin') {
      url.pathname = '/admin.html'
      return env.ASSETS.fetch(new Request(url, request))
    }
    const unprefixed = url.pathname.replace(/^\/(api\/v1\/profiles\/)?@([\w]{1,15})(?=\/|$)/, '/$1$2')
    if (unprefixed !== url.pathname || url.pathname === '/docs.html') {
      url.pathname = url.pathname === '/docs.html' ? '/docs' : unprefixed
      return Response.redirect(url, 308)
    }
    const routing = middleware(request)
    const rewrite = routing.headers.get('x-middleware-rewrite')
    if (!rewrite && !routing.headers.has('x-middleware-next')) return routing
    const target = rewrite ? new URL(rewrite) : url
    const path = target.pathname === '/api/site' ? target.searchParams.get('path') : target.pathname
    const file = path && domainFile(path)
    if (!request.body && (file || (path && /\.[a-z0-9]+$/i.test(path)))) {
      const response = file ? await asset(url, file, env.ASSETS) : await env.ASSETS.fetch(request)
      if (response.status !== 404) {
        const headers = new Headers(response.headers)
        const link = routing.headers.get('link')
        if (link) headers.set('Link', link)
        return new Response(request.method === 'HEAD' ? null : response.body, { status: response.status, headers })
      }
    }
    const routed = apiRoute(target)
    const key = edgeKey(request, routed)
    const started = Date.now()
    const cache = key && await caches.open(production ? 'xmd-production-v1' : 'xmd-public-v1').catch(() => {})
    if (key && cache) {
      const cached = await cache.match(key).catch(() => {})
      if (cached) {
        const headers = new Headers(cached.headers)
        headers.set('Server-Timing', `edge;dur=${Date.now() - started}`)
        headers.set('Cache-Control', headers.get('X-Xmd-Browser-Cache') ?? 'null')
        headers.delete('X-Xmd-Browser-Cache')
        headers.set('X-Xmd-Edge', 'HIT')
        if (production && routed.pathname === '/api/convert'
          && cached.headers.get('Content-Type')?.split(';', 1)[0].trim().toLowerCase() === 'text/markdown') {
          ctx.waitUntil(sendConversionHit(env, request, cached))
        }
        return new Response(cached.body, { headers })
      }
    }
    const response = await api(new Request(routed, request))
    if (key && cache) {
      const copy = cacheCopy(response)
      if (copy) ctx.waitUntil(cache.put(key, copy).catch(() => console.warn('Edge cache write failed')))
    }
    return response
  }

  return {
    async fetch(request: Request, env: Bindings, ctx: Context): Promise<Response> {
      const production = env.VERCEL_ENV === 'production'
      const url = new URL(request.url)
      if (production && !PARALLEL_HOSTS.has(url.hostname)) return new Response(null, { status: 404 })
      const response = await route(request, env, ctx, production)
      const headers = new Headers(response.headers)
      for (const rule of headerRules) {
        if (!rule.pattern.test(url.pathname)) continue
        for (const { key, value } of rule.headers) {
          if (!headers.has(key)) headers.set(key, value)
        }
      }
      headers.delete('Vercel-CDN-Cache-Control')
      if (production) {
        headers.set('X-Xmd-Backend', 'cloudflare')
      } else {
        headers.set('X-Robots-Tag', 'noindex, nofollow')
        headers.set('X-Xmd-Mirror', 'cloudflare')
      }
      return new Response(response.body, { status: response.status, headers })
    },
  }
}

export default createWorker()
