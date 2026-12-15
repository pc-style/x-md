import { match } from 'path-to-regexp'
import config from '../../vercel.json'

const rewrites = config.rewrites.map(({ source, destination }) => ({
  matches: match<Record<string, string | string[]>>(source, { strict: true, sensitive: true }),
  destination,
}))

const direct = new Set(['/api/convert', '/api/browse', '/api/index', '/api/oembed', '/api/import', '/api/mcp'])

/** Reuse the deployed route order. Never let query parameters override path captures. */
export function apiRoute(url: URL): URL {
  const target = new URL(url)
  target.searchParams.delete('via')
  if (direct.has(url.pathname)) return target
  for (const { matches, destination } of rewrites) {
    const result = matches(url.pathname)
    if (!result || !destination.startsWith('/api/')) continue
    const route = new URL(destination, url.origin)
    target.pathname = route.pathname
    for (const [name, value] of route.searchParams) {
      const capture = result.params[value.slice(1)]
      target.searchParams.set(name, name === 'path' ? url.pathname : typeof capture === 'string' ? capture : value)
    }
    return target
  }
  target.pathname = '/api/notfound'
  target.searchParams.set('path', url.pathname)
  return target
}
