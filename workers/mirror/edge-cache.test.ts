import { expect, test, vi } from 'vitest'
import { cacheCopy, edgeKey } from './edge-cache.js'
import { apiRoute } from './routes.js'

const post = 'https://mirror.example/jack/status/20'
const key = (url: string, headers: Record<string, string> = {}) => edgeKey(new Request(url, { headers }), apiRoute(new URL(url)))

test('only anonymous public reads can hit the edge, separated by request representation', () => {
  const plain = key(post)
  expect(plain).toBeDefined()
  expect(key(post, { accept: 'application/json' })).not.toBe(plain)
  expect(key(`${post}?full=true`)).not.toBe(plain)
  expect(key(post, { authorization: 'Bearer invalid' })).toBeUndefined()
  expect(key(post, { cookie: 'session=test' })).toBeUndefined()
  expect(key(post, { 'user-agent': 'Discordbot/2.0' })).toBeUndefined()
  expect(key(`${post}?nocache=true`)).toBeUndefined()
  expect(key('https://mirror.example/search?q=test&require_live=1')).toBeUndefined()
  expect(key('https://mirror.example/api/admin/keys')).toBeUndefined()
  expect(key('https://mirror.example/jack/posts')).toBeUndefined()
})

test('private mode bypasses a previously public edge entry before loading the API', () => {
  try {
    vi.stubEnv('X_MD_REQUIRE_API_KEY', '0')
    expect(key(post)).toBeDefined()
    vi.stubEnv('CACHE_DISABLED', 'true')
    expect(key(post)).toBeUndefined()
    vi.stubEnv('CACHE_DISABLED', 'false')
    vi.stubEnv('X_MD_REQUIRE_API_KEY', 'true')
    expect(key(post)).toBeUndefined()
  } finally {
    vi.unstubAllEnvs()
  }
})

test('the shared copy honors the CDN TTL without replaying a quota balance or changing the first response', async () => {
  const headers = new Headers({ vary: 'Accept', 'cache-control': 'public, max-age=0, must-revalidate',
    'vercel-cdn-cache-control': 'public, s-maxage=600', ratelimit: 'example', 'ratelimit-remaining': '7' })
  const response = new Response('post', { headers })
  const copy = cacheCopy(response)!
  expect(copy.headers.get('cache-control')).toBe('public, max-age=600')
  expect(copy.headers.has('ratelimit')).toBe(false)
  expect(copy.headers.has('ratelimit-remaining')).toBe(false)
  expect(response.headers.get('ratelimit-remaining')).toBe('7')
  expect(await Promise.all([copy.text(), response.text()])).toEqual(['post', 'post'])
  for (const [name, value] of [['cache-control', 'private, no-store'], ['set-cookie', 'session=test'],
    ['vercel-cdn-cache-control', 'no-store'], ['x-api-key-status', 'valid'], ['vary', '*']] as const) {
    const variant = new Headers(headers)
    variant.set(name, value)
    expect(cacheCopy(new Response('restricted', { headers: variant }))).toBeUndefined()
  }
})
