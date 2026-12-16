import { afterEach, expect, test, vi } from 'vitest'
import { ConvertError, providerNotFoundResolution } from './errors.js'

// Two bases: the smallest pool that can hedge, and the one where the rotation
// comes straight back to the base already asked once the other is cooling.
process.env.FXTWITTER_BASE_URL = 'https://fx-a.example,https://fx-b.example'
const { FX_CONNECTIONS_HEDGE_MS, FX_STATUS_HEDGE_MS, fetchFxStatus, fetchFxThread, fetchFxConnections, fetchFxConversationReplies, fetchFxProfileStatuses, resetFxPool, searchFxStatuses } = await import('./fxtwitter.js')

const users = (prefix: string) => ({ code: 200, results: Array.from({ length: 3 }, (_, i) => ({ screen_name: `${prefix}${i + 1}` })), cursor: { bottom: 'next' } })
const slowResponse = (body: unknown, delayMs: number) => new Promise<Response>((resolve) => {
  setTimeout(() => resolve(new Response(JSON.stringify(body), { status: 200, headers: { 'content-type': 'application/json' } })), delayMs)
})

afterEach(() => {
  vi.unstubAllGlobals()
  vi.useRealTimers()
  resetFxPool()
})

test.each([
  ['status', fetchFxStatus, { id: '20' }],
  ['thread', fetchFxThread, [{ id: '20' }]],
] as const)('a slow %s read is cancelled when another base answers', async (_kind, read, expected) => {
  vi.useFakeTimers()
  const fetcher = vi.fn<(_url: string, init: RequestInit) => Promise<Response>>().mockImplementationOnce((_url, init) => new Promise<Response>((_, reject) => {
    init.signal?.addEventListener('abort', () => reject(init.signal?.reason))
  })).mockResolvedValueOnce(Response.json({ code: 200, tweet: { id: '20' } }))
  vi.stubGlobal('fetch', fetcher)
  const pending = read('20')
  await vi.advanceTimersByTimeAsync(FX_STATUS_HEDGE_MS)
  await expect(pending).resolves.toMatchObject(expected)
  expect(fetcher.mock.calls.map(([url]) => new URL(url).host)).toEqual(['fx-a.example', 'fx-b.example'])
  expect(fetcher.mock.calls[0][1].signal?.aborted).toBe(true)
})

test('an ambiguous conversation miss tries the other base, but a private post does not', async () => {
  const fetcher = vi.fn()
    .mockResolvedValueOnce(Response.json({ code: 404 }, { status: 404 }))
    .mockResolvedValueOnce(Response.json({ replies: [{ id: '21', replying_to: { status: '20' } }] }))
    .mockResolvedValueOnce(Response.json({ code: 404, message: 'PRIVATE_TWEET' }, { status: 404 }))
  vi.stubGlobal('fetch', fetcher)
  await expect(fetchFxConversationReplies('20', 'likes', 10, undefined, true)).resolves.toMatchObject([{ id: '21' }])
  await expect(fetchFxConversationReplies('22', 'likes', 10, undefined, true)).rejects.toMatchObject({ code: 'private_tweet' })
  expect(fetcher.mock.calls.map(([url]) => new URL(url).host)).toEqual(['fx-a.example', 'fx-b.example', 'fx-a.example'])
})

test('a final status miss retains the earlier backup thread outage without changing retries', async () => {
  const fetcher = vi.fn()
    .mockResolvedValueOnce(Response.json({ code: 200 }))
    .mockResolvedValueOnce(Response.json({ code: 503 }, { status: 503 }))
    .mockResolvedValueOnce(Response.json({ code: 404 }, { status: 404 }))
  vi.stubGlobal('fetch', fetcher)
  const error: unknown = await fetchFxThread('20').catch(error => error)
  expect(error).toMatchObject({ status: 404, code: 'not_found' })
  expect(error instanceof ConvertError && providerNotFoundResolution(error)).toBe('provider_unavailable')
  expect(fetcher.mock.calls.map(([url]) => new URL(url).pathname)).toEqual([
    '/2/thread/20', '/2/thread/20', '/2/status/20',
  ])
})

test('a search outage leaves the same base available for profile reads', async () => {
  const fetcher = vi.fn()
    .mockResolvedValueOnce(Response.json({ code: 503 }, { status: 503 }))
    .mockResolvedValueOnce(Response.json({ code: 404 }, { status: 404 }))
    .mockResolvedValueOnce(Response.json(users('ada')))
  vi.stubGlobal('fetch', fetcher)
  await expect(searchFxStatuses('example', 'latest')).rejects.toMatchObject({ code: 'search_unavailable' })
  expect((await fetchFxConnections('ada', 'followers')).results).toHaveLength(3)
  expect(fetcher.mock.calls.map(([url]) => new URL(url).host)).toEqual(['fx-a.example', 'fx-b.example', 'fx-a.example'])
})

test('a first-page miss can recover a short timeline without losing it to another miss', async () => {
  vi.stubGlobal('fetch', vi.fn(async (url: string) => new URL(url).host === 'fx-a.example'
    ? Response.json({ code: 404 }, { status: 404 })
    : Response.json({ results: [{ id: '21' }] })))
  const result = await fetchFxProfileStatuses('ada', undefined, 100, { retries: 2 })
  expect(result.results).toMatchObject([{ id: '21' }])
})

test('with the other base cooling down, a slow page is waited out rather than asked twice of the same base', async () => {
  vi.useFakeTimers()
  const hosts: string[] = []
  vi.stubGlobal('fetch', vi.fn((input: string | URL) => {
    const { host } = new URL(String(input))
    hosts.push(host)
    if (host === 'fx-b.example') return Promise.resolve(new Response('slow down', { status: 429, headers: { 'retry-after': '30' } }))
    return slowResponse(users('slow'), 5_000)
  }))
  // fx-a answers slowly; its hedge lands on fx-b, which throttles and sits out.
  const throttled = fetchFxConnections('ada', 'followers')
  await vi.advanceTimersByTimeAsync(FX_CONNECTIONS_HEDGE_MS + 5_000)
  expect((await throttled).results[0]?.screen_name).toBe('slow1')
  expect(hosts).toEqual(['fx-a.example', 'fx-b.example'])
  hosts.length = 0
  // Only fx-a is left: the slow page is not doubled up on it.
  const pending = fetchFxConnections('ada', 'followers')
  await vi.advanceTimersByTimeAsync(FX_CONNECTIONS_HEDGE_MS * 3)
  expect(hosts).toEqual(['fx-a.example'])
  await vi.advanceTimersByTimeAsync(5_000)
  expect((await pending).results[0]?.screen_name).toBe('slow1')
  expect(hosts).toEqual(['fx-a.example'])
})
