import { afterEach, beforeEach, expect, test, vi } from 'vitest'
import { resetKv } from './kv.js'
import { ACCOUNT_BASE, admitPoolRequest, checkPoolHealth, finishPoolRequest, poolHeld, reportPoolFailure } from './pool-guard.js'
import { SearchAdmissionError } from './errors.js'
import { resetRateLimits } from './ratelimit.js'

const standby = 'https://standby.example'
const sent = vi.hoisted(() => vi.fn())
const keepAlive = vi.hoisted(() => vi.fn())
vi.mock('@vercel/functions', () => ({ waitUntil: keepAlive }))
vi.mock('./server-events.js', async importOriginal => ({
  ...await importOriginal<typeof import('./server-events.js')>(), deliverServerEvents: sent,
}))

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date'] })
  vi.setSystemTime(Date.UTC(2026, 11, 18, 8))
  vi.stubEnv('KV_REST_API_URL', '')
  vi.stubEnv('UPSTASH_REDIS_REST_URL', '')
  vi.stubEnv('VERCEL_ENV', 'test')
  // An equivalent configured URL must still share the account hold and import cap.
  vi.stubEnv('FXTWITTER_BASE_URL', 'https://XMD-FX.pcstyle.workers.dev:443/')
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
  const fetcher = vi.fn(async url => new URL(url).origin === standby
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

test('an already cancelled read never enters shared admission', async () => {
  const { fetchFxProfile } = await import('./fxtwitter.js')
  vi.stubEnv('KV_REST_API_URL', 'https://redis.example')
  vi.stubEnv('KV_REST_API_TOKEN', 'fixture')
  const fetcher = vi.fn()
  vi.stubGlobal('fetch', fetcher)
  const reason = new Error('cancelled')
  await expect(fetchFxProfile('test', AbortSignal.abort(reason), false)).rejects.toBe(reason)
  expect(fetcher).not.toHaveBeenCalled()
})

test('Worker retains a guarded read through mid-fetch cancellation and retires the same ticket', async () => {
  const { fetchFxProfile } = await import('./fxtwitter.js')
  vi.stubEnv('VERCEL_ENV', 'production')
  vi.stubEnv('XMD_WORKER', '1')
  vi.stubEnv('KV_REST_API_URL', 'https://redis.example')
  vi.stubEnv('KV_REST_API_TOKEN', 'fixture')
  keepAlive.mockClear()
  const controller = new AbortController()
  const commands: string[][] = []
  vi.stubGlobal('fetch', async (url, init) => {
    if (new URL(url).origin === ACCOUNT_BASE) {
      expect(keepAlive).toHaveBeenCalled()
      controller.abort(new Error('disconnect'))
      throw controller.signal.reason
    }
    commands.push(JSON.parse(init.body)[0])
    return Response.json([{ result: commands.length === 1 ? 1 : 0 }])
  })
  await expect(fetchFxProfile('test', controller.signal, false)).rejects.toThrow('disconnect')
  await Promise.all(keepAlive.mock.calls.map(([work]) => work))
  expect(commands).toHaveLength(2)
  expect(commands[1].slice(-2)).toEqual([commands[0].at(-1), 'done'])
})

test('the prototype cannot use account capacity without the production binding', async () => {
  vi.stubEnv('VERCEL_ENV', undefined)
  vi.stubEnv('XMD_WORKER', '1')
  expect(await admitPoolRequest('fx')).toBe(false)
})

test('only production claims a pending suspension alert and retries without further dispatch', async () => {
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
    if (args.at(-1) === 'suspended:fx:first') acknowledged = true
    return Response.json([{ result: acknowledged ? 'suspended' : 'suspended:fx:first' }])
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
  await checkPoolHealth()
  expect(acknowledged).toBe(true)
  expect(sent).toHaveBeenCalledTimes(2)
})

test('an unreachable alert counter still permits one emergency suspension alert per isolate', async () => {
  vi.stubEnv('VERCEL_ENV', 'production')
  vi.stubEnv('KV_REST_API_URL', 'https://redis.example')
  vi.stubEnv('KV_REST_API_TOKEN', 'fixture')
  vi.stubGlobal('fetch', async () => Response.json([{ error: 'offline' }]))
  await finishPoolRequest('search:first', true)
  await finishPoolRequest('search:second', true)
  expect(await admitPoolRequest('fx')).toBe(false)
  expect(sent).toHaveBeenCalledTimes(1)
  expect(await poolHeld()).toBe(true)
  // Operator drained the old dispatches and approved the pool during recovery.
  vi.stubGlobal('fetch', vi.fn()
    .mockResolvedValueOnce(Response.json([{ result: 0 }]))
    .mockResolvedValueOnce(Response.json([{ result: 'reviewed' }]))
    .mockResolvedValueOnce(Response.json([{ result: 1 }])))
  expect(await poolHeld()).toBe(false)
  expect(await admitPoolRequest('fx')).toMatch(/^fx:/)
})

test('a closed pool preserves the search admission error without an upstream request', async () => {
  const { searchFxStatuses } = await import('./fxtwitter.js')
  vi.stubEnv('VERCEL_ENV', 'preview')
  const fetcher = vi.fn()
  vi.stubGlobal('fetch', fetcher)
  await expect(searchFxStatuses('test', 'latest')).rejects.toBeInstanceOf(SearchAdmissionError)
  expect(fetcher).not.toHaveBeenCalled()
})

test('a profile cooldown refuses search locally without reporting a search outage', async () => {
  const { searchFxStatuses, fetchFxProfile, resetFxPool } = await import('./fxtwitter.js')
  const fetcher = vi.fn(async () => new Response(null, { status: 429, headers: { 'Retry-After': '23' } }))
  vi.stubGlobal('fetch', fetcher)
  try {
    await expect(fetchFxProfile('test', undefined, false)).rejects.toMatchObject({ status: 503 })
    const search = searchFxStatuses('test', 'latest')
    await expect(search).rejects.toBeInstanceOf(SearchAdmissionError)
    await expect(search).rejects.toMatchObject({ retryAfter: 23 })
    expect(fetcher).toHaveBeenCalledTimes(1)
  } finally {
    resetFxPool()
  }
})

test('search throttling leaves profiles available', async () => {
  const { searchFxStatuses, fetchFxProfile } = await import('./fxtwitter.js')
  vi.stubGlobal('fetch', async url => String(url).includes('/search?') ? new Response(null, { status: 429 }) : Response.json({ user: { name: 'Primary' } }))
  await expect(searchFxStatuses('test', 'latest')).rejects.toMatchObject({ code: 'search_unavailable' })
  expect(await fetchFxProfile('test', undefined, false)).toEqual({ name: 'Primary' })
})

test('one direct search throttle pauses new search admissions without holding profiles', async () => {
  await reportPoolFailure('search', 'throttled')
  vi.setSystemTime(Date.now() + 59_999)
  expect(await admitPoolRequest('search')).toBe(false)
  expect(await admitPoolRequest('fx')).toMatch(/^fx:/)
  vi.setSystemTime(Date.now() + 1)
  expect(await admitPoolRequest('search')).toMatch(/^search:/)
})

test('temporary failure needs three observations, respects the longest pause and recovers', async () => {
  await reportPoolFailure('fx', 'unavailable')
  await reportPoolFailure('fx', 'unavailable')
  expect(await admitPoolRequest('fx')).toMatch(/^fx:/)
  await reportPoolFailure('fx', 'unavailable', 120)
  await reportPoolFailure('fx', 'unavailable')
  expect(sent).not.toHaveBeenCalled()
  vi.setSystemTime(Date.now() + 61_000)
  expect(await admitPoolRequest('fx')).toBe(false)
  expect(await admitPoolRequest('search')).toMatch(/^search:/)
  vi.setSystemTime(Date.now() + 59_000)
  expect(await admitPoolRequest('fx')).toMatch(/^fx:/)
})

test('bulk cannot spend interactive headroom and both paths share one ceiling', async () => {
  const bulk = await Promise.all(Array.from({ length: 50 }, () => admitPoolRequest('fx', true)))
  expect(bulk.filter(Boolean)).toHaveLength(20)
  expect(await admitPoolRequest('fx')).toMatch(/^fx:/)
  const search = await Promise.all(Array.from({ length: 50 }, () => admitPoolRequest('search')))
  expect(search.filter(Boolean)).toHaveLength(19)
  const wait = vi.fn(async ms => { vi.setSystemTime(Date.now() + ms) })
  expect(await admitPoolRequest('fx', true, wait)).toMatch(/^fx:/)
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
