import { afterEach, beforeEach, expect, test, vi } from 'vitest'
import { resetKv } from './kv.js'
import { ACCOUNT_BASE, admitPoolRequest, reportPoolFailure } from './pool-guard.js'
import { resetRateLimits } from './ratelimit.js'

const standby = 'https://standby.example'
const sent = vi.hoisted(() => vi.fn())
vi.mock('./server-events.js', async importOriginal => ({
  ...await importOriginal<typeof import('./server-events.js')>(), deliverServerEvents: sent,
}))

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date'] })
  vi.setSystemTime(Date.UTC(2026, 11, 18, 8))
  vi.stubEnv('KV_REST_API_URL', '')
  vi.stubEnv('UPSTASH_REDIS_REST_URL', '')
  vi.stubEnv('VERCEL_ENV', 'test')
  vi.stubEnv('FXTWITTER_BASE_URL', ACCOUNT_BASE)
  vi.stubEnv('FXTWITTER_BROWSE_FALLBACK', standby)
  resetKv()
  resetRateLimits()
  sent.mockClear()
})

afterEach(() => {
  vi.useRealTimers()
  vi.unstubAllGlobals()
  vi.unstubAllEnvs()
})

test('a credential suspension holds both paths across time, leaving the independent standby available', async () => {
  const { fetchFxProfile } = await import('./fxtwitter.js')
  const fetcher = vi.fn(async url => String(url).startsWith(standby)
    ? Response.json({ user: { name: 'Backup' } })
    : new Response(null, { status: 503, headers: { 'X-Xmd-Pool-Suspended': '1' } }))
  vi.stubGlobal('fetch', fetcher)
  expect(await fetchFxProfile('test')).toEqual({ name: 'Backup' })
  vi.setSystemTime(Date.now() + 86_400_000)
  expect(await admitPoolRequest('search')).toBe(false)
  expect(await fetchFxProfile('test')).toEqual({ name: 'Backup' })
  expect(fetcher.mock.calls.map(([url]) => new URL(url).origin)).toEqual([ACCOUNT_BASE, standby, standby])
  expect(sent).not.toHaveBeenCalled()
})

test('only production claims a pending suspension alert and failed deliveries retry at most once per minute', async () => {
  vi.stubEnv('KV_REST_API_URL', 'https://redis.example')
  vi.stubEnv('KV_REST_API_TOKEN', 'fixture')
  let acknowledged = false
  const counts = new Map<string, number>()
  vi.stubGlobal('fetch', async (_url, init) => {
    const [[cmd, key, ...args]] = JSON.parse(init.body)
    if (cmd === 'INCR') {
      counts.set(key, (counts.get(key) ?? 0) + 1)
      return Response.json([{ result: counts.get(key) }])
    }
    if (args.at(-1) === 'pending:fx') acknowledged = true
    return Response.json([{ result: acknowledged ? 0 : -2 }])
  })
  vi.stubEnv('VERCEL_ENV', 'preview')
  expect(await admitPoolRequest('fx')).toBe(false)
  expect(counts.size).toBe(0)
  vi.stubEnv('VERCEL_ENV', 'production')
  sent.mockResolvedValueOnce(false).mockResolvedValueOnce(true)
  expect(await admitPoolRequest('search')).toBe(false)
  expect(await admitPoolRequest('fx')).toBe(false)
  expect(sent).toHaveBeenCalledExactlyOnceWith([expect.objectContaining({ event: '$exception', properties: expect.objectContaining({ $exception_type: 'AccountPool_suspended' }) })])
  vi.setSystemTime(Date.now() + 60_000)
  expect(await admitPoolRequest('fx')).toBe(false)
  expect(acknowledged).toBe(true)
  expect(sent).toHaveBeenCalledTimes(2)
})

test('an unreachable alert counter still permits one emergency suspension alert per isolate', async () => {
  vi.stubEnv('VERCEL_ENV', 'production')
  vi.stubEnv('KV_REST_API_URL', 'https://redis.example')
  vi.stubEnv('KV_REST_API_TOKEN', 'fixture')
  vi.stubGlobal('fetch', async () => Response.json([{ error: 'offline' }]))
  await reportPoolFailure('search', 'suspended')
  expect(await admitPoolRequest('fx')).toBe(false)
  expect(sent).toHaveBeenCalledTimes(1)
  vi.stubGlobal('fetch', async () => Response.json([{ result: 'OK' }]))
  expect(await admitPoolRequest('fx')).toBe(false)
})

test('search throttling leaves profiles available', async () => {
  const { searchFxStatuses, fetchFxProfile } = await import('./fxtwitter.js')
  vi.stubGlobal('fetch', async url => String(url).includes('/search?') ? new Response(null, { status: 429 }) : Response.json({ user: { name: 'Primary' } }))
  await expect(searchFxStatuses('test', 'latest')).rejects.toMatchObject({ code: 'search_unavailable' })
  expect(await fetchFxProfile('test', undefined, false)).toEqual({ name: 'Primary' })
})

test('temporary failure needs three observations, respects the longest pause and recovers', async () => {
  await reportPoolFailure('fx', 'unavailable')
  await reportPoolFailure('fx', 'unavailable')
  expect(await admitPoolRequest('fx')).toBe(true)
  await reportPoolFailure('fx', 'unavailable', 120)
  await reportPoolFailure('fx', 'unavailable')
  expect(sent).not.toHaveBeenCalled()
  vi.setSystemTime(Date.now() + 61_000)
  expect(await admitPoolRequest('fx')).toBe(false)
  expect(await admitPoolRequest('search')).toBe(true)
  vi.setSystemTime(Date.now() + 59_000)
  expect(await admitPoolRequest('fx')).toBe(true)
})

test('bulk cannot spend interactive headroom and both paths share one ceiling', async () => {
  const bulk = await Promise.all(Array.from({ length: 50 }, () => admitPoolRequest('fx', true)))
  expect(bulk.filter(Boolean)).toHaveLength(20)
  expect(await admitPoolRequest('fx')).toBe(true)
  const search = await Promise.all(Array.from({ length: 50 }, () => admitPoolRequest('search')))
  expect(search.filter(Boolean)).toHaveLength(19)
  const wait = vi.fn(async ms => { vi.setSystemTime(Date.now() + ms) })
  expect(await admitPoolRequest('fx', true, wait)).toBe(true)
  expect(wait).toHaveBeenCalledExactlyOnceWith(10_000)
})

test('production never dispatches without shared health', async () => {
  vi.stubEnv('VERCEL_ENV', 'production')
  expect(await admitPoolRequest('search')).toBe(false)
  vi.stubEnv('KV_REST_API_URL', 'https://redis.example')
  vi.stubEnv('KV_REST_API_TOKEN', 'fixture')
  vi.stubGlobal('fetch', async () => Response.json([{ error: 'unavailable' }]))
  expect(await admitPoolRequest('fx')).toBe(false)
})

test('distinct IPs share fresh starts, keyed work and the next window still run', async () => {
  const { importProfilePosts } = await import('./import.js')
  const results = Array.from({ length: 30 }, (_, i) => ({ id: String(i + 1), author: { screen_name: 'test' }, created_at: new Date().toUTCString() }))
  const fetcher = vi.fn(async url => Response.json(String(url).includes('/statuses?') ? { results } : { user: { screen_name: 'test' } }))
  vi.stubGlobal('fetch', fetcher)
  const run = (id: string, kind: 'ip' | 'key' = 'ip') => importProfilePosts({ handle: 'test', maxPosts: 1, owner: { id, kind } })
  for (let i = 0; i < 8; i++) expect((await run(String(i))).posts).toHaveLength(1)
  vi.setSystemTime(Date.now() + 299_000)
  await expect(run('ninth')).rejects.toMatchObject({ code: 'import_busy', retryAfter: 1 })
  expect(fetcher).toHaveBeenCalledTimes(16)
  expect((await run('customer', 'key')).posts).toHaveLength(1)
  vi.setSystemTime(Date.now() + 1000)
  expect((await run('ninth')).posts).toHaveLength(1)
})
