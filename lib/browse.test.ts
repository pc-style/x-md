import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest'

vi.mock('@vercel/functions', () => ({ waitUntil: vi.fn() }))
vi.mock('./cache.js', async (original) => ({
  ...await original<typeof import('./cache.js')>(),
  buildCacheKey: vi.fn(() => 'browse-test'),
  cacheControlHeader: vi.fn(() => 'public, max-age=300'),
  vercelCacheControlHeader: vi.fn(() => 'public, s-maxage=300'),
  withCache: vi.fn(passthroughCache),
}))
/** Every request reaches the origin; the real layer is swapped in where caching itself is under test. */
async function passthroughCache(_key: string, _nocache: boolean, fn: () => Promise<unknown>) {
  return { value: await fn(), status: 'miss' as const }
}

vi.mock('./firecrawl.js', () => ({
  firecrawlSearchConfigured: vi.fn(() => true),
  searchFirecrawlStatuses: vi.fn(),
}))

vi.mock('./ratelimit.js', () => ({
  rateLimit: vi.fn(async () => ({ allowed: true, limit: 30, remaining: 29, retryAfter: 60 })),
}))

const kvStore = vi.hoisted(() => new Map<string, string>())
vi.mock('./kv.js', () => ({
  kv: () => ({
    get: async (key: string) => kvStore.get(key) ?? null,
    set: async (key: string, value: string) => { kvStore.set(key, value) },
    del: async (key: string) => { kvStore.delete(key) },
  }),
}))

vi.mock('./xsearch.js', () => ({
  xsearchConfigured: vi.fn(() => false),
  searchXStatuses: vi.fn(),
  searchXUsers: vi.fn(),
}))

vi.mock('./fxtwitter.js', async original => ({
  ...await original<typeof import('./fxtwitter.js')>(),
  FX_BASES: ['https://api.fxtwitter.com'],
  fetchFxProfile: vi.fn(),
  fetchFxProfileStatuses: vi.fn(),
  fetchFxConnections: vi.fn(),
  fetchFxConversationReplies: vi.fn(),
  searchFxStatuses: vi.fn(),
}))

import { browse, browseResponse, isOriginalPost, resetSearchBreaker } from './browse.js'
import { decodeTimelineCursor, snowflakeTime } from './fx-cursor.js'
import { waitUntil } from '@vercel/functions'
import { buildCacheKey, vercelCacheControlHeader, withCache } from './cache.js'
import { ConvertError, SearchAdmissionError, SharedSearchCapacityError } from './errors.js'
import { firecrawlSearchConfigured, searchFirecrawlStatuses } from './firecrawl.js'
import { rateLimit } from './ratelimit.js'
import { searchXStatuses, searchXUsers, xsearchConfigured } from './xsearch.js'
import { FxAccountMissingError, fetchFxConnections, fetchFxProfile, fetchFxProfileStatuses, searchFxStatuses } from './fxtwitter.js'

const realCache = await vi.importActual<typeof import('./cache.js')>('./cache.js')
const post = { id: '1', text: 'hello', url: 'https://x.com/ada/status/1', author: { screen_name: 'ada' } }
/** `n` distinct posts, ids `${prefix}1..n`. */
const posts = (n: number, prefix = 'p') => Array.from({ length: n }, (_, i) => ({ ...post, id: `${prefix}${i + 1}` }))

beforeEach(async () => {
  vi.clearAllMocks()
  await resetSearchBreaker()
})

describe('browse', () => {
  test('filters replies and reposts from a profile and includes source links', async () => {
    vi.mocked(fetchFxProfile).mockResolvedValue({ screen_name: 'ada', name: 'Ada' })
    vi.mocked(fetchFxProfileStatuses).mockResolvedValue({
      results: [post, { ...post, id: '2', replying_to: ['bob'] }, { ...post, id: '3', reposted_by: 'bob' }],
      cursor: { bottom: 'next' },
    })
    const result = await browse({ resource: 'profile', handle: 'ada', limit: 1, nocache: true })
    expect(result.posts).toHaveLength(1)
    expect(result.markdown).toContain('[@ada](https://x.com/ada)')
    expect(result.markdown).toContain('[Source](https://x.com/ada/status/1)')
    expect(result.markdown).toContain('cursor=profile%3Anext')
    expect(result.markdown).toContain('page=2')
  })

  test('matching timeline authors resolve ambiguous profile misses but never override a suspension', async () => {
    vi.mocked(fetchFxProfileStatuses).mockResolvedValue({ results: [
      { id: '1', author: { screen_name: 'bob' }, reposted_by: { screen_name: 'ada' } },
      { id: '2', author: { screen_name: 'Ada', id: '42' } },
    ] })
    vi.mocked(fetchFxProfile).mockRejectedValue(new FxAccountMissingError('inferred'))
    const input = { resource: 'profile', handle: 'ada', with_reposts: true, nocache: true }
    await expect(browse(input)).resolves.toMatchObject({ profile: { screen_name: 'Ada', id: '42' } })
    await expect(browse({ ...input, limit: 1 })).rejects.toMatchObject({ status: 404 })
    vi.mocked(fetchFxProfile).mockRejectedValueOnce(new FxAccountMissingError('explicit'))
    await expect(browse(input)).rejects.toMatchObject({ status: 404 })
    // A pooled base's 5xx or network failure is just as ambiguous as a lone base's.
    for (const code of ['upstream_rate_limited', 'fxtwitter_network']) {
      vi.mocked(fetchFxProfile).mockRejectedValueOnce(new ConvertError(503, 'down', code))
      await expect(browse(input)).resolves.toMatchObject({ profile: { screen_name: 'Ada' } })
    }
  })

  test('protected metadata overrides both a failed timeline and stale public posts', async () => {
    const input = { resource: 'profile', handle: 'ada', nocache: true }
    vi.mocked(fetchFxProfile).mockResolvedValue({ screen_name: 'ada', protected: true })
    vi.mocked(fetchFxProfileStatuses).mockRejectedValue(new ConvertError(503, 'outage', 'upstream_unavailable'))
    await expect(browse({ ...input, with_replies: true })).rejects.toMatchObject({ status: 404, code: 'not_found' })
    vi.mocked(fetchFxProfileStatuses).mockResolvedValue({ results: [post] })
    await expect(browse(input)).rejects.toMatchObject({ status: 404, code: 'not_found' })
    await expect(browse({ ...input, include_posts: false })).resolves.toMatchObject({ profile: { protected: true }, posts: [] })
  })

  test('a matching protected author resolves an ambiguous profile outage without serving posts', async () => {
    vi.mocked(fetchFxProfile).mockRejectedValue(new ConvertError(503, 'outage', 'upstream_unavailable'))
    vi.mocked(fetchFxProfileStatuses).mockResolvedValue({ results: [{ ...post, author: { ...post.author, protected: true } }] })
    await expect(browse({ resource: 'profile', handle: 'ada', nocache: true })).rejects.toMatchObject({ status: 404, code: 'not_found' })
  })

  test('a public profile with a broken timeline still reports the outage', async () => {
    vi.mocked(fetchFxProfile).mockResolvedValue({ screen_name: 'ada', protected: false })
    vi.mocked(fetchFxProfileStatuses).mockRejectedValue(new ConvertError(503, 'outage', 'upstream_unavailable'))
    await expect(browse({ resource: 'profile', handle: 'ada', nocache: true })).rejects.toMatchObject({ status: 503, code: 'upstream_unavailable' })
  })

  test('a missing account is a 404 even when its timeline fails first', async () => {
    vi.mocked(fetchFxProfile).mockImplementation(() => new Promise((_, reject) => setTimeout(() => reject(new ConvertError(404, 'The X account is missing or unavailable.', 'not_found')), 20)))
    vi.mocked(fetchFxProfileStatuses).mockRejectedValue(new ConvertError(503, 'X profile timeline could not be resolved upstream. Retry shortly.', 'upstream_unavailable', 30))
    await expect(browse({ resource: 'profile', handle: 'nobody', nocache: true })).rejects.toMatchObject({ status: 404, code: 'not_found' })
  })

  test('walks cursors sequentially for page=N and cuts blocks exactly at the limit', async () => {
    vi.mocked(searchFxStatuses)
      .mockResolvedValueOnce({ results: posts(20, 'a'), cursor: { bottom: 'page-2' } })
      .mockResolvedValueOnce({ results: posts(5, 'b'), cursor: { bottom: 'page-3' } })
      .mockResolvedValueOnce({ results: posts(20, 'c'), cursor: { bottom: 'page-4' } })
    const result = await browse({ resource: 'search', q: 'hello world', page: 2, nocache: true })
    expect(searchFxStatuses).toHaveBeenNthCalledWith(2, 'hello world', 'latest', 'page-2', 20)
    expect(searchFxStatuses).toHaveBeenNthCalledWith(3, 'hello world', 'latest', 'page-3', 20)
    // Block 2 = the 5 posts of page-2 plus 15 of page-3; the continuation re-reads page-3 and skips 15.
    expect(result.posts).toHaveLength(20)
    expect(result.posts?.map((p) => p.id)).toEqual([...posts(5, 'b'), ...posts(15, 'c')].map((p) => p.id))
    expect(result.nextCursor).toBe('fxtwitter:page-3@15')
    expect(result.markdown).toContain('/search?q=hello+world&feed=latest&cursor=fxtwitter%3Apage-3%4015')
    expect(result.markdown).toContain('/search?q=hello+world&feed=latest&page=3')
  })

  test('resumes from an offset cursor without loss or repeats', async () => {
    vi.mocked(searchFxStatuses).mockResolvedValueOnce({ results: posts(20, 'c'), cursor: { bottom: 'page-4' } }).mockResolvedValueOnce({ results: posts(20, 'd'), cursor: { bottom: 'page-5' } })
    const result = await browse({ resource: 'search', q: 'hello world', cursor: 'fxtwitter:page-3@15', nocache: true })
    expect(searchFxStatuses).toHaveBeenNthCalledWith(1, 'hello world', 'latest', 'page-3', 20)
    expect(result.posts?.map((p) => p.id)).toEqual([...posts(20, 'c').slice(15), ...posts(15, 'd')].map((p) => p.id))
    expect(result.nextCursor).toBe('fxtwitter:page-4@15')
  })

  test('reuses a large upstream page while walking numbered search blocks', async () => {
    vi.mocked(searchFxStatuses).mockResolvedValue({ results: posts(100), cursor: { bottom: 'next' } })
    const result = await browse({ resource: 'search', q: 'large page', page: 5, limit: 10, nocache: true })
    expect(result.posts?.map(({ id }) => id)).toEqual(posts(100).slice(40, 50).map(({ id }) => id))
    expect(result.nextCursor).toBe('fxtwitter:@50')
    expect(searchFxStatuses).toHaveBeenCalledTimes(1)
  })

  test('reuses offset blocks before fetching the next upstream followers page', async () => {
    const users = Array.from({ length: 70 }, (_, index) => ({ screen_name: `user${index}` }))
    vi.mocked(fetchFxConnections)
      .mockResolvedValueOnce({ results: users, cursor: { bottom: 'next' } })
      .mockResolvedValueOnce({ results: [{ screen_name: 'last' }] })
    const result = await browse({ resource: 'followers', handle: 'ada', page: 4, limit: 20, nocache: true })
    expect(result.users).toEqual([...users.slice(60), { screen_name: 'last' }])
    expect(result.nextCursor).toBeUndefined()
    expect(fetchFxConnections).toHaveBeenCalledTimes(2)
    expect(fetchFxConnections).toHaveBeenLastCalledWith('ada', 'followers', 'next', 20)
  })

  test('assembles up to 100 search results and appends date operators', async () => {
    vi.mocked(searchFxStatuses).mockImplementation(async (_q, _feed, cursor) => ({ results: posts(20, cursor ?? 'first'), cursor: { bottom: `${cursor ?? 'first'}+` } }))
    const result = await browse({ resource: 'search', q: 'x-md', limit: 100, since: '2025-01-01', until: '2025-02-01', nocache: true })
    expect(result.posts).toHaveLength(100)
    expect(result.limit).toBe(100)
    expect(searchFxStatuses).toHaveBeenCalledTimes(5)
    expect(searchFxStatuses).toHaveBeenCalledWith('x-md since_time:1735689600 until_time:1738368000', 'latest', undefined, 100)
    expect(result.query).toBe('x-md')
    expect(result.markdown).toContain('since=2025-01-01')
    expect(result.markdown).toContain('until=2025-02-01')
    await expect(browse({ resource: 'search', q: 'x', since: '2025-02-01', until: '2025-01-01', nocache: true })).rejects.toMatchObject({ code: 'invalid_option' })
  })

  test.each([
    { full: 'false', expected: false },
    { full: 'true', expected: true },
  ])('parses full=$full when building both continuation links', async ({ full, expected }) => {
    vi.mocked(searchFxStatuses).mockResolvedValue({ results: posts(20), cursor: { bottom: 'next' } })
    const result = await browse({ resource: 'search', q: 'x-md', full, limit: 7, page: 3, nocache: true })
    expect(result.markdown.includes('full=true')).toBe(expected)
    expect(result.markdown).toContain('limit=7')
    expect(result.markdown).toContain('cursor=fxtwitter%3Anext')
    expect(result.markdown).toContain('page=4')
  })

  test('dispatches following and caps the local limit', async () => {
    vi.mocked(fetchFxConnections).mockResolvedValue({ results: [{ screen_name: 'bob' }] })
    const result = await browse({ resource: 'following', handle: 'ada', limit: 999, nocache: true })
    expect(fetchFxConnections).toHaveBeenCalledWith('ada', 'following', undefined, 100)
    expect(result.users?.[0]?.screen_name).toBe('bob')
  })

  test('cuts a 70-per-page followers list exactly and resumes with an offset', async () => {
    const users = (n: number, prefix: string) => Array.from({ length: n }, (_, i) => ({ screen_name: `${prefix}${i + 1}` }))
    vi.mocked(fetchFxConnections).mockResolvedValue({ results: users(70, 'f'), cursor: { bottom: 'more' } })
    const first = await browse({ resource: 'followers', handle: 'ada', nocache: true })
    expect(first.users).toHaveLength(20)
    expect(first.nextCursor).toBe('@20')
    const second = await browse({ resource: 'followers', handle: 'ada', cursor: '@20', nocache: true })
    expect(second.users?.[0]?.screen_name).toBe('f21')
    expect(second.nextCursor).toBe('@40')
    const big = await browse({ resource: 'followers', handle: 'ada', limit: 100, nocache: true })
    expect(big.users).toHaveLength(100)
    expect(big.nextCursor).toBe('more@30')
  })

  test('produces structured JSON with response metadata', async () => {
    vi.mocked(searchFxStatuses).mockResolvedValue({ results: [post] })
    const result = await browse({ resource: 'search', q: 'x-md', full: true })
    const response = browseResponse(result, true)
    expect(response.headers['Content-Type']).toContain('application/json')
    expect(response.headers).toMatchObject({
      Vary: 'Accept',
      'Cache-Control': 'public, max-age=300',
      'Vercel-CDN-Cache-Control': 'public, s-maxage=600',
    })
    expect(response.headers['X-Source']).toBe('fxtwitter')
    expect(response.headers['X-Result-Count']).toBe('1')
    expect(JSON.parse(response.body)).toMatchObject({ resource: 'search', query: 'x-md' })
    expect(result.markdown).toContain('0 likes')
  })

  test('rejects Obsidian output on browse resources', async () => {
    await expect(browse({ resource: 'profile', handle: 'ada', format: 'obsidian' }))
      .rejects.toBeInstanceOf(ConvertError)
  })

})

test('provider filtering identifies replies and reposts', () => {
  expect(isOriginalPost(post)).toBe(true)
  expect(isOriginalPost({ ...post, replying_to_status: ['9'] })).toBe(false)
  expect(isOriginalPost({ ...post, reposted_by: { screen_name: 'bob' } })).toBe(false)
})

describe('search fallback', () => {
  const outage = new ConvertError(503, 'down', 'search_unavailable')

  test('neither shared nor personal exhaustion spends web-index capacity', async () => {
    const shared = new SharedSearchCapacityError(429, 'pool full', 'rate_limited', 42, 'account-ip')
    const personal = new ConvertError(429, 'quota reached', 'rate_limited', 42, 'account-ip')
    vi.mocked(xsearchConfigured).mockReturnValue(true)
    vi.mocked(searchFxStatuses).mockResolvedValue({ results: [], noTimeline: true })
    vi.mocked(searchXStatuses).mockRejectedValueOnce(personal).mockRejectedValue(shared)
    const input = { resource: 'search', q: 'hello', nocache: true }
    await expect(browse(input)).rejects.toBe(personal)
    await expect(browse({ ...input, require_live: true })).rejects.toBe(shared)
    await expect(browse(input)).rejects.toBe(shared)
    expect(searchFirecrawlStatuses).not.toHaveBeenCalled()
    vi.mocked(xsearchConfigured).mockReturnValue(false)
  })

  test('serves Firecrawl snippets as a degraded result when live search is down', async () => {
    vi.mocked(searchFxStatuses).mockRejectedValue(outage)
    vi.mocked(searchFirecrawlStatuses).mockResolvedValue([post])
    const result = await browse({ resource: 'search', q: 'hello', full: true, nocache: true })
    expect(searchFirecrawlStatuses).toHaveBeenCalledWith('hello', 'latest', 20)
    expect(result).toMatchObject({ source: 'firecrawl', degraded: true, posts: [post] })
    expect(result.markdown).toContain('> Live X search is unavailable')
    expect(result.markdown).not.toContain('likes')
    expect(result.markdown).not.toContain('Continue')
    const response = browseResponse(result, false)
    expect(response.headers).toMatchObject({ 'X-Source': 'firecrawl', 'X-Search-Degraded': 'true' })
  })

  test('does not fall back for continuations or when unconfigured', async () => {
    vi.mocked(searchFxStatuses).mockRejectedValue(outage)
    const unavailable = { status: 503, code: 'search_unavailable' }
    await expect(browse({ resource: 'search', q: 'hello', cursor: 'c1', nocache: true })).rejects.toMatchObject(unavailable)
    await expect(browse({ resource: 'search', q: 'hello', page: 2, nocache: true })).rejects.toMatchObject(unavailable)
    vi.mocked(firecrawlSearchConfigured).mockReturnValueOnce(false)
    await expect(browse({ resource: 'search', q: 'hello', nocache: true })).rejects.toMatchObject(unavailable)
    expect(searchFirecrawlStatuses).not.toHaveBeenCalled()
  })

  test('an out-of-credits web index answers with the live outage', async () => {
    vi.mocked(searchFxStatuses).mockRejectedValue(outage)
    vi.mocked(searchFirecrawlStatuses).mockRejectedValue(new ConvertError(503, 'out of credits', 'firecrawl_unavailable'))
    await expect(browse({ resource: 'search', q: 'hello', nocache: true })).rejects.toBe(outage)
  })

  test('does not fall back on other errors', async () => {
    const other = new ConvertError(502, 'boom', 'fxtwitter_error')
    vi.mocked(searchFxStatuses).mockRejectedValue(other)
    await expect(browse({ resource: 'search', q: 'hello', nocache: true })).rejects.toBe(other)
    expect(searchFirecrawlStatuses).not.toHaveBeenCalled()
  })

  test('a zero-match search with only the web index behind it answers empty without the breaker', async () => {
    vi.mocked(searchFxStatuses).mockResolvedValue({ results: [], noTimeline: true })
    vi.mocked(searchFirecrawlStatuses).mockResolvedValue([])
    const result = await browse({ resource: 'search', q: 'zzzznomatchzzzz', nocache: true })
    expect(result).toMatchObject({ source: 'fxtwitter', posts: [] })
    expect(result.degraded).toBeUndefined()
    expect(kvStore.has('search:fxtwitter:breaker')).toBe(false)
  })

  test('live results report the fxtwitter source and no degraded header', async () => {
    vi.mocked(searchFxStatuses).mockResolvedValue({ results: [post] })
    const result = await browse({ resource: 'search', q: 'hello', nocache: true })
    const response = browseResponse(result, false)
    expect(response.headers['X-Source']).toBe('fxtwitter')
    expect(response.headers['X-Search-Degraded']).toBeUndefined()
  })
})

describe('search provider chain', () => {
  const outage = new ConvertError(503, 'down', 'search_unavailable')
  const live = { id: '9', text: 'live', url: 'https://x.com/bob/status/9', author: { screen_name: 'bob' } }

  beforeEach(() => vi.mocked(xsearchConfigured).mockReturnValue(true))

  test('uses own accounts when FxTwitter is down and tags the cursor with the source', async () => {
    vi.mocked(searchFxStatuses).mockRejectedValue(outage)
    vi.mocked(searchXStatuses).mockResolvedValue({ results: [live], cursor: { bottom: 'raw-next' } })
    const result = await browse({ resource: 'search', q: 'hello', nocache: true })
    expect(searchXStatuses).toHaveBeenCalledWith('hello', 'latest', undefined, 20, { kind: 'public', ip: undefined })
    expect(result).toMatchObject({ source: 'xsearch', nextCursor: 'xsearch:raw-next' })
    expect(result.degraded).toBeUndefined()
    expect(result.markdown).toContain('cursor=xsearch%3Araw-next')
    expect(searchFirecrawlStatuses).not.toHaveBeenCalled()
    expect(browseResponse(result, false).headers['X-Source']).toBe('xsearch')
  })

  test('skips FxTwitter for a minute after it fails', async () => {
    vi.mocked(searchFxStatuses).mockRejectedValue(outage)
    vi.mocked(searchXStatuses).mockResolvedValue({ results: [live] })
    await browse({ resource: 'search', q: 'a', nocache: true })
    await browse({ resource: 'search', q: 'b', nocache: true })
    expect(searchFxStatuses).toHaveBeenCalledTimes(1)
    expect(searchXStatuses).toHaveBeenCalledTimes(2)
  })

  test('backs the breaker off further on each consecutive failure, and shares it across instances', async () => {
    vi.mocked(searchFxStatuses).mockRejectedValue(outage)
    vi.mocked(searchXStatuses).mockResolvedValue({ results: [live] })
    const start = Date.now()
    const clock = vi.spyOn(Date, 'now').mockReturnValue(start)
    await browse({ resource: 'search', q: 'a', nocache: true })

    // A cold instance inherits the cooldown instead of restarting the backoff.
    await resetSearchBreaker(true)
    await browse({ resource: 'search', q: 'b', nocache: true })
    expect(searchFxStatuses).toHaveBeenCalledTimes(1)

    // The first cooldown is a minute; the second failure doubles it.
    clock.mockReturnValue(start + 61_000)
    await browse({ resource: 'search', q: 'c', nocache: true })
    expect(searchFxStatuses).toHaveBeenCalledTimes(2)
    clock.mockReturnValue(start + 122_000)
    await browse({ resource: 'search', q: 'd', nocache: true })
    expect(searchFxStatuses).toHaveBeenCalledTimes(2)

    // A served search ends the outage, so the next one starts from the short cooldown again.
    clock.mockReturnValue(start + 200_000)
    vi.mocked(searchFxStatuses).mockResolvedValue({ results: posts(20) })
    await browse({ resource: 'search', q: 'e', nocache: true })
    expect([...kvStore.keys()]).toEqual([])
    clock.mockRestore()
  })

  test('a refused probe falls back without suppressing the next healthy search', async () => {
    vi.mocked(searchFxStatuses).mockRejectedValueOnce(new SearchAdmissionError(60)).mockResolvedValueOnce({ results: [live] })
    vi.mocked(searchXStatuses).mockResolvedValue({ results: [live] })
    const request = { resource: 'search', q: 'hello', nocache: true } as const
    expect((await browse(request)).source).toBe('xsearch')
    expect(kvStore.has('search:fxtwitter:breaker')).toBe(false)
    expect((await browse(request)).source).toBe('fxtwitter')
  })

  test('an FxTwitter outage opens the shared breaker', async () => {
    vi.mocked(searchFxStatuses).mockRejectedValue(outage)
    vi.mocked(searchXStatuses).mockResolvedValue({ results: [live] })
    await browse({ resource: 'search', q: 'hello', nocache: true })
    expect(JSON.parse(kvStore.get('search:fxtwitter:breaker') ?? '{}')).toMatchObject({ strikes: 1 })
  })

  test('a zero-match search answers empty and leaves the shared breaker alone', async () => {
    vi.mocked(searchFxStatuses).mockResolvedValueOnce({ results: [], noTimeline: true })
    vi.mocked(searchXStatuses).mockResolvedValue({ results: [] })
    const empty = await browse({ resource: 'search', q: 'zzzznomatchzzzz', nocache: true })
    expect(empty.posts).toEqual([])
    expect(kvStore.has('search:fxtwitter:breaker')).toBe(false)

    vi.mocked(searchFxStatuses).mockResolvedValue({ results: [live] })
    const next = await browse({ resource: 'search', q: 'cats', nocache: true })
    expect(next.source).toBe('fxtwitter')
    expect(searchFxStatuses).toHaveBeenCalledTimes(2)
    expect(kvStore.has('search:fxtwitter:breaker')).toBe(false)
  })

  test('an empty FxTwitter page with every other tier down is a 503 that leaves the breaker alone', async () => {
    vi.mocked(searchFxStatuses).mockResolvedValue({ results: [], noTimeline: true })
    vi.mocked(searchXStatuses).mockRejectedValue(outage)
    vi.mocked(firecrawlSearchConfigured).mockReturnValueOnce(false)
    await expect(browse({ resource: 'search', q: 'cats', nocache: true })).rejects.toBe(outage)
    expect(kvStore.has('search:fxtwitter:breaker')).toBe(false)
  })

  test('an empty FxTwitter page with no timeline opens the breaker once another source finds posts', async () => {
    vi.mocked(searchFxStatuses).mockResolvedValue({ results: [], noTimeline: true })
    vi.mocked(searchXStatuses).mockResolvedValue({ results: [live] })
    const result = await browse({ resource: 'search', q: 'cats', nocache: true })
    expect(result).toMatchObject({ source: 'xsearch', posts: [live] })
    expect(JSON.parse(kvStore.get('search:fxtwitter:breaker') ?? '{}')).toMatchObject({ strikes: 1 })
    await browse({ resource: 'search', q: 'dogs', nocache: true })
    expect(searchFxStatuses).toHaveBeenCalledTimes(1)
  })

  test('routes tagged cursors to their provider only', async () => {
    vi.mocked(searchXStatuses).mockResolvedValue({ results: [live] })
    await browse({ resource: 'search', q: 'hello', cursor: 'xsearch:abc', nocache: true })
    expect(searchFxStatuses).not.toHaveBeenCalled()
    expect(searchXStatuses).toHaveBeenCalledWith('hello', 'latest', 'abc', 20, { kind: 'public', ip: undefined })

    vi.mocked(searchFxStatuses).mockResolvedValue({ results: posts(20), cursor: { bottom: 'n2' } })
    const legacy = await browse({ resource: 'search', q: 'hello', cursor: 'legacy-cursor', nocache: true })
    expect(searchFxStatuses).toHaveBeenLastCalledWith('hello', 'latest', 'legacy-cursor', 20)
    expect(legacy.nextCursor).toBe('fxtwitter:n2')
  })

  test('falls through to Firecrawl only after every live provider fails, and 503s otherwise', async () => {
    vi.mocked(searchFxStatuses).mockRejectedValue(outage)
    vi.mocked(searchXStatuses).mockRejectedValue(outage)
    vi.mocked(searchFirecrawlStatuses).mockResolvedValue([post])
    const result = await browse({ resource: 'search', q: 'hello', nocache: true })
    expect(result.source).toBe('firecrawl')
    await expect(browse({ resource: 'search', q: 'hello', cursor: 'xsearch:abc', nocache: true })).rejects.toBe(outage)
  })
})

describe('search per-IP limit', () => {
  test('counts only live lookups and rejects with 429 + retryAfter when exceeded', async () => {
    vi.mocked(searchFxStatuses).mockResolvedValue({ results: [post] })
    await browse({ resource: 'search', q: 'hello', nocache: true, ip: '1.2.3.4' })
    expect(rateLimit).toHaveBeenCalledWith('search:ip:1.2.3.4', 5, 60)
    vi.mocked(rateLimit).mockResolvedValueOnce({ allowed: false, limit: 30, remaining: 0, retryAfter: 17 })
    // The policy name travels on the error: it is what the response layer reports as exhausted.
    await expect(browse({ resource: 'search', q: 'hello', nocache: true, ip: '1.2.3.4' }))
      .rejects.toMatchObject({ status: 429, code: 'rate_limited', retryAfter: 17, policy: 'search-ip' })
    expect(searchFxStatuses).toHaveBeenCalledTimes(1)
  })

  test('a keyed caller is gated by the looser per-key burst and names that policy', async () => {
    vi.mocked(searchFxStatuses).mockResolvedValue({ results: [post] })
    const caller = { kind: 'key' as const, id: 'k1', limit: 40 }
    await browse({ resource: 'search', q: 'hello', nocache: true, ip: '1.2.3.4', caller })
    expect(rateLimit).toHaveBeenCalledWith('search:key:k1', 30, 60)
    vi.mocked(rateLimit).mockResolvedValueOnce({ allowed: false, limit: 30, remaining: 0, retryAfter: 9 })
    await expect(browse({ resource: 'search', q: 'hello', nocache: true, ip: '1.2.3.4', caller }))
      .rejects.toMatchObject({ status: 429, retryAfter: 9, policy: 'search-key' })
  })

  test('skips the limiter without an IP and never counts a cache hit', async () => {
    vi.mocked(searchFxStatuses).mockResolvedValue({ results: [post] })
    await browse({ resource: 'search', q: 'hello', nocache: true })
    expect(rateLimit).not.toHaveBeenCalled()
    vi.mocked(withCache).mockResolvedValueOnce({ value: { resource: 'search', markdown: '', page: 1, limit: 20, source: 'fxtwitter' }, status: 'hit' })
    await browse({ resource: 'search', q: 'hello', ip: '1.2.3.4' })
    expect(rateLimit).not.toHaveBeenCalled()
  })
})

describe('cache lookup and admission', () => {
  const stored: string[] = []
  beforeEach(async () => {
    vi.mocked(xsearchConfigured).mockReturnValue(false)
    // Memory layer only; a shared store is stubbed in where a test needs to see the lookup.
    vi.stubEnv('CACHE_PERSIST', '0')
    vi.stubEnv('KV_REST_API_URL', '')
    vi.stubEnv('UPSTASH_REDIS_REST_URL', '')
    realCache.resetMemoryCache()
    vi.mocked(withCache).mockImplementation(realCache.withCache)
    stored.length = 0
  })
  afterEach(() => {
    vi.mocked(withCache).mockImplementation(passthroughCache)
    vi.mocked(buildCacheKey).mockImplementation(() => 'browse-test')
    vi.mocked(vercelCacheControlHeader).mockImplementation(() => 'public, s-maxage=300')
    vi.unstubAllEnvs()
    vi.unstubAllGlobals()
    vi.useRealTimers()
  })
  test('presentation and handle spelling share one cache entry and still render per request', async () => {
    vi.mocked(buildCacheKey).mockImplementation(realCache.buildCacheKey)
    vi.mocked(fetchFxProfile).mockResolvedValue({ screen_name: 'Ada', name: 'Ada', followers: 7 })
    vi.mocked(fetchFxProfileStatuses).mockResolvedValue({ results: posts(3), cursor: { bottom: 'next' } })
    const variants = [
      { handle: 'ada' },
      { handle: 'Ada', full: 'true' },
      { handle: '@ADA', format: 'json' },
      { handle: 'ada', full: '1', format: 'markdown', q: 'ignored', feed: 'top', since: '2025-01-01', require_live: 'true', id: '9' },
    ]
    const served = []
    for (const variant of variants) served.push(await browse({ resource: 'profile', limit: 2, ...variant }))
    expect(fetchFxProfile).toHaveBeenCalledTimes(1)
    expect(served.map((result) => result.cache)).toEqual(['miss', 'hit', 'hit', 'hit'])
    for (const [index, variant] of variants.entries()) {
      const fresh = await browse({ resource: 'profile', limit: 2, ...variant, nocache: true })
      expect(JSON.stringify({ ...served[index], cache: 'bypass' })).toBe(JSON.stringify(fresh))
    }
    expect(served[2].markdown).toContain('(/ADA?')
    expect(served[1].markdown).toContain('Followers: 7')
    expect(served[0].markdown).not.toContain('Followers: 7')
  })

  test('search keys normalize the feed and query whitespace but keep the query', async () => {
    vi.mocked(buildCacheKey).mockImplementation(realCache.buildCacheKey)
    vi.mocked(searchFxStatuses).mockResolvedValue({ results: [post] })
    await browse({ resource: 'search', q: 'x-md', ip: '1.2.3.4' })
    expect(await browse({ resource: 'search', q: ' x-md ', feed: 'Latest', full: 'true', ip: '1.2.3.4' })).toMatchObject({ cache: 'hit' })
    expect(await browse({ resource: 'search', q: 'x-md', feed: 'top', ip: '1.2.3.4' })).toMatchObject({ cache: 'miss' })
    expect(await browse({ resource: 'search', q: 'X-MD', ip: '1.2.3.4' })).toMatchObject({ cache: 'miss' })
  })

  test('a live-only fill can rescue the same ordinary search, never the reverse during an outage', async () => {
    vi.useFakeTimers({ toFake: ['Date'] })
    vi.mocked(buildCacheKey).mockImplementation(realCache.buildCacheKey)
    sharedStore()
    const input = { resource: 'search', q: 'hello' }
    const down = new ConvertError(503, 'down', 'search_unavailable')
    vi.mocked(searchFxStatuses).mockResolvedValueOnce({ results: [post] }).mockRejectedValue(down)
    await browse({ ...input, require_live: true })
    realCache.resetMemoryCache()
    await Promise.all(vi.mocked(waitUntil).mock.calls.map(([write]) => write))
    vi.setSystemTime(Date.now() + 600_000)
    expect(await browse(input)).toMatchObject({ staleAt: expect.any(String), posts: [post] })
    await expect(browse({ ...input, require_live: true })).rejects.toMatchObject({ code: 'search_unavailable' })
    expect(searchFirecrawlStatuses).not.toHaveBeenCalled()
  })

  test('a retained live page takes priority over web snippets during an outage', async () => {
    vi.useFakeTimers({ toFake: ['Date'] })
    const input = { resource: 'search', q: 'hello' }
    vi.mocked(searchFxStatuses).mockResolvedValueOnce({ results: [post] }).mockRejectedValue(new ConvertError(503, 'down', 'search_unavailable'))
    vi.mocked(searchFirecrawlStatuses).mockRejectedValue(new ConvertError(503, 'down', 'firecrawl_network'))
    await browse(input)
    vi.setSystemTime(Date.now() + 600_000)
    expect(await browse(input)).toMatchObject({ staleAt: expect.any(String), posts: [post] })
    expect(searchFirecrawlStatuses).not.toHaveBeenCalled()
  })

  test('an ambiguous empty continuation page never replaces its retained live page', async () => {
    vi.useFakeTimers({ toFake: ['Date'] })
    const input = { resource: 'search', q: 'hello', cursor: 'fxtwitter:page2' }
    vi.mocked(searchFxStatuses).mockResolvedValueOnce({ results: [post] }).mockResolvedValue({ results: [], noTimeline: true })
    await browse(input)
    vi.setSystemTime(Date.now() + 600_000)
    expect(await browse(input)).toMatchObject({ staleAt: expect.any(String), posts: [post] })
  })

  test('a stalled continuation serves its retained page instead of replacing it', async () => {
    vi.useFakeTimers({ toFake: ['Date'] })
    const input = { resource: 'search', q: 'hello', cursor: 'fxtwitter:page2' }
    vi.mocked(searchFxStatuses).mockResolvedValueOnce({ results: [post] }).mockResolvedValue({ results: [], cursor: { bottom: 'page3' } })
    await browse(input)
    vi.setSystemTime(Date.now() + 600_000)
    expect(await browse(input)).toMatchObject({ staleAt: expect.any(String), posts: [post] })
    vi.setSystemTime(Date.now() + 120_000)
    expect(await browse(input)).toMatchObject({ staleAt: expect.any(String), posts: [post] })
  })

  test('a stalled users continuation serves its retained page instead of replacing it', async () => {
    vi.useFakeTimers({ toFake: ['Date'] })
    vi.mocked(xsearchConfigured).mockReturnValue(true)
    const user = { screen_name: 'ada', name: 'Ada' }
    const input = { resource: 'search', feed: 'users', q: 'hello', cursor: 'xsearch:page2' }
    vi.mocked(searchXUsers).mockResolvedValueOnce({ results: [user] }).mockResolvedValue({ results: [], cursor: { bottom: 'page3' } })
    await browse(input)
    vi.setSystemTime(Date.now() + 600_000)
    expect(await browse(input)).toMatchObject({ staleAt: expect.any(String), users: [user] })
  })

  test('only shared outages can serve matching expired search pages, without extending their lifetime', async () => {
    vi.useFakeTimers({ toFake: ['Date'] })
    const start = Date.now()
    vi.mocked(buildCacheKey).mockImplementation(realCache.buildCacheKey)
    vi.mocked(xsearchConfigured).mockReturnValue(true)
    vi.mocked(searchXStatuses).mockResolvedValue({ results: [post] })
    const input = { resource: 'search', feed: 'photos', q: 'hello', ip: '1.2.3.4' }
    await browse(input)
    await browse({ ...input, require_live: true })
    vi.setSystemTime(start + 600_000)
    const shared = new SharedSearchCapacityError(429, 'pool full', 'rate_limited')
    vi.mocked(searchXStatuses).mockRejectedValue(shared)
    const result = await browse(input)
    const staleAt = new Date(start).toISOString()
    expect(result).toMatchObject({ staleAt, cache: 'hit', posts: [post] })
    expect(result.markdown).toContain(`Showing cached results from ${staleAt}`)
    expect(browseResponse(result, true).headers).toMatchObject({ 'X-Search-Stale-At': staleAt, 'Vercel-CDN-Cache-Control': 'no-store' })
    for (const change of [{ q: 'different' }, { require_live: true }, { nocache: true }, { page: 2 }]) {
      await expect(browse({ ...input, ...change })).rejects.toBe(shared)
    }
    const personal = new ConvertError(429, 'personal', 'rate_limited')
    vi.mocked(searchXStatuses).mockRejectedValueOnce(personal)
    await expect(browse(input)).rejects.toBe(personal)
    const down = new ConvertError(503, 'down', 'search_unavailable')
    vi.mocked(searchXStatuses).mockRejectedValue(down)
    vi.setSystemTime(start + 3599_999)
    expect(await browse(input)).toMatchObject({ staleAt })
    vi.setSystemTime(start + 3600_000)
    await expect(browse(input)).rejects.toBe(down)
  })

  test('each resource keeps its own TTL in the app cache and at the CDN', async () => {
    const ttls: number[] = []
    vi.mocked(withCache).mockImplementation(async (_key, _nocache, fn, ttlFor) => {
      const value = await fn()
      ttls.push(ttlFor?.(value) ?? 0)
      return { value, status: 'miss' }
    })
    vi.mocked(fetchFxProfile).mockResolvedValue({ screen_name: 'ada' })
    vi.mocked(fetchFxProfileStatuses).mockResolvedValue({ results: [] })
    vi.mocked(fetchFxConnections).mockResolvedValue({ results: [] })
    vi.mocked(searchFxStatuses).mockResolvedValue({ results: [post] })
    const results = [
      await browse({ resource: 'profile', handle: 'ada' }),
      await browse({ resource: 'search', q: 'x-md' }),
      await browse({ resource: 'followers', handle: 'ada' }),
    ]
    expect(ttls).toEqual([30 * 60_000, 10 * 60_000, 6 * 3600_000])
    vi.mocked(vercelCacheControlHeader).mockImplementation(realCache.vercelCacheControlHeader)
    expect(results.map((result) => browseResponse(result, false).headers['Vercel-CDN-Cache-Control'])).toEqual([
      'public, s-maxage=1800, stale-while-revalidate=7200',
      'public, s-maxage=600',
      'public, s-maxage=21600, stale-while-revalidate=86400',
    ])
  })

  /** A shared store that survives a cold instance. */
  const sharedStore = () => {
    const entries = new Map<string, string>()
    vi.stubEnv('KV_REST_API_URL', 'https://kv.example')
    vi.stubEnv('KV_REST_API_TOKEN', 'tok')
    vi.stubGlobal('fetch', vi.fn(async (_url: string, init: RequestInit) => {
      const commands = JSON.parse(String(init.body)) as string[][]
      stored.push(...commands.map((command) => command[0]!))
      return Response.json(commands.map(([command, ...args]) => {
        if (command === 'SET') entries.set(args[0], args[1])
        return { result: command === 'MGET' ? args.map(key => entries.get(key) ?? null) : entries.get(args[0]) ?? null }
      }))
    }))
  }

  test('a miss looks the cache up at once but waits for admission before any gate or provider; a denial throws 429 and stores nothing', async () => {
    sharedStore()
    vi.mocked(searchFxStatuses).mockResolvedValue({ results: [post] })
    let admit!: (allowed: boolean) => void
    const pending = browse({ resource: 'search', q: 'hello', ip: '1.2.3.4' }, { admission: new Promise((resolve) => { admit = resolve }) })
    await vi.waitFor(() => expect(stored).toEqual(['MGET']))
    expect(rateLimit).not.toHaveBeenCalled()
    admit(false)
    await expect(pending).rejects.toMatchObject({ status: 429, code: 'rate_limited' })
    expect(rateLimit).not.toHaveBeenCalled()
    expect(searchFxStatuses).not.toHaveBeenCalled()
    expect(stored).toEqual(['MGET'])
    // Nothing was stored for the denied caller: an admitted request still goes to the provider.
    expect(await browse({ resource: 'search', q: 'hello', ip: '1.2.3.4' }, { admission: Promise.resolve(true) })).toMatchObject({ cache: 'miss', source: 'fxtwitter' })
    expect(searchFxStatuses).toHaveBeenCalledTimes(1)
    expect(withCache).toHaveBeenLastCalledWith('browse-test', false, expect.any(Function), expect.any(Function), expect.any(String), expect.objectContaining({ admission: expect.any(Promise), defer: waitUntil, retainFor: expect.any(Function) }))
    // Only a page the outage fallback could serve is kept past its TTL.
    const { retainFor } = vi.mocked(withCache).mock.lastCall![5]!
    expect([{ posts: [post] }, { posts: [] }, { posts: [post], degraded: true }, { posts: [post], warnings: ['x'] }].map(retainFor!)).toEqual([3600_000, undefined, undefined, undefined])
  })

  test('a cached result still waits for admission and is withheld from a denied caller', async () => {
    vi.mocked(searchFxStatuses).mockResolvedValue({ results: [post] })
    expect(await browse({ resource: 'search', q: 'hello', ip: '1.2.3.4' }, { admission: Promise.resolve(true) })).toMatchObject({ cache: 'miss' })
    await expect(browse({ resource: 'search', q: 'hello', ip: '9.9.9.9' }, { admission: Promise.resolve(false) })).rejects.toMatchObject({ status: 429 })
    const served = await browse({ resource: 'search', q: 'hello', ip: '9.9.9.9' }, { admission: Promise.resolve(true) })
    expect(served).toMatchObject({ cache: 'hit', source: 'fxtwitter' })
    // One provider call and one burst-gate charge: the miss paid, the hit did not.
    expect(searchFxStatuses).toHaveBeenCalledTimes(1)
    expect(rateLimit).toHaveBeenCalledTimes(1)
  })

  test('a validation failure never leaves a failing admission unobserved', async () => {
    const rejections: unknown[] = []
    const listeners = process.listeners('unhandledRejection')
    process.removeAllListeners('unhandledRejection')
    process.on('unhandledRejection', (reason) => { rejections.push(reason) })
    try {
      const failure = new Error('store unreachable')
      await expect(browse({ resource: 'nope' }, { admission: Promise.reject(failure) })).rejects.toMatchObject({ status: 400, code: 'invalid_resource' })
      // Node reports an orphaned rejection only once the microtask queue has drained.
      await new Promise((resolve) => setTimeout(resolve, 0))
      await new Promise((resolve) => setTimeout(resolve, 0))
    } finally {
      process.removeAllListeners('unhandledRejection')
      for (const listener of listeners) process.on('unhandledRejection', listener)
    }
    expect(rejections).toEqual([])
  })

  test('an admitted miss is stored without holding up the result, with the short TTL when degraded', async () => {
    vi.useFakeTimers()
    vi.mocked(searchFxStatuses).mockRejectedValue(new ConvertError(503, 'down', 'search_unavailable'))
    vi.mocked(searchFirecrawlStatuses).mockResolvedValue([post])
    const degraded = await browse({ resource: 'search', q: 'hello', ip: '1.2.3.4' }, { admission: Promise.resolve(true) })
    expect(degraded).toMatchObject({ cache: 'miss', degraded: true })
    // The durable write was handed off rather than awaited.
    expect(waitUntil).toHaveBeenCalledTimes(1)
    expect(waitUntil).toHaveBeenCalledWith(expect.any(Promise))
    vi.setSystemTime(Date.now() + 59_000)
    expect(await browse({ resource: 'search', q: 'hello', ip: '1.2.3.4' })).toMatchObject({ cache: 'hit', degraded: true })
    vi.setSystemTime(Date.now() + 2_000)
    await resetSearchBreaker()
    vi.mocked(searchFxStatuses).mockResolvedValue({ results: [post] })
    expect(await browse({ resource: 'search', q: 'hello', ip: '1.2.3.4' })).toMatchObject({ cache: 'miss', source: 'fxtwitter' })
    expect(waitUntil).toHaveBeenCalledTimes(2)
  })
})

describe('search modes', () => {
  test.each(['Photos', 'Videos', 'media'])('routes %s to own accounts with a 20-result cap', async (feed) => {
    vi.mocked(xsearchConfigured).mockReturnValue(true)
    vi.mocked(searchXStatuses).mockResolvedValue({ results: Array.from({ length: 30 }, () => post) })
    const result = await browse({ resource: 'search', q: 'hello', feed, limit: 50, nocache: true })
    expect(result.posts).toHaveLength(20)
    expect(searchXStatuses).toHaveBeenCalledWith('hello', feed === 'Videos' ? 'videos' : 'photos', undefined, 20, { kind: 'public', ip: undefined })
    expect(searchFxStatuses).not.toHaveBeenCalled()
    expect(searchFirecrawlStatuses).not.toHaveBeenCalled()
  })

  test('renders users, counts them, and preserves their cursor and feed', async () => {
    vi.mocked(xsearchConfigured).mockReturnValue(true)
    vi.mocked(searchXUsers).mockResolvedValue({ results: [{ name: 'Ada', screen_name: 'ada', followers: 42 }], cursor: { bottom: 'next' } })
    const result = await browse({ resource: 'search', q: 'ada', feed: 'Users', full: true, cursor: 'xsearch:prev', nocache: true })
    expect(searchXUsers).toHaveBeenCalledWith('ada', 'prev', 20, { kind: 'public', ip: undefined })
    expect(result.posts).toBeUndefined()
    expect(result.markdown).toContain('Ada (@ada)')
    expect(result.markdown).toContain('42 followers')
    expect(result.markdown).toContain('feed=users&cursor=xsearch%3Anext')
    expect(browseResponse(result, true).headers['X-Result-Count']).toBe('1')
  })

  test.each(['photos', 'videos', 'users'])('does not degrade %s into unrelated posts', async (feed) => {
    vi.mocked(xsearchConfigured).mockReturnValue(false)
    await expect(browse({ resource: 'search', q: 'hello', feed, nocache: true })).rejects.toMatchObject({ code: 'search_unavailable' })
    expect(searchFirecrawlStatuses).not.toHaveBeenCalled()
  })
})

test('passes the same IP through every page of an account-backed search', async () => {
  vi.mocked(xsearchConfigured).mockReturnValue(true)
  vi.mocked(searchXStatuses).mockResolvedValue({ results: [post], cursor: { bottom: 'next' } })
  await browse({ resource: 'search', q: 'hello', feed: 'photos', page: 2, ip: '1.2.3.4', nocache: true })
  expect(searchXStatuses).toHaveBeenNthCalledWith(1, 'hello', 'photos', undefined, 20, { kind: 'public', ip: '1.2.3.4' })
  expect(searchXStatuses).toHaveBeenNthCalledWith(2, 'hello', 'photos', 'next', 20, { kind: 'public', ip: '1.2.3.4' })
})

describe('profile pages', () => {
  const REAL = 'DAAHCgABHRyg62a__-8LAAIAAAATMjA5NzM5NzkzMDA4ODkzNTcwNQgAAwAAAAIAAA'
  const mine = (id: number, extra: Partial<typeof post> = {}) => ({ ...post, id: (2_000_000_000_000_000_000n + BigInt(id)).toString(), ...extra })

  test('keeps replies and reposts only when asked, and drops other authors', async () => {
    vi.mocked(fetchFxProfile).mockResolvedValue({ screen_name: 'ada', name: 'Ada' })
    vi.mocked(fetchFxProfileStatuses).mockResolvedValue({
      results: [
        mine(1),
        mine(2, { replying_to: { screen_name: 'bob', status: '9' } }),
        mine(3, { author: { screen_name: 'bob' }, reposted_by: { screen_name: 'ada' } }),
        mine(4, { author: { screen_name: 'bob' } }),
      ],
      cursor: { bottom: REAL },
    })
    const all = await browse({ resource: 'profile', handle: 'ada', limit: 3, with_replies: 'true', with_reposts: 'true', nocache: true })
    expect(all.posts?.map((p) => p.id?.slice(-1))).toEqual(['1', '2', '3'])
    expect(all.markdown).toContain('with_replies=true')
    expect(all.markdown).toContain('with_reposts=true')
    expect(fetchFxProfileStatuses).toHaveBeenCalledWith('ada', undefined, 100, { browse: true, withReplies: true, retries: 2 })
    const replies = await browse({ resource: 'profile', handle: 'ada', with_replies: 'true', nocache: true })
    expect(replies.posts?.map((p) => p.id?.slice(-1))).toEqual(['1', '2'])
    const originals = await browse({ resource: 'profile', handle: 'ada', nocache: true })
    expect(originals.posts?.map((p) => p.id?.slice(-1))).toEqual(['1'])
    expect(fetchFxProfileStatuses).toHaveBeenLastCalledWith('ada', REAL, 100, { browse: true, withReplies: false, retries: 2 })
  })

  test('an older conversation parent does not displace a newer original at the page boundary', async () => {
    vi.mocked(fetchFxProfile).mockResolvedValue({ screen_name: 'ada' })
    vi.mocked(fetchFxProfileStatuses).mockRejectedValueOnce(new ConvertError(503, 'down', 'upstream_unavailable')).mockResolvedValue({ results: [
      { ...mine(1), created_timestamp: 100 },
      { ...mine(3), created_timestamp: 300, replying_to_status: [mine(1).id] },
      { ...mine(2), created_timestamp: 200 },
    ] })
    const input = { resource: 'profile', handle: 'ada', limit: 1, nocache: true }
    const first = await browse(input)
    expect(first.posts?.[0].id).toBe(mine(2).id)
    expect(first.nextCursor).toBe('profile:mixed:@1')
    const second = await browse({ ...input, cursor: first.nextCursor })
    expect(second.posts?.[0].id).toBe(mine(1).id)
    expect(fetchFxProfileStatuses).toHaveBeenLastCalledWith('ada', undefined, 100, { browse: true, withReplies: true, retries: 2 })
  })

  test('assembles up to 100 posts from several upstream pages and cuts exactly at the limit', async () => {
    vi.mocked(fetchFxProfile).mockResolvedValue({ screen_name: 'ada', name: 'Ada' })
    let next = 300
    vi.mocked(fetchFxProfileStatuses).mockImplementation(async () => {
      const results = Array.from({ length: 30 }, () => mine(next--))
      return { results, cursor: { bottom: `page-${next}` } }
    })
    const result = await browse({ resource: 'profile', handle: 'ada', limit: 100, nocache: true })
    expect(result.posts).toHaveLength(100)
    expect(result.limit).toBe(100)
    expect(fetchFxProfileStatuses).toHaveBeenCalledTimes(4)
    expect(result.nextCursor).toBe('profile:page-210@10')
  })

  test('repost-heavy pages respect limit and resume without losing overflow', async () => {
    vi.mocked(fetchFxProfile).mockResolvedValue({ screen_name: 'ada' })
    const rt = (id: number) => mine(id, { author: { screen_name: 'bob' }, reposted_by: { screen_name: 'ada' } })
    vi.mocked(fetchFxProfileStatuses).mockImplementation(async (_h, cursor) => cursor === 'end' ? { results: [] } : {
      results: [mine(9), rt(8), rt(7), rt(6), mine(5)], cursor: { bottom: 'end' },
    })
    const first = await browse({ resource: 'profile', handle: 'ada', limit: 2, with_reposts: 'true' })
    const second = await browse({ resource: 'profile', handle: 'ada', limit: 2, with_reposts: 'true', cursor: first.nextCursor })
    const third = await browse({ resource: 'profile', handle: 'ada', limit: 2, with_reposts: 'true', cursor: second.nextCursor })
    expect([...first.posts!, ...second.posts!, ...third.posts!].map(p => p.id?.slice(-1))).toEqual(['9', '8', '7', '6', '5'])
    expect(first.posts).toHaveLength(2)
    expect(second.posts).toHaveLength(2)
    expect(third.nextCursor).toBeUndefined()
  })

  test.each([[502, 'partial_upstream_failure'], [503, 'upstream_unavailable']] as const)('preserves the `until` seek on %i but never switches continuations', async (status, code) => {
    vi.mocked(fetchFxProfile).mockResolvedValue({ screen_name: 'ada', name: 'Ada' })
    const failure = new ConvertError(status, 'down', code)
    vi.mocked(fetchFxProfileStatuses).mockRejectedValueOnce(failure).mockResolvedValue({ results: [mine(1)] })
    await browse({ resource: 'profile', handle: 'ada', until: '2026-03-01', nocache: true })
    const cursor = vi.mocked(fetchFxProfileStatuses).mock.calls[0][1]!
    expect(snowflakeTime(decodeTimelineCursor(cursor)!.sortIndex)).toBe(Date.UTC(2026, 2, 1))
    expect(fetchFxProfileStatuses).toHaveBeenNthCalledWith(2, 'ada', cursor, 100, { browse: true, withReplies: true, retries: 2 })
    vi.mocked(fetchFxProfileStatuses).mockRejectedValueOnce(failure)
    await expect(browse({ resource: 'profile', handle: 'ada', cursor: `profile:${cursor}`, nocache: true })).rejects.toBe(failure)
    await expect(browse({ resource: 'profile', handle: 'ada', until: 'soon', nocache: true })).rejects.toMatchObject({ code: 'invalid_option' })
  })
})

test('identity-only profile lookup does not spend a timeline request', async () => {
  vi.mocked(fetchFxProfile).mockResolvedValue({ screen_name: 'ada', avatar_url: 'https://pbs.twimg.com/ada.jpg' })
  const result = await browse({ resource: 'profile', handle: 'ada', include_posts: 'false' })
  expect(result.profile?.screen_name).toBe('ada')
  expect(fetchFxProfileStatuses).not.toHaveBeenCalled()
  expect(result.posts).toEqual([])
})

test('require_live refuses web snippets when mention search is unavailable', async () => {
  vi.mocked(xsearchConfigured).mockReturnValue(false)
  vi.mocked(searchFxStatuses).mockRejectedValue(new ConvertError(503, 'unavailable', 'search_unavailable'))
  await expect(browse({ resource: 'search', q: '@ada', require_live: 'true' })).rejects.toMatchObject({ code: 'search_unavailable' })
  expect(searchFirecrawlStatuses).not.toHaveBeenCalled()
})

test('direct replies have bounded sample semantics, without fake pagination', async () => {
  const {fetchFxConversationReplies} = await import('./fxtwitter.js')
  vi.mocked(fetchFxConversationReplies).mockResolvedValue([post])
  const result=await browse({resource:'replies',id:'20',limit:100})
  expect(result.posts).toEqual([post])
  expect(result.nextCursor).toBeUndefined()
  expect(fetchFxConversationReplies).toHaveBeenCalledWith('20','recency',100,undefined,true)
  await expect(browse({resource:'replies',id:'20',cursor:'next'})).rejects.toMatchObject({code:'invalid_option'})
})


test('search exposes empty continuation pages without walking an arbitrary cursor chain', async () => {
  vi.mocked(xsearchConfigured).mockReturnValue(true)
  vi.mocked(searchXStatuses).mockResolvedValue({ results: [], cursor: { bottom: 'different-empty' } })
  const result = await browse({ resource: 'search', q: '@ada', cursor: 'xsearch:current', nocache: true })
  expect(result.warnings).toEqual(['empty_page'])
  expect(result.markdown).toContain('Incomplete pagination')
  expect(result.nextCursor).toBe('xsearch:current')
  expect(searchXStatuses).toHaveBeenCalledTimes(1)
})

test('search marks repeated cursors incomplete while retaining page results', async () => {
  vi.mocked(xsearchConfigured).mockReturnValue(true)
  vi.mocked(searchXStatuses).mockResolvedValue({ results: [post], cursor: { bottom: 'current' } })
  const result = await browse({ resource: 'search', q: '@ada', cursor: 'xsearch:current', nocache: true })
  expect(result.posts).toEqual([post])
  expect(result.warnings).toEqual(['repeated_cursor'])
  expect(result.nextCursor).toBeUndefined()
})
