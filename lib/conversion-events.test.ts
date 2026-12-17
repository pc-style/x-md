import { IncomingMessage, ServerResponse } from 'node:http'
import { Socket } from 'node:net'
import { waitUntil } from '@vercel/functions'
import { afterEach, beforeEach, expect, test, vi } from 'vitest'
import convertHandler from '../api/convert.js'
import { resolveCaller } from './apiauth.js'
import { resetMemoryCache } from './cache.js'
import { ConvertError } from './errors.js'
import { fetchFxFullThread, fetchFxStatus } from './fxtwitter.js'
import { fetchSyndicationStatus } from './syndication.js'
import { fetchPosts, type FetchSource } from './tweet-fetch.js'

vi.mock('@vercel/functions', () => ({ waitUntil: vi.fn() }))
vi.mock('./tweet-fetch.js', () => ({ fetchPosts: vi.fn() }))
vi.mock('./fxtwitter.js', async original => ({ ...await original<typeof import('./fxtwitter.js')>(), fetchFxStatus: vi.fn(), fetchFxFullThread: vi.fn() }))
vi.mock('./syndication.js', () => ({ fetchSyndicationStatus: vi.fn() }))
vi.mock('./apiauth.js', async importOriginal => ({ ...await importOriginal<typeof import('./apiauth.js')>(), resolveCaller: vi.fn() }))

const postUrl = 'https://x.com/example/status/20'
const post = { id: '20', text: 'private post text' }
const send = vi.fn()

beforeEach(() => {
  vi.resetAllMocks()
  resetMemoryCache()
  vi.stubEnv('VERCEL_ENV', 'production')
  vi.stubEnv('POSTHOG_PROJECT_TOKEN', 'phc_test')
  vi.stubEnv('POSTHOG_HOST', 'https://eu.i.posthog.com')
  vi.stubEnv('CACHE_DISABLED', 'false')
  vi.stubEnv('CACHE_PERSIST', 'false')
  vi.stubEnv('X_MD_REQUIRE_API_KEY', '')
  vi.stubEnv('XMD_ARCHIVE_ENABLED', 'false')
  vi.stubGlobal('fetch', send.mockResolvedValue(new Response('{}')))
  vi.spyOn(Math, 'random').mockReturnValue(0.99)
  vi.mocked(resolveCaller).mockResolvedValue({ caller: { kind: 'public' }, status: 'anonymous', ip: '192.0.2.1' })
  vi.mocked(fetchPosts).mockResolvedValue({ tweets: [post], source: 'fxtwitter' })
})

afterEach(() => {
  resetMemoryCache()
  vi.restoreAllMocks()
  vi.unstubAllEnvs()
  vi.unstubAllGlobals()
})

async function convert(
  query: Record<string, string>,
  headers: IncomingMessage['headers'] = {},
  method = 'GET',
  terminal: 'finish' | 'close' | 'disconnect' = 'finish',
) {
  send.mockClear()
  vi.mocked(waitUntil).mockClear()
  const req = Object.assign(new IncomingMessage(new Socket()), {
    url: '/api/convert?' + new URLSearchParams(query), query, method,
  })
  req.headers = { host: 'mdfromx.com', accept: 'text/markdown', ...headers }
  const res = new ServerResponse(req)
  Object.assign(res, {
    status: (code: number) => { res.statusCode = code; return res },
    send: end,
  })
  vi.spyOn(res, 'end').mockImplementation(end)
  function end() {
    if (terminal === 'disconnect') {
      res.emit('close')
      return res
    }
    res.emit(terminal)
    res.emit(terminal === 'finish' ? 'close' : 'finish')
    return res
  }
  await convertHandler(req as Parameters<typeof convertHandler>[0], res as Parameters<typeof convertHandler>[1])
  await Promise.all(vi.mocked(waitUntil).mock.calls.map(([pending]) => pending))
  const batch = send.mock.calls.flatMap(([, options]) => JSON.parse(options.body).batch)
  return batch.filter(event => event.event === 'markdown_conversion_completed').map(event => event.properties)
}

test.each([['fxtwitter', 'full'], ['syndication', 'degraded']] as const)(
  'reports %s from a permalink miss and a versioned application-cache hit',
  async (source: FetchSource, outcome) => {
    vi.mocked(fetchPosts).mockResolvedValue({ tweets: [post], source })
    const dimensions = { outcome, stage: 'complete', source, status: 200, route: 'convert', origin_backend: 'vercel' }
    const first = await convert({ handle: 'example', id: '20', via: 'route' }, { 'cf-ray': 'private-ray-id', 'x-xmd-conversion-surface': 'permalink' })
    const failure_class = outcome === 'degraded' ? 'incomplete' : null
    expect(first).toEqual([expect.objectContaining({ ...dimensions, cache: 'miss', edge_hint: 'cloudflare', surface: 'permalink', failure_class })])
    expect(first[0]).not.toHaveProperty('sample_rate')
    expect(JSON.stringify(first)).not.toMatch(/example|private-/)
    expect(await convert({ url: postUrl, via: 'route' }, { 'x-xmd-conversion-surface': 'api_v1' })).toEqual([
      expect.objectContaining({ ...dimensions, cache: 'hit', edge_hint: null, surface: 'api_v1', failure_class }),
    ])
    expect(fetchPosts).toHaveBeenCalledTimes(1)
  },
)

test('a verified conversion uses the key pseudonym rather than a public caller ID', async () => {
  vi.mocked(Math.random).mockReturnValue(0)
  vi.mocked(resolveCaller).mockResolvedValueOnce({ caller: { kind: 'key', id: 'private-key-id', limit: 100 }, status: 'valid', ip: '192.0.2.1' })
  await convert({ url: postUrl }, { authorization: 'Bearer private-token' })
  const events = send.mock.calls.flatMap(([, options]) => JSON.parse(options.body).batch)
  const completed = events.find(event => event.event === 'request_completed')
  expect(completed.distinct_id).toMatch(/^key:[0-9a-f]{64}$/)
  expect(completed.properties).toMatchObject({ access: 'key', caller_id: completed.distinct_id })
  expect(JSON.stringify(events)).not.toMatch(/private-key-id|private-token|192\.0\.2\.1/)
})

test('reports a bypassed HEAD and a disconnected response without duplicating events', async () => {
  const query = { url: postUrl, nocache: '1' }
  expect(await convert(query, {}, 'HEAD')).toEqual([
    expect.objectContaining({ outcome: 'full', stage: 'complete', cache: 'bypass', status: 200 }),
  ])
  expect(await convert(query, {}, 'GET', 'close')).toEqual([
    expect.objectContaining({ outcome: 'error', stage: 'complete', source: 'fxtwitter', status: null }),
  ])
})

test('workerd close before finish counts once, while a disconnect remains an error', async () => {
  vi.stubEnv('XMD_WORKER', '1')
  expect(await convert({ url: postUrl }, {}, 'GET', 'close')).toEqual([
    expect.objectContaining({ outcome: 'full', status: 200, origin_backend: 'cloudflare' }),
  ])
  expect(await convert({ url: postUrl }, {}, 'GET', 'disconnect')).toEqual([
    expect.objectContaining({ outcome: 'error', status: null }),
  ])
})

test('the in-Worker origin records rejection categories from the forwarded API surface', async () => {
  vi.stubEnv('XMD_WORKER', '1')
  vi.mocked(resolveCaller).mockResolvedValueOnce({ caller: { kind: 'public' }, status: 'invalid', ip: '192.0.2.1' })
  expect(await convert({ url: postUrl, via: 'route' }, { 'x-xmd-conversion-surface': 'api_v1' })).toEqual([
    expect.objectContaining({
      origin_backend: 'cloudflare', edge_hit: false, surface: 'api_v1', outcome: 'error',
      stage: 'request', status: 401, failure_class: 'auth_rejected', reject_reason: 'invalid_key',
    }),
  ])
})

test('reports an incomplete FxTwitter result as degraded on misses and hits', async () => {
  vi.mocked(fetchPosts).mockResolvedValue({ tweets: [post], source: 'fxtwitter', gaps: ['article body'] })
  for (const cache of ['miss', 'hit']) {
    expect(await convert({ url: postUrl })).toEqual([
      expect.objectContaining({ outcome: 'degraded', stage: 'complete', source: 'fxtwitter', status: 200, cache }),
    ])
  }
})

test('distinguishes request, validation and provider failures', async () => {
  const query = { url: postUrl }
  const errors = { outcome: 'error', cache: null }
  expect(await convert(query, {}, 'POST')).toEqual([
    expect.objectContaining({ ...errors, stage: 'request', source: null, status: 405, surface: 'legacy_alias', failure_class: 'client_error' }),
  ])
  expect(await convert({ url: 'not-a-url' })).toEqual([
    expect.objectContaining({ ...errors, stage: 'validation', source: null, status: 400, failure_class: 'client_error' }),
  ])
  vi.mocked(fetchPosts).mockRejectedValueOnce(new ConvertError(404, 'private error text', 'syndication_empty'))
  expect(await convert(query)).toEqual([
    expect.objectContaining({ ...errors, stage: 'fetch', source: 'syndication', status: 404, failure_class: 'upstream_not_found', not_found_resolution: null }),
  ])
})

test.each([
  ['invalid', 'invalid_key'],
  ['anonymous', 'key_required'],
  ['unverified', 'key_store_unavailable'],
] as const)('records %s auth rejection on the matched surface without credentials', async (status, reject_reason) => {
  vi.stubEnv('X_MD_REQUIRE_API_KEY', '1')
  vi.mocked(resolveCaller).mockResolvedValueOnce({ caller: { kind: 'public' }, status, ip: '192.0.2.1' })
  const events = await convert({ handle: 'example', id: '20', via: 'route' }, {
    'x-xmd-conversion-surface': 'api_v1', authorization: 'Bearer private-token',
  })
  expect(events).toEqual([expect.objectContaining({
    outcome: 'error', stage: 'request', status: 401, surface: 'api_v1', failure_class: 'auth_rejected', reject_reason,
  })])
  expect(JSON.stringify(events)).not.toMatch(/private-token|example|192\.0\.2\.1/)
  expect(fetchPosts).not.toHaveBeenCalled()
})

test.each([
  ['off', 404, 'all_providers_not_found'],
  ['off', 502, 'provider_unavailable'],
  ['full', 404, 'provider_unavailable'],
] as const)('classifies final 404 after %s thread mode and primary status %s', async (thread, status, not_found_resolution) => {
  vi.stubEnv('CONTEXT_DEV_API_KEY', '')
  vi.stubEnv('FIRECRAWL_API_KEY', '')
  const real = await vi.importActual<typeof import('./tweet-fetch.js')>('./tweet-fetch.js')
  vi.mocked(fetchPosts).mockImplementationOnce(real.fetchPosts)
  vi.mocked(fetchFxFullThread).mockRejectedValueOnce(new ConvertError(503, 'private thread error', 'upstream_unavailable'))
  vi.mocked(fetchFxStatus).mockRejectedValueOnce(new ConvertError(status, 'private primary error', status === 404 ? 'not_found' : 'fxtwitter_network'))
  vi.mocked(fetchSyndicationStatus).mockRejectedValueOnce(new ConvertError(404, 'private fallback error', 'syndication_empty'))
  const events = await convert({ url: postUrl, thread, replies: 'off' })
  expect(events).toEqual([expect.objectContaining({
    outcome: 'error', status: 404, stage: 'fetch', source: 'syndication', failure_class: 'upstream_not_found', not_found_resolution,
  })])
  expect(JSON.stringify(events)).not.toMatch(/private|example/)
})

test.each([
  [429, 'rate_limited', 'rate_limited'],
  [503, 'upstream_unavailable', 'upstream_unavailable'],
  [500, 'internal_error', 'internal'],
] as const)('maps problem status %s to a bounded failure class', async (status, code, failure_class) => {
  vi.mocked(fetchPosts).mockRejectedValueOnce(new ConvertError(status, 'private error', code))
  expect(await convert({ url: postUrl })).toEqual([expect.objectContaining({
    outcome: 'error', status, failure_class, reject_reason: null, not_found_resolution: null,
  })])
})

test.each([
  [{ accept: 'application/json' }, 'GET'],
  [{ accept: 'text/html' }, 'GET'],
  [{ accept: '*/*', 'user-agent': 'Discordbot/2.0' }, 'GET'],
  [{ accept: 'text/markdown' }, 'OPTIONS'],
] as const)('does not count non-Markdown requests (%j, %s)', async (headers, method) => {
  expect(await convert({ url: postUrl }, headers, method)).toEqual([])
})
