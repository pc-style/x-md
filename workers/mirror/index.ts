import { domainFile, domainText, PARALLEL_HOST, PARALLEL_HOSTS } from '../../lib/domain-pages.js'
import { markdownConversionEvent, sendServerEvents } from '../../lib/server-events.js'
import { checkPoolHealth } from '../../lib/pool-guard.js'
import { apiRoute } from './routes.js'
import { cacheCopy, edgeKey } from './edge-cache.js'
import { CONVERSION_SURFACE_HEADER, conversionSurface } from '../../lib/conversion-surface.js'
import middleware from '../../middleware.js'
import vercel from '../../vercel.json'

interface Bindings {
  ASSETS: { fetch(input: Request | string): Promise<Response> }
  VERCEL_ENV?: string
}

interface Context {
  waitUntil(promise: Promise<unknown>): void
}

interface Origin {
  default: { fetch(request: Request): Promise<Response> }
  digestOf(source: string): string
}

const originPath = './dist/origin.js'
const headerRules = vercel.headers.map(rule => ({ ...rule, pattern: new RegExp(`^${rule.source}$`) }))

export function createWorker(loadOrigin: () => Promise<Origin> = () => import(originPath)) {
  async function api(request: Request): Promise<Response> {
    return (await loadOrigin()).default.fetch(request)
  }

  async function asset(url: URL, file: string, assets: Bindings['ASSETS']): Promise<Response> {
    const read = (path: string) => assets.fetch(`${url.origin}/${path}`)
    if (file.endsWith('.png') && url.hostname === `fast.${PARALLEL_HOST}`) return read(`fast/${file}`)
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
        if (routing.headers.has('vary')) headers.set('Vary', 'Accept')
        return new Response(request.method === 'HEAD' ? null : response.body, { status: response.status, headers })
      }
    }
    const routed = apiRoute(target)
    const surface = conversionSurface(target.pathname)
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
          const value = headers.get('X-Source')
          const source = value === 'fxtwitter' || value === 'syndication' || value === 'contextdev' || value === 'firecrawl' ? value : undefined
          const degraded = source !== 'fxtwitter' || headers.get('X-Conversion-Degraded') === 'true' ? true : undefined
          ctx.waitUntil(sendServerEvents([markdownConversionEvent({ stage: 'complete', source, cache: 'hit', degraded, surface }, cached.status, true, true)]))
        }
        return new Response(cached.body, { status: cached.status, headers })
      }
    }
    const originRequest = new Request(routed, request)
    if (surface) originRequest.headers.set(CONVERSION_SURFACE_HEADER, surface)
    const response = await api(originRequest)
    if (key && cache) {
      const copy = cacheCopy(response)
      if (copy) ctx.waitUntil(cache.put(key, copy).catch(() => console.warn('Edge cache write failed')))
    }
    return response
  }

  return {
    async scheduled(_event: unknown, env: Bindings) {
      if (env.VERCEL_ENV === 'production') await checkPoolHealth()
    },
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
