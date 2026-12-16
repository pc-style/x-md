import { afterEach, beforeEach, expect, test, vi } from 'vitest'
import { resetMemoryCache } from './cache.js'
import { convertTweet, markdownResponse, type ConvertInput } from './converter.js'
import { embedResponse } from './embed.js'
import { fetchPosts } from './tweet-fetch.js'
import { cacheCopy } from '../workers/mirror/edge-cache.js'

vi.mock('./tweet-fetch.js', async importOriginal => ({ ...await importOriginal<typeof import('./tweet-fetch.js')>(), fetchPosts: vi.fn() }))

const url = 'https://x.com/example/status/3'
const tweets = [
  { id: '1', text: 'parent', context: 'parent' as const },
  { id: '2', text: 'nearest parent', context: 'parent' as const },
  { id: '3', text: 'requested post', context: 'post' as const },
  { id: '4', text: 'continuation', context: 'thread' as const },
]

beforeEach(() => {
  vi.useFakeTimers()
  vi.setSystemTime(new Date('2026-10-13T12:00:00Z'))
  vi.stubEnv('CACHE_PERSIST', 'false')
  vi.stubEnv('CACHE_DISABLED', 'false')
  vi.stubEnv('CACHE_TTL_SECONDS', '60')
  resetMemoryCache()
  vi.mocked(fetchPosts).mockReset().mockImplementation(async () => {
    await new Promise(resolve => setTimeout(resolve, 500))
    return { tweets, source: 'fxtwitter' }
  })
})

afterEach(() => {
  resetMemoryCache()
  vi.useRealTimers()
  vi.unstubAllEnvs()
})

async function read(input: ConvertInput = {}) {
  const pending = convertTweet({ url, ...input })
  await vi.runAllTimersAsync()
  return pending
}

test.each([[60, 30], [7, 7]])('failed replies with a %is TTL reuse mandatory reads for %is', async (configured, ttl) => {
  vi.stubEnv('CACHE_TTL_SECONDS', String(configured))
  vi.mocked(fetchPosts).mockResolvedValueOnce({ tweets, source: 'fxtwitter', repliesUnavailable: true })
  const partial = await read()
  expect(partial.cache).toBe('miss')
  vi.advanceTimersByTime(ttl * 1000 - 1)
  const cached = await read({ format: 'json' })
  expect(cached.cache).toBe('hit')
  expect(fetchPosts).toHaveBeenCalledTimes(1)
  for (const result of [partial, cached]) {
    expect(result.degraded).toBe(true)
    expect(result.warnings).toContain('Replies were unavailable. Retry to include them.')
    const { headers } = markdownResponse(result)
    const policy = result === partial ? `public, s-maxage=${ttl}` : 'no-store'
    expect(headers['Vercel-CDN-Cache-Control']).toBe(policy)
    expect(cacheCopy(new Response(null, { headers }))?.headers.get('cache-control')).toBe(
      result === partial ? `public, max-age=${ttl}` : undefined,
    )
    expect(embedResponse(result, { origin: 'https://x.com' }).headers['Vercel-CDN-Cache-Control']).toBe(policy)
  }
  vi.advanceTimersByTime(1)
  const recovered = await read()
  expect(recovered.cache).toBe('miss')
  expect(recovered.degraded).toBeUndefined()
  expect((await read()).cache).toBe('hit')
})

test('narrow views omit reply failures without changing the full snapshot or blocking bypass', async () => {
  vi.mocked(fetchPosts).mockResolvedValue({ tweets, source: 'fxtwitter', repliesUnavailable: true })
  await read()
  for (const input of [{ thread: 'off' }, { context: 'thread' }, { replies: 'off' }]) {
    const view = await read(input)
    expect(view).toMatchObject({ cache: 'hit', warnings: [] })
    expect(view.degraded).toBeUndefined()
  }
  expect(fetchPosts).toHaveBeenCalledTimes(1)
  const bypass = await read({ nocache: true })
  expect(bypass).toMatchObject({ cache: 'bypass', degraded: true })
  expect(markdownResponse(bypass).headers['Vercel-CDN-Cache-Control']).toBe('no-store')
  expect(await read({ full: true })).toMatchObject({ cache: 'hit', degraded: true })
  expect(fetchPosts).toHaveBeenCalledTimes(2)
})

test.each(['miss', 'hit', 'nocache'] as const)('admission gates a %s before returning content or fetching', async mode => {
  if (mode === 'hit') await read()
  vi.mocked(fetchPosts).mockClear()

  for (const allowed of [false, true]) {
    let admit!: (allowed: boolean) => void
    const admission = new Promise<boolean>(resolve => { admit = resolve })
    const pending = convertTweet({ url, nocache: mode === 'nocache' }, { admission })
    let settled = false
    void pending.then(() => { settled = true }, () => { settled = true })
    await vi.runAllTimersAsync()
    expect(settled).toBe(false)
    expect(fetchPosts).not.toHaveBeenCalled()

    if (allowed) {
      admit(true)
      await vi.runAllTimersAsync()
      const result = await pending
      expect(result.body).toContain('requested post')
      expect(result.cache).toBe(mode === 'nocache' ? 'bypass' : mode)
      expect(fetchPosts).toHaveBeenCalledTimes(mode === 'hit' ? 0 : 1)
    } else {
      const rejected = expect(pending).rejects.toMatchObject({ status: 429, code: 'rate_limited' })
      admit(false)
      await rejected
      expect(fetchPosts).not.toHaveBeenCalled()
    }
  }
})

test('six representations reuse one fresh snapshot without repeating upstream latency', async () => {
  const started = Date.now()
  const variants: ConvertInput[] = [
    {}, { format: 'json' }, { format: 'obsidian' },
    { full: true }, { userinfo: 'all' }, { thread: '2' },
  ]
  const results = []
  for (const variant of variants) results.push(await read(variant))

  expect(Date.now() - started).toBe(500)
  expect(fetchPosts).toHaveBeenCalledTimes(1)
  expect(results.map(result => result.cache)).toEqual(['miss', 'hit', 'hit', 'hit', 'hit', 'hit'])
  expect(new Set(results.map(result => result.fetchedAt)).size).toBe(1)
  expect(results[1].format).toBe('json')
  expect(results[2]).toMatchObject({ format: 'obsidian', compact: false })
  expect(results[3].compact).toBe(false)
  expect(results[5].posts.map(post => post.id)).toEqual(['2', '3'])
  expect(results[5].warnings).toEqual(['Thread truncated to 2 posts.'])
  expect(results[0].posts).toHaveLength(4)
  expect(results[0].warnings).toEqual([])
})

test('rendering a small view first keeps the full snapshot and current canonical URL', async () => {
  const small = await read({ thread: '2' })
  const full = await read({ url: 'https://x.com/EXAMPLE/status/3', full: true })
  expect(fetchPosts).toHaveBeenCalledTimes(1)
  expect(small.posts.map(post => post.id)).toEqual(['2', '3'])
  expect(full.posts).toHaveLength(4)
  expect(full.canonicalUrl).toBe('https://x.com/EXAMPLE/status/3')
  expect(full.posts[2].url).toBe(full.canonicalUrl)
  expect(full.warnings).toEqual([])
})

test('narrower retrieval options derive from a cached full snapshot while distinct rankings and nocache fetch fresh', async () => {
  const original = await read()
  const single = await read({ thread: 'off' })
  const authorThread = await read({ context: 'thread' })
  const noReplies = await read({ replies: 'off' })
  await read({ replies: 'recent' })
  const fresh = await read({ nocache: true })
  const cached = await read({ format: 'json' })
  expect(fetchPosts).toHaveBeenCalledTimes(3)
  expect(single.cache).toBe('hit')
  expect(single.posts.map(p => p.id)).toEqual(['3'])
  expect(authorThread.cache).toBe('hit')
  expect(noReplies.cache).toBe('hit')
  expect(noReplies.posts.every(p => p.context !== 'reply')).toBe(true)
  expect(fresh.cache).toBe('bypass')
  expect(fresh.fetchedAt).not.toBe(original.fetchedAt)
  expect(cached.cache).toBe('hit')
  expect(cached.fetchedAt).toBe(original.fetchedAt)
})

test('narrow repost views reuse the confirmed original in the wrapper snapshot', async () => {
  const url = 'https://x.com/i/status/999'
  await read({ url })
  expect(await read({ url, thread: 'off' })).toMatchObject({ cache: 'hit', posts: [{ id: '3' }] })
  expect((await read({ url, context: 'thread' })).posts.some(post => post.id === '3')).toBe(true)
  expect(fetchPosts).toHaveBeenCalledTimes(1)
})

test('another representation cannot extend the source snapshot lifetime', async () => {
  const original = await read()
  await vi.advanceTimersByTimeAsync(59_000)
  const json = await read({ format: 'json' })
  expect(json.fetchedAt).toBe(original.fetchedAt)
  await vi.advanceTimersByTimeAsync(1_001)
  const refreshed = await read({ format: 'obsidian' })
  expect(refreshed.cache).toBe('miss')
  expect(refreshed.fetchedAt).not.toBe(original.fetchedAt)
  expect(fetchPosts).toHaveBeenCalledTimes(2)
})

test.each(['syndication', 'contextdev', 'firecrawl'] as const)(
  '%s expires after a minute and is replaced by a full snapshot with the configured TTL',
  async (source) => {
    vi.stubEnv('CACHE_TTL_SECONDS', '300')
    vi.mocked(fetchPosts).mockResolvedValueOnce({ tweets: [tweets[2]], source })
    const fallback = await read()
    expect(fallback).toMatchObject({ source, cache: 'miss' })
    expect(markdownResponse(fallback).headers['Vercel-CDN-Cache-Control']).toBe('public, s-maxage=60')
    expect(embedResponse(fallback, { origin: 'https://x.com' }).headers['Vercel-CDN-Cache-Control']).toBe('public, s-maxage=60')

    await vi.advanceTimersByTimeAsync(59_999)
    expect(await read({ format: 'json' })).toMatchObject({ source, cache: 'hit' })
    await vi.advanceTimersByTimeAsync(1)
    const recovered = await read({ thread: '2' })
    expect(recovered).toMatchObject({ source: 'fxtwitter', cache: 'miss', warnings: ['Thread truncated to 2 posts.'] })
    expect(markdownResponse(recovered).headers['Vercel-CDN-Cache-Control']).toBe('public, s-maxage=300, stale-while-revalidate=86400')
    expect(embedResponse(recovered, { origin: 'https://x.com' }).headers['Vercel-CDN-Cache-Control']).toBe('public, s-maxage=300, stale-while-revalidate=86400')

    await vi.advanceTimersByTimeAsync(299_999)
    expect(await read()).toMatchObject({ source: 'fxtwitter', cache: 'hit', postCount: 4 })
    await vi.advanceTimersByTimeAsync(1)
    expect(await read()).toMatchObject({ source: 'fxtwitter', cache: 'miss' })
    expect(fetchPosts).toHaveBeenCalledTimes(3)
  },
)

test.each([undefined, '2'])('malformed posts cannot poison a snapshot first requested with thread=%s', async (thread) => {
  vi.useRealTimers()
  // Model an invalid runtime payload without weakening the provider's static type.
  const malformed = JSON.parse('{"id":"4","text":123,"context":"thread"}')
  vi.mocked(fetchPosts).mockResolvedValueOnce({
    tweets: [...tweets.slice(0, 3), malformed], source: 'fxtwitter',
  }).mockResolvedValue({ tweets, source: 'fxtwitter' })

  await expect(convertTweet({ url, thread })).rejects.toThrow()
  const recovered = await convertTweet({ url })
  expect(recovered.cache).toBe('miss')
  expect(recovered.posts).toHaveLength(4)
  expect(recovered.body).toContain('continuation')
  expect(fetchPosts).toHaveBeenCalledTimes(2)
})

test('duplicate author handles cannot hide malformed metadata in a cached snapshot', async () => {
  vi.useRealTimers()
  const malformedAuthor = JSON.parse('{"screen_name":"example","followers":{"toLocaleString":null}}')
  vi.mocked(fetchPosts).mockResolvedValueOnce({
    tweets: tweets.map((tweet, index) => ({
      ...tweet,
      author: index === 0 ? { screen_name: 'example', followers: 10 } : malformedAuthor,
    })),
    source: 'fxtwitter',
  }).mockResolvedValue({ tweets, source: 'fxtwitter' })

  await expect(convertTweet({ url })).rejects.toThrow()
  const recovered = await convertTweet({ url, thread: '2', userinfo: 'all' })
  expect(recovered.cache).toBe('miss')
  expect(recovered.posts.map(post => post.id)).toEqual(['2', '3'])
  expect(fetchPosts).toHaveBeenCalledTimes(2)
})

test('warns about an incomplete primary result on both fresh and cached conversions', async () => {
  vi.mocked(fetchPosts).mockResolvedValue({ tweets, source: 'fxtwitter', gaps: ['article body', 'video playback'] })
  const fresh = await read()
  const cached = await read({ format: 'json' })
  expect(fresh.cache).toBe('miss')
  expect(cached.cache).toBe('hit')
  for (const result of [fresh, cached]) {
    expect(result.degraded).toBe(true)
    expect(result.warnings).toContain('Incomplete conversion — missing article body, video playback.')
    expect(result.body).toContain('> Incomplete conversion — missing article body, video playback.')
  }
})

test('reports gaps only in the posts included in each view of a cached thread', async () => {
  const partial = [
    { ...tweets[0], article: { preview_text: 'Article teaser' } },
    tweets[1],
    { ...tweets[2], truncated: true },
    tweets[3],
  ]
  vi.mocked(fetchPosts).mockResolvedValue({ tweets: partial, source: 'fxtwitter', gaps: ['article body', 'long-form text'] })
  const limited = await read({ thread: '2' })
  expect(limited.posts.map(post => post.id)).toEqual(['2', '3'])
  expect(limited.warnings).toEqual(['Thread truncated to 2 posts.', 'Incomplete conversion — missing long-form text.'])
  expect(limited.body).not.toContain('article body')
  const full = await read()
  expect(full.cache).toBe('hit')
  expect(full.warnings).toContain('Incomplete conversion — missing article body, long-form text.')
})
