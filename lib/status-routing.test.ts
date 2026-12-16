import { describe, expect, test, vi } from 'vitest'
import { convertRewrites, getTransformedRoutes } from '@vercel/routing-utils'
import config from '../vercel.json'
import middleware from '../middleware'
import { convertTweet, markdownResponse, parseStatusUrl, STATUS_PATH } from './converter'

vi.mock('./cache.js', () => ({
  buildCacheKey: vi.fn(() => 'status-test'),
  withCache: vi.fn(async (_key: string, _nocache: boolean, fn: () => Promise<unknown>) => ({
    value: await fn(), status: 'miss',
  })),
  cacheControlHeader: vi.fn(() => 'no-store'),
  vercelCacheControlHeader: vi.fn(() => 'no-store'),
}))

vi.mock('./tweet-fetch.js', () => ({
  fetchPosts: vi.fn(async () => ({
    tweets: [{
      id: '1998744066419302490',
      text: 'Save your favourite bezier easing curves.',
      author: { name: 'Motion', screen_name: 'motiondotdev' },
      media: { videos: [{ type: 'video', url: 'https://video.twimg.com/test.mp4' }] },
    }],
    source: 'fxtwitter',
  })),
}))

const canonicalUrl = 'https://x.com/motiondotdev/status/1998744066419302490'
const routes = convertRewrites(config.rewrites)

test.each([
  ['/jack/status/20/photo/1/', 'permalink'],
  ['/api/v1/posts?handle=jack&id=20', 'api_v1'],
  ['/api/convert?via=route', 'legacy_alias'],
])('sets the internal conversion surface from %s, not a caller header', (path, surface) => {
  const response = middleware(new Request(`https://mdfromx.com${path}`, { headers: { 'x-xmd-conversion-surface': 'spoofed' } }))
  expect(response.headers.get('x-middleware-next')).toBe('1')
  expect(response.headers.get('x-middleware-request-x-xmd-conversion-surface')).toBe(surface)
  expect(response.headers.has('x-xmd-conversion-surface')).toBe(false)
})

describe('status permalink routing', () => {
  test.each(['', '/', '/video/1?s=46', '/video/1/?s=46', '/photo/2', '/photo/2/'])('serves %s through production, local, and API URL paths', async (suffix) => {
    const url = new URL(canonicalUrl + suffix)
    const route = routes.find((route) => 'src' in route && new RegExp(route.src).test(url.pathname))
    expect(route).toBeDefined()
    if (!route || !('src' in route)) throw new Error('Missing status rewrite')
    const destination = new URL(url.pathname.replace(new RegExp(route.src), route.dest!), url.origin)
    expect(destination.pathname).toBe('/api/convert')
    expect(destination.searchParams.get('handle')).toBe('motiondotdev')
    expect(destination.searchParams.get('id')).toBe('1998744066419302490')
    expect(STATUS_PATH.exec(url.pathname)?.slice(1)).toEqual(['motiondotdev', '1998744066419302490'])
    expect(parseStatusUrl(url.href)).toEqual({
      handle: 'motiondotdev', id: '1998744066419302490', canonicalUrl,
    })

    const result = await convertTweet({ url: url.href })
    expect(result.canonicalUrl).toBe(canonicalUrl)
    expect(markdownResponse(result).body).toContain('[video](https://video.twimg.com/test.mp4)')
    expect(JSON.parse(markdownResponse(result, true).body).posts[0].media.videos[0].url).toBe(
      'https://video.twimg.com/test.mp4',
    )
  })

  test.each([
    ['Discordbot/2.0', '/jack/status/20', 'multi'],
    ['Slackbot-LinkExpanding 1.0', '/jack/status/20/photo/1', 'slack'],
    ['TelegramBot (like TwitterBot)', '/api/v1/posts', 'card'],
    ['curl/8.7.1', '/jack/status/20', null],
    ['Discordbot/2.0', '/jack', null],
  ])('a %s request for %s gets its card flavor in the URL', (agent, path, flavor) => {
    const response = middleware(new Request(`https://mdfromx.com${path}?s=46`, { headers: { 'User-Agent': agent } }))
    const rewritten = response.headers.get('x-middleware-rewrite')
    if (flavor === null) return expect(rewritten).toBeNull()
    const url = new URL(rewritten!)
    expect(url.pathname).toBe(path)
    expect(url.searchParams.get('embed')).toBe(flavor)
    expect(url.searchParams.get('s')).toBe('46')
    // Already flavored: no second rewrite.
    expect(middleware(new Request(url, { headers: { 'User-Agent': agent } })).headers.get('x-middleware-rewrite')).toBeNull()
  })

  test.each(['card', 'slack', 'multi'])('preserves an explicit embed=%s instead of inferring it from the bot', (flavor) => {
    const url = `https://mdfromx.com/jack/status/20?embed=${flavor}`
    expect(middleware(new Request(url, { headers: { 'User-Agent': 'Discordbot/2.0' } })).headers.get('x-middleware-rewrite')).toBeNull()
  })

  test.each(['invalid', ''])('normalizes embed=%s for bots without sharing the ordinary cache key', (flavor) => {
    const url = `https://mdfromx.com/jack/status/20?embed=${flavor}`
    expect(middleware(new Request(url, { headers: { 'User-Agent': 'curl/8' } })).headers.get('x-middleware-rewrite')).toBeNull()
    const rewritten = middleware(new Request(url, { headers: { 'User-Agent': 'Discordbot/2.0' } })).headers.get('x-middleware-rewrite')
    expect(new URL(rewritten!).searchParams.get('embed')).toBe('multi')
  })

  test.each(['/video/0', '/video/-1', '/video/nope', '/video/1/extra', '/other/1'])('rejects invalid media suffix %s', (suffix) => {
    const url = new URL(canonicalUrl + suffix)
    expect(STATUS_PATH.test(url.pathname)).toBe(false)
    expect(() => parseStatusUrl(url.href)).toThrow()
    // The trailing catch-all sends every unmatched path to the negotiated 404,
    // so these must miss every converter route rather than every route.
    const matched = routes.filter((route) => 'src' in route && new RegExp(route.src).test(url.pathname))
    // Without this the two assertions below pass vacuously if the catch-all
    // ever stops matching, and the 404 would go unnoticed.
    expect(matched.length).toBeGreaterThan(0)
    expect(matched.some((route) => route.dest?.startsWith('/api/convert'))).toBe(false)
    expect(matched.every((route) => route.dest?.startsWith('/api/notfound'))).toBe(true)
  })
})

describe('@handle paths', () => {
  // The host-bound redirects (old vercel.app domain) never apply on mdfromx.com.
  const redirects = (getTransformedRoutes({ redirects: config.redirects }).routes ?? []).filter((route) => !('has' in route && route.has))
  test.each([
    ['/@jack', '/jack'],
    ['/@jack/followers', '/jack/followers'],
    ['/@jack/status/20', '/jack/status/20'],
    ['/api/v1/profiles/@jack', '/api/v1/profiles/jack'],
    ['/api/v1/profiles/@jack/posts', '/api/v1/profiles/jack/posts'],
  ])('redirects %s to %s', (path, location) => {
    const route = redirects.find((route) => 'src' in route && new RegExp(route.src).test(path))
    if (!route || !('src' in route)) throw new Error(`No redirect for ${path}`)
    expect(route.status).toBe(308)
    expect(path.replace(new RegExp(route.src), route.headers?.Location ?? '')).toBe(location)
  })

  test('a handle longer than X allows is not redirected', () => {
    expect(redirects.some((route) => 'src' in route && new RegExp(route.src).test('/@abcdefghijklmnop'))).toBe(false)
  })
})

describe('trailing slashes', () => {
  const rewriteFor = (path: string) => routes.find((route) => 'src' in route && new RegExp(route.src).test(path))
  const handlerFor = (path: string) => rewriteFor(path)?.dest?.split('?')[0]
  const request = (path: string, accept = 'application/json') =>
    middleware(new Request(`https://mdfromx.com${path}`, { headers: { Accept: accept } }))

  test.each([
    ['/api/v1/search/?q=from%3Ajack', '/api/v1/search?q=from%3Ajack', '/api/browse'],
    ['/api/v1/posts/', '/api/v1/posts', '/api/convert'],
    ['/api/v1/oembed/', '/api/v1/oembed', '/api/oembed'],
    ['/api/v1/profiles/jack/', '/api/v1/profiles/jack', '/api/browse'],
    ['/api/v1/profiles/jack/followers/', '/api/v1/profiles/jack/followers', '/api/browse'],
    ['/jack/', '/jack', '/api/browse'],
    ['/search/', '/search', '/api/browse'],
    ['/about/', '/about', '/about.html'],
    ['/api/nope//', '/api/nope', '/api/notfound'],
    ['/no-such-page/', '/no-such-page', '/api/notfound'],
    ['/nope/', '/nope', '/api/browse'],
  ])('redirects %s, which no strict vercel.json source matches, to %s', (path, location, handler) => {
    expect(rewriteFor(new URL(path, 'https://mdfromx.com').pathname)).toBeUndefined()
    const response = request(path)
    expect(response.status).toBe(308)
    const target = new URL(response.headers.get('location')!)
    expect(target.href).toBe(`https://mdfromx.com${location}`)
    expect(request(location).headers.get('location')).toBeNull()
    expect(handlerFor(target.pathname)).toBe(handler)
  })

  test.each(['/about/', '/contact/', '/privacy/', '/terms/'])('%s negotiates like its canonical path once redirected', (path) => {
    const location = request(path, 'text/markdown').headers.get('location')!
    const response = middleware(new Request(location, { headers: { Accept: 'text/markdown' } }))
    expect(new URL(response.headers.get('x-middleware-rewrite')!).pathname).toBe(`${path.slice(0, -1)}.md`)
    expect(response.headers.get('link')).toContain('rel="service-desc"')
  })

  test.each(['/', '/docs/', '/docs/posts/', '/jack/status/20/', '/jack/status/20/video/1/', '/mcp/', '/mcp/server-card/'])('serves %s without a redirect', (path) => {
    const response = request(path, 'text/html')
    expect(response.status).toBe(200)
    expect(response.headers.get('location')).toBeNull()
  })

  test('the explicit slash rewrites are the ones the middleware serves as they are', () => {
    expect(config.rewrites.map((rewrite) => rewrite.source).filter((source) => source.endsWith('/'))).toEqual([
      '/:handle([A-Za-z0-9_]{1,15})/status/:id(\\d+)/',
      '/:handle([A-Za-z0-9_]{1,15})/status/:id(\\d+)/:media(video|photo)/:index([1-9]\\d*)/',
      '/mcp/',
      '/mcp/server-card/',
    ])
  })

  test('a protocol-relative path stays on this origin', () => {
    expect(new URL(request('//evil.example/').headers.get('location')!).origin).toBe('https://mdfromx.com')
  })
})

describe('legacy host redirects', () => {
  const redirects = getTransformedRoutes({ redirects: config.redirects }).routes ?? []
  test.each(['/', '/elonmusk', '/motiondotdev/status/1998744066419302490'])('x.pcstyle.dev%s moves permanently to mdfromx.com', (path) => {
    const route = redirects.find((route) => 'src' in route && route.has?.some((h) => h.type === 'host' && h.value === 'x.pcstyle.dev') && new RegExp(route.src).test(path))
    if (!route || !('src' in route)) throw new Error('Missing x.pcstyle.dev redirect')
    expect(route.status).toBe(301)
    expect(path.replace(new RegExp(route.src), route.headers!.Location)).toBe(`https://mdfromx.com${path}`)
  })
})
