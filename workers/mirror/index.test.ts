import { afterEach, beforeEach, expect, test, vi } from 'vitest'
import { createWorker } from './index.js'

const fetchOrigin = vi.fn<(request: Request) => Promise<Response>>()
const loadOrigin = vi.fn(async () => ({ default: { fetch: fetchOrigin }, digestOf: vi.fn() }))
const open = vi.fn()
const match = vi.fn()
const put = vi.fn()
const send = vi.fn()
const env = {
  ASSETS: { fetch: vi.fn() },
  VERCEL_ENV: 'production',
  POSTHOG_HOST: 'https://eu.i.posthog.com/',
  POSTHOG_PROJECT_TOKEN: 'test-token',
}
const worker = createWorker(loadOrigin)

function request(path = '/someone/status/123') {
  return new Request(`https://mdfromx.com${path}`, {
    headers: { Accept: 'text/markdown', 'CF-Ray': 'private-ray', 'User-Agent': 'private-agent' },
  })
}

function cached(contentType = 'text/markdown; charset=utf-8', source = 'fxtwitter', status = 200) {
  return new Response('cached conversion', {
    status,
    headers: {
      'Content-Type': contentType, 'X-Source': source, 'X-Cache': 'MISS',
      'X-Xmd-Browser-Cache': 'public, max-age=60', 'Cache-Control': 'public, max-age=300',
    },
  })
}

function context() {
  return { waitUntil: vi.fn<(promise: Promise<unknown>) => void>() }
}

beforeEach(() => {
  vi.clearAllMocks()
  vi.stubEnv('X_MD_REQUIRE_API_KEY', '')
  vi.stubEnv('VERCEL_ENV', env.VERCEL_ENV)
  vi.stubEnv('XMD_WORKER', '1')
  vi.stubEnv('POSTHOG_HOST', env.POSTHOG_HOST)
  vi.stubEnv('POSTHOG_PROJECT_TOKEN', env.POSTHOG_PROJECT_TOKEN)
  vi.stubGlobal('caches', { open: open.mockResolvedValue({ match, put }) })
  vi.stubGlobal('fetch', send.mockResolvedValue(new Response()))
  match.mockResolvedValue(cached())
  put.mockResolvedValue(undefined)
})

afterEach(() => {
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
  vi.unstubAllEnvs()
})

test('the production timer retries a missed alert without a client request', async () => {
  vi.stubEnv('KV_REST_API_URL', 'https://redis.example')
  vi.stubEnv('KV_REST_API_TOKEN', 'fixture')
  await worker.scheduled({}, { ...env, VERCEL_ENV: 'preview' })
  expect(send).not.toHaveBeenCalled()
  send.mockResolvedValueOnce(Response.json([{ result: 'unconfirmed:fx:ticket' }]))
    .mockResolvedValueOnce(Response.json([{ result: 1 }, { result: 1 }]))
    .mockResolvedValueOnce(new Response())
    .mockResolvedValueOnce(Response.json([{ result: 0 }]))
  await worker.scheduled({}, env)
  expect(send).toHaveBeenCalledTimes(4)
  expect(send.mock.calls[2][0]).toBe('https://eu.i.posthog.com/batch/')
  expect(send.mock.calls[2][1].body).toContain('AccountPool_unconfirmed')
  expect(send.mock.calls[2][1].body).not.toContain('ticket')
  expect(JSON.parse(send.mock.calls[3][1].body)[0].at(-1)).toBe('unconfirmed:fx:ticket')
})

test.each(['/og.png', '/og/docs/posts.png'])('serves the matching host’s social card for %s', async path => {
  for (const host of ['mdfromx.com', 'fast.mdfromx.com']) {
    env.ASSETS.fetch.mockResolvedValueOnce(new Response('image', { headers: { 'Content-Type': 'image/png' } }))
    const response = await worker.fetch(new Request(`https://${host}${path}`), env, context())
    expect(response.status).toBe(200)
    expect(env.ASSETS.fetch).toHaveBeenLastCalledWith(`https://${host}${host === 'mdfromx.com' ? '' : '/fast'}${path}`)
  }
})

test('serves a Markdown HIT without waiting for its one conversion event', async () => {
  const pending = Promise.withResolvers<Response>()
  send.mockReturnValueOnce(pending.promise)
  const ctx = context()
  const response = await worker.fetch(request(), env, ctx)
  expect(response.headers.get('X-Xmd-Edge')).toBe('HIT')
  expect(response.headers.get('Cache-Control')).toBe('public, max-age=60')
  expect(await response.text()).toBe('cached conversion')
  expect(open).toHaveBeenCalledWith('xmd-production-v1')
  expect(match).toHaveBeenCalledWith('https://mdfromx.com/someone/status/123?__xmd_accept=text%2Fmarkdown')
  expect(loadOrigin).not.toHaveBeenCalled()
  expect(ctx.waitUntil).toHaveBeenCalledTimes(1)
  expect(send).toHaveBeenCalledTimes(1)
  const [url, options] = send.mock.calls[0]
  expect(url).toBe('https://eu.i.posthog.com/batch/')
  expect(options).toMatchObject({ method: 'POST', headers: { 'Content-Type': 'application/json' } })
  expect(JSON.parse(options.body)).toEqual({
    api_key: 'test-token',
    batch: [{
      event: 'markdown_conversion_completed',
      uuid: expect.stringMatching(/^[0-9a-f-]{36}$/),
      distinct_id: 'server',
      timestamp: expect.stringMatching(/^\d{4}-\d{2}-\d{2}T/),
      properties: {
        route: 'convert', outcome: 'full', stage: 'complete', cache: 'hit', source: 'fxtwitter',
        surface: 'permalink', failure_class: null, reject_reason: null, not_found_resolution: null,
        status: 200, origin_backend: 'cloudflare', edge_hit: true, edge_hint: 'cloudflare', environment: 'production',
        $lib: 'x-md-server', runtime: 'worker',
        $process_person_profile: false, $geoip_disable: true, $ip: null,
      },
    }],
  })
  pending.resolve(new Response())
  await ctx.waitUntil.mock.calls[0][0]
})

test.each([
  ['/api/v1/posts?url=https://x.com/someone/status/123', 'syndication', 200, 'degraded'],
  ['/api/convert?url=https://x.com/someone/status/123', 'fxtwitter', 503, 'error'],
] as const)('labels a HIT on %s from the cached origin metadata', async (path, source, status, outcome) => {
  match.mockResolvedValueOnce(cached('text/markdown', source, status))
  const ctx = context()
  const response = await worker.fetch(request(path), env, ctx)
  expect(response.status).toBe(status)
  expect(response.headers.get('X-Xmd-Edge')).toBe('HIT')
  await ctx.waitUntil.mock.calls[0][0]
  expect(JSON.parse(send.mock.calls[0][1].body).batch[0].properties).toMatchObject({ source, status, outcome })
})

test('retains the degraded classification for incomplete primary-source hits', async () => {
  const hit = cached()
  hit.headers.set('X-Conversion-Degraded', 'true')
  match.mockResolvedValueOnce(hit)
  const ctx = context()
  await worker.fetch(request(), env, ctx)
  await ctx.waitUntil.mock.calls[0][0]
  expect(JSON.parse(send.mock.calls[0][1].body).batch[0].properties.outcome).toBe('degraded')
})

test('rewrites a MISS to origin without emitting an edge conversion event', async () => {
  match.mockResolvedValueOnce(undefined)
  fetchOrigin.mockResolvedValueOnce(new Response('origin conversion', {
    headers: {
      'Content-Type': 'text/markdown', Vary: 'Accept', 'Cache-Control': 'public, max-age=60',
      'Vercel-CDN-Cache-Control': 'public, s-maxage=300',
    },
  }))
  const ctx = context()
  const response = await worker.fetch(request('/someone/status/123/photo/2/?via=direct'), env, ctx)
  expect(response.headers.get('X-Xmd-Edge')).toBeNull()
  expect(await response.text()).toBe('origin conversion')
  expect(fetchOrigin).toHaveBeenCalledTimes(1)
  expect(fetchOrigin.mock.calls[0][0].url).toBe('https://mdfromx.com/api/convert?handle=someone&id=123&via=route')
  expect(fetchOrigin.mock.calls[0][0].headers.get('x-xmd-conversion-surface')).toBe('permalink')
  await ctx.waitUntil.mock.calls[0][0]
  expect(put).toHaveBeenCalledTimes(1)
  expect(send).not.toHaveBeenCalled()
})

test.each([
  ['/someone/status/123', 'text/html'],
  ['/someone/status/123', 'application/json'],
  ['/search?q=test', 'text/markdown'],
])('does not send conversion events for %s served as %s', async (path, contentType) => {
  match.mockResolvedValueOnce(cached(contentType))
  const ctx = context()
  const response = await worker.fetch(request(path), env, ctx)
  expect(response.headers.get('X-Xmd-Edge')).toBe('HIT')
  expect(ctx.waitUntil).not.toHaveBeenCalled()
  expect(send).not.toHaveBeenCalled()
})

test('a rejected PostHog request does not break a HIT', async () => {
  const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
  send.mockRejectedValueOnce(new Error('PostHog unavailable'))
  const ctx = context()
  const response = await worker.fetch(request(), env, ctx)
  expect(response.headers.get('X-Xmd-Edge')).toBe('HIT')
  expect(await response.text()).toBe('cached conversion')
  await expect(ctx.waitUntil.mock.calls[0][0]).resolves.toBeUndefined()
  expect(warn).toHaveBeenCalledWith('[analytics] PostHog event delivery failed')
})

test('staging never sends the event, even with PostHog credentials', async () => {
  const ctx = context()
  const response = await worker.fetch(request(), { ...env, VERCEL_ENV: 'preview' }, ctx)
  expect(response.headers.get('X-Xmd-Edge')).toBe('HIT')
  expect(response.headers.get('X-Xmd-Mirror')).toBe('cloudflare')
  expect(open).toHaveBeenCalledWith('xmd-public-v1')
  expect(ctx.waitUntil).not.toHaveBeenCalled()
  expect(send).not.toHaveBeenCalled()
})
