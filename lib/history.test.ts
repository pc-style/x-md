import { beforeEach, describe, expect, test, vi } from 'vitest'
import { waitUntil } from '@vercel/functions'
import { browse, type BrowseResult } from './browse.js'

vi.mock('@vercel/functions', () => ({ waitUntil: vi.fn() }))
vi.mock('./browse.js', () => ({ browse: vi.fn() }))

vi.mock('./import.js', async () => {
  const actual = await vi.importActual<typeof import('./import.js')>('./import.js')
  return { ...actual, importProfilePosts: vi.fn() }
})

import { importProfilePosts, type ImportInput, type ImportResult } from './import.js'
import { ConvertError } from './errors.js'
import type { FxTweet } from './fxtwitter.js'
import { importWithHistory, readHistoryIndex, resetHistoryStore } from './history.js'

const HOUR = 3_600_000
const NOW = Date.UTC(2026, 8, 9, 12)
const TWEPOCH = 1288834974657
const idAt = (ms: number) => (BigInt(ms - TWEPOCH) << 22n).toString()

/** One own post per hour; every 4th is a reply. */
function post(ms: number, handle = 'ada'): FxTweet {
  const reply = Math.floor(ms / HOUR) % 4 === 0
  return { id: idAt(ms), text: `post ${ms}`, created_at: new Date(ms).toUTCString(), author: { screen_name: handle }, replying_to: reply ? { screen_name: 'bob', status: '1' } : null }
}

/** A fake engine: returns every hourly post inside [since, until], capped, and reports floor at FLOOR. */
const FLOOR = NOW - 1000 * HOUR
function fakeEngine(input: ImportInput): Promise<ImportResult> {
  const until = input.until?.getTime() ?? NOW
  const since = Math.max(input.since?.getTime() ?? FLOOR, FLOOR)
  const posts: FxTweet[] = []
  for (let ms = Math.floor(until / HOUR) * HOUR; ms >= since && posts.length < (input.maxPosts ?? 500); ms -= HOUR) posts.push(post(ms))
  for (const p of posts) input.onPost?.(p)
  const meta = { handle: input.handle, count: posts.length, until: new Date(until).toISOString(), truncated: false, floor_reached: since <= FLOOR && input.since === undefined, with_replies: true, with_reposts: true, only_replies: false, concurrency: 16, windows: Math.ceil(posts.length / 30), pages: Math.ceil(posts.length / 30) + 1, retried_pages: 0, duration_ms: 5, estimated_rate_per_hour: 1, source: 'fxtwitter' as const }
  return Promise.resolve({ profile: { screen_name: 'ada' }, posts, meta, timelineFloor: meta.floor_reached ? new Date(FLOOR).toISOString() : undefined })
}

beforeEach(() => {
  vi.useFakeTimers({ now: NOW, toFake: ['Date'] })
  vi.mocked(importProfilePosts).mockReset().mockImplementation(fakeEngine)
  vi.mocked(browse).mockReset()
  resetHistoryStore()
})

describe('history beyond the timeline', () => {
  const searchCaller = { kind: 'key' as const, id: 'test', limit: 12 }
  const page = (posts: FxTweet[], nextCursor?: string): BrowseResult => ({ resource: 'search', source: 'xsearch', cache: 'miss', page: 1, limit: 20, markdown: '', posts, nextCursor })

  test('merges older pages in order, respects the cap and resumes before the last delivered post', async () => {
    const older = [1, 2, 3].map(i => post(FLOOR - i * HOUR))
    vi.mocked(browse).mockResolvedValueOnce(page([post(FLOOR), older[0], post(FLOOR - HOUR, 'bob')], 'next'))
      .mockResolvedValueOnce(page([older[0], older[2], older[1]]))
    const streamed: FxTweet[] = []
    const result = await importWithHistory({ handle: 'ada', maxPosts: 1003, searchCaller, onPost: p => streamed.push(p) })
    expect(streamed).toEqual(result.posts)
    expect(result.posts.slice(-2)).toEqual(older.slice(0, 2))
    expect(result.meta).toMatchObject({ count: 1003, truncated: true, next_until: new Date(FLOOR - 2 * HOUR - 1).toISOString(), historical_search: { pages: 2, added: 2 } })
    expect(browse).toHaveBeenLastCalledWith(expect.objectContaining({ caller: searchCaller, cursor: 'next', q: 'from:ada', require_live: true }))
    expect((await readHistoryIndex('ada'))?.count).toBe(1001)
  })

  test('a date continuation keeps distinct posts minted in one millisecond together', async () => {
    const first = post(FLOOR - HOUR)
    const tied = post(FLOOR - 2 * HOUR)
    const other = { ...tied, id: String(BigInt(tied.id!) + 1n) }
    vi.mocked(browse).mockResolvedValueOnce(page([first, tied, other])).mockResolvedValueOnce(page([tied, other]))
    const input = { handle: 'ada', maxPosts: 2, searchCaller }
    const a = await importWithHistory({ ...input, until: new Date(FLOOR - 1) })
    expect(a.posts).toEqual([first])
    const b = await importWithHistory({ ...input, until: new Date(a.meta.next_until!) })
    expect(b.posts).toEqual([tied, other])
    vi.mocked(browse).mockResolvedValueOnce(page([tied, other]))
    await expect(importWithHistory({ ...input, maxPosts: 1, until: new Date(a.meta.next_until!) })).rejects.toMatchObject({ code: 'invalid_option', status: 400 })
  })

  test('dated legacy reads search above a disconnected slice even with multiple old roots', async () => {
    vi.mocked(importProfilePosts).mockImplementationOnce(async options => {
      const result = await fakeEngine(options)
      result.timelineFloor = undefined
      result.posts.push(...[100, 101, 102, 103].map(n => post(FLOOR - n * HOUR)))
      return result
    })
    await importWithHistory({ handle: 'ada', maxPosts: 3200 })
    const middle = post(FLOOR - 40 * HOUR)
    vi.mocked(browse).mockResolvedValueOnce(page([middle]))
    const result = await importWithHistory({ handle: 'ada', until: new Date(FLOOR - HOUR), searchCaller })
    expect(result.posts[0]).toEqual(middle)
  })

  test('a repost below the timeline floor does not displace a newer indexed post', async () => {
    vi.mocked(importProfilePosts).mockImplementationOnce(async options => {
      const result = await fakeEngine(options)
      result.posts.push({ ...post(FLOOR - 10 * HOUR, 'bob'), reposted_by: { screen_name: 'ada' } })
      return result
    })
    await importWithHistory({ handle: 'ada', maxPosts: 3200 })
    const indexed = post(FLOOR - 3 * HOUR)
    vi.mocked(browse).mockResolvedValueOnce(page([indexed]))
    const result = await importWithHistory({ handle: 'ada', until: new Date(FLOOR - HOUR), maxPosts: 1, searchCaller })
    expect(result.posts).toEqual([indexed])
    expect(result.meta.next_until).toBe(new Date(FLOOR - 3 * HOUR - 1).toISOString())
    expect(result.meta.archive.served).toBe(0)
  })

  test('the import deadline releases recovered posts even if search is still in flight', async () => {
    const controller = new AbortController()
    vi.mocked(browse).mockImplementationOnce(() => {
      queueMicrotask(() => controller.abort(new DOMException('Deadline', 'TimeoutError')))
      return new Promise(() => {})
    })
    const result = await importWithHistory({ handle: 'ada', maxPosts: 3200, searchCaller, signal: controller.signal })
    expect(result.meta).toMatchObject({ count: 1001, truncated: true, warnings: ['page_missing'], next_until: new Date(FLOOR - 1).toISOString() })
  })

  test('an unrelated old slice cannot hide a gap below a later timeline floor', async () => {
    vi.mocked(importProfilePosts).mockImplementationOnce(async options => {
      const result = await fakeEngine(options)
      result.posts = [post(FLOOR - 100 * HOUR)]
      return result
    })
    await importWithHistory({ handle: 'ada', since: new Date(FLOOR - 101 * HOUR), until: new Date(FLOOR - 99 * HOUR) })
    vi.mocked(importProfilePosts).mockImplementationOnce(async options => {
      const result = await fakeEngine(options)
      result.timelineFloor = new Date(FLOOR).toISOString()
      result.meta.oldest = new Date(FLOOR - 90 * HOUR).toISOString()
      result.posts.push(post(FLOOR - 90 * HOUR))
      return result
    })
    await importWithHistory({ handle: 'ada', maxPosts: 3200, refresh: true })
    const middle = post(FLOOR - 40 * HOUR)
    vi.mocked(browse).mockResolvedValueOnce(page([middle]))
    const result = await importWithHistory({ handle: 'ada', maxPosts: 3200, searchCaller })
    expect(result.posts).toContainEqual(middle)
    expect(result.meta.archive.timeline_floor).toBe(new Date(FLOOR).toISOString())
  })

  test('a dated request filters indexed replies and preserves progress on quota exhaustion', async () => {
    const until = new Date(FLOOR - HOUR)
    const since = new Date(FLOOR - 6 * HOUR)
    vi.mocked(browse).mockResolvedValueOnce(page([post(FLOOR), post(FLOOR - 2 * HOUR), post(FLOOR - 4 * HOUR), post(FLOOR - 8 * HOUR)], 'more'))
      .mockRejectedValueOnce(new ConvertError(429, 'Limit', 'rate_limited', 31, 'search-key'))
    const result = await importWithHistory({ handle: 'ada', onlyReplies: true, since, until, searchCaller })
    expect(result.posts).toEqual([post(FLOOR - 4 * HOUR)])
    expect(result.meta.historical_search).toMatchObject({ retry_after: 31, policy: 'search-key' })
    expect(result.meta).toMatchObject({ truncated: true, warnings: ['page_missing'], next_until: new Date(FLOOR - 4 * HOUR - 1).toISOString() })
  })

  test('stops after three search pages, without counting filtered results as a complete range', async () => {
    for (let i = 1; i <= 3; i++) vi.mocked(browse).mockResolvedValueOnce(page([post(FLOOR - i * HOUR)], String(i)))
    const result = await importWithHistory({ handle: 'ada', until: new Date(FLOOR - HOUR), onlyReplies: true, searchCaller })
    expect(result.meta).toMatchObject({ count: 0, truncated: true, next_until: new Date(FLOOR - 3 * HOUR - 1).toISOString() })
    expect(browse).toHaveBeenCalledTimes(3)
  })
})

describe('importWithHistory', () => {
  test('parallel readers share one pending top-up and see its posts after publication', async () => {
    const input = { handle: 'ada', maxPosts: 3200 }
    const saved = await importWithHistory(input)
    vi.setSystemTime(NOW + HOUR)
    vi.mocked(waitUntil).mockClear()
    let release!: () => void
    const pending = new Promise<void>(resolve => { release = resolve })
    vi.mocked(importProfilePosts).mockClear().mockImplementationOnce(async options => {
      await pending
      return fakeEngine(options)
    })
    const readers = await Promise.all([importWithHistory(input), importWithHistory(input)])
    for (const reader of readers) {
      expect(reader.posts).toEqual(saved.posts)
      expect(reader.meta.until).toBe(saved.meta.until)
      expect(reader.meta.archive.walked).toEqual([])
    }
    await expect(importWithHistory({ ...input, refresh: true })).rejects.toMatchObject({ code: 'import_busy' })
    expect(importProfilePosts).toHaveBeenCalledTimes(1)
    release()
    await Promise.all(vi.mocked(waitUntil).mock.calls.map(([task]) => task))
    const updated = await importWithHistory(input)
    expect(updated.posts[0].id).toBe(idAt(NOW + HOUR))
    expect(importProfilePosts).toHaveBeenCalledTimes(1)
  })

  test('a partial background refresh leaves the last successful coverage intact', async () => {
    const input = { handle: 'ada', maxPosts: 3200 }
    await importWithHistory(input)
    const previous = await readHistoryIndex('ada')
    vi.setSystemTime(NOW + 120_000)
    vi.mocked(importProfilePosts).mockImplementationOnce(async options => {
      const result = await fakeEngine(options)
      result.meta.warnings = ['page_missing']
      result.meta.truncated = true
      return result
    })
    await importWithHistory(input)
    await vi.mocked(waitUntil).mock.lastCall![0]
    expect(await readHistoryIndex('ada')).toEqual(previous)
    vi.setSystemTime(NOW + HOUR + 1)
    expect((await importWithHistory(input)).meta.archive.walked).toEqual(['top-up'])
  })

  test('first import walks the range and fills the archive', async () => {
    const result = await importWithHistory({ handle: 'ada', since: new Date(NOW - 100 * HOUR), until: new Date(NOW), maxPosts: 5000 })
    expect(result.posts).toHaveLength(101)
    expect(result.meta.archive.walked).toEqual(['refresh'])
    expect(result.meta.archive.added).toBe(101)
    expect(result.meta.archive.served).toBe(0)
    const index = await readHistoryIndex('ada')
    expect(index).toMatchObject({ handle: 'ada', count: 101, floor_reached: false })
    expect(index?.newest).toBe(new Date(NOW).toISOString())
    expect(index?.oldest).toBe(new Date(NOW - 100 * HOUR).toISOString())
  })

  test('a missing page is not marked covered and the next import re-walks it', async () => {
    vi.mocked(importProfilePosts).mockImplementationOnce(async input => {
      const result = await fakeEngine(input)
      result.meta.warnings = ['page_missing']
      result.meta.truncated = true
      return result
    })
    const range = { handle: 'ada', since: new Date(NOW - 100 * HOUR), until: new Date(NOW), maxPosts: 5000 }
    const partial = await importWithHistory(range)
    expect(partial.meta.warnings).toEqual(['page_missing'])
    expect(partial.meta.floor_reached).toBe(false)
    expect(partial.meta.archive.incomplete).toBe(true)
    vi.mocked(importProfilePosts).mockClear()
    const complete = await importWithHistory(range)
    expect(complete.meta.archive.walked).toEqual(['refresh'])
    expect(vi.mocked(importProfilePosts)).toHaveBeenCalledTimes(1)
    expect(complete.meta.archive.incomplete).toBe(false)
    expect(complete.meta.warnings).toBeUndefined()
  })

  test('a newer gap takes precedence over older results in both the stream and the continuation', async () => {
    const next = new Date(NOW - 10 * HOUR).toISOString()
    vi.mocked(importProfilePosts).mockImplementationOnce(async input => {
      const result = await fakeEngine(input)
      result.posts = [post(NOW), post(NOW - 25 * HOUR)]
      result.meta = { ...result.meta, truncated: true, next_until: next, warnings: ['page_missing'] }
      return result
    })
    const streamed: FxTweet[] = []
    const result = await importWithHistory({ handle: 'ada', until: new Date(NOW), onPost: p => streamed.push(p) })
    expect(result.meta.next_until).toBe(next)
    expect(streamed).toEqual(result.posts)
    expect(result.posts).toHaveLength(2)
  })

  test('a filtered empty page can still continue at the gap', async () => {
    const next = new Date(NOW - 50 * HOUR).toISOString()
    vi.mocked(importProfilePosts).mockImplementationOnce(async input => {
      const result = await fakeEngine(input)
      result.posts = [post(NOW - HOUR)]
      result.meta = { ...result.meta, truncated: true, next_until: next, warnings: ['page_missing'] }
      return result
    })
    const result = await importWithHistory({ handle: 'ada', onlyReplies: true })
    expect(result.meta).toMatchObject({ count: 0, truncated: true, next_until: next })
  })

  test.each(['timeout', 'network'])('a backfill %s preserves the available posts and resumes at the archive boundary', async failure => {
    const since = new Date(NOW - 10 * HOUR)
    await importWithHistory({ handle: 'ada', since })
    const controller = new AbortController()
    vi.mocked(importProfilePosts).mockImplementationOnce(async () => {
      if (failure === 'timeout') controller.abort(new DOMException('Deadline', 'TimeoutError'))
      throw controller.signal.reason ?? new ConvertError(502, 'Network failure', 'fxtwitter_network')
    })
    const result = await importWithHistory({ handle: 'ada', signal: controller.signal })
    expect(result.meta).toMatchObject({ count: 11, warnings: ['page_missing'], truncated: true, next_until: since.toISOString(), archive: { incomplete: true } })
  })

  test('a busy backfill preserves the completed top-up and its resume boundary', async () => {
    const since = new Date(NOW - 10 * HOUR)
    await importWithHistory({ handle: 'ada', since })
    vi.mocked(importProfilePosts).mockImplementationOnce(fakeEngine).mockRejectedValueOnce(new ConvertError(503, 'Busy', 'import_busy', 60))
    const result = await importWithHistory({ handle: 'ada', until: new Date(NOW + HOUR) })
    expect(result.meta).toMatchObject({ count: 12, warnings: ['page_missing'], truncated: true, next_until: since.toISOString() })
    expect(result.posts[0].id).toBe(idAt(NOW + HOUR))
  })

  test('a later import only tops up the gap and serves the rest from the archive', async () => {
    await importWithHistory({ handle: 'ada', since: new Date(NOW - 100 * HOUR), until: new Date(NOW), maxPosts: 5000 })
    vi.mocked(importProfilePosts).mockClear()
    const later = NOW + 10 * HOUR
    const streamed: string[] = []
    const result = await importWithHistory({ handle: 'ada', since: new Date(NOW - 100 * HOUR), until: new Date(later), maxPosts: 5000, onPost: (p) => streamed.push(p.id!) })
    expect(result.meta.archive.walked).toEqual(['top-up'])
    const call = vi.mocked(importProfilePosts).mock.calls[0][0]
    // Walked from the archive edge (minus the overlap), not from `since`.
    expect(call.since!.getTime()).toBe(NOW - 6 * HOUR)
    expect(call.until!.getTime()).toBe(later)
    expect(result.posts).toHaveLength(111)
    // The 6 h overlap re-fetched hours -6…0 (7 posts); everything else came from the archive.
    expect(result.meta.archive.served).toBe(111 - 7 - 10)
    expect(new Set(streamed).size).toBe(111)
    expect(streamed.length).toBe(111)
  })

  test('an older since backfills below the archive', async () => {
    await importWithHistory({ handle: 'ada', since: new Date(NOW - 100 * HOUR), until: new Date(NOW), maxPosts: 5000 })
    vi.mocked(importProfilePosts).mockClear()
    const result = await importWithHistory({ handle: 'ada', since: new Date(NOW - 300 * HOUR), until: new Date(NOW), maxPosts: 5000 })
    expect(result.meta.archive.walked).toEqual(['backfill'])
    const call = vi.mocked(importProfilePosts).mock.calls[0][0]
    expect(call.since!.getTime()).toBe(NOW - 300 * HOUR)
    expect(call.until!.getTime()).toBe(NOW - 100 * HOUR + 6 * HOUR)
    expect(result.posts).toHaveLength(301)
    expect((await readHistoryIndex('ada'))?.count).toBe(301)
  })

  test('no since keeps backfilling until the floor, then stops asking', async () => {
    await importWithHistory({ handle: 'ada', since: new Date(NOW - 100 * HOUR), until: new Date(NOW), maxPosts: 5000 })
    const full = await importWithHistory({ handle: 'ada', until: new Date(NOW), maxPosts: 5000 })
    expect(full.meta.archive.walked).toEqual(['backfill'])
    expect(full.meta.floor_reached).toBe(true)
    expect(full.posts).toHaveLength(1001)
    vi.mocked(importProfilePosts).mockClear()
    const again = await importWithHistory({ handle: 'ada', until: new Date(NOW), maxPosts: 5000 })
    expect(again.meta.archive.walked).toEqual([])
    expect(importProfilePosts).not.toHaveBeenCalled()
    expect(again.posts).toHaveLength(1001)
    expect(again.meta.archive.served).toBe(1001)
    // A minute later the same request tops up again (the archive is no longer fresh).
    vi.setSystemTime(NOW + 2 * 60_000)
    const minuteLater = await importWithHistory({ handle: 'ada', until: new Date(NOW + 2 * 60_000), maxPosts: 5000 })
    expect(minuteLater.meta.archive.walked).toEqual(['top-up'])
  })

  test('filters and max_posts apply when serving from the archive', async () => {
    await importWithHistory({ handle: 'ada', since: new Date(NOW - 100 * HOUR), until: new Date(NOW), maxPosts: 5000 })
    const replies = await importWithHistory({ handle: 'ada', since: new Date(NOW - 100 * HOUR), until: new Date(NOW), maxPosts: 10, onlyReplies: true })
    expect(replies.posts).toHaveLength(10)
    expect(replies.posts.every((p) => p.replying_to)).toBe(true)
    expect(replies.meta.truncated).toBe(true)
    const originals = await importWithHistory({ handle: 'ada', since: new Date(NOW - 100 * HOUR), until: new Date(NOW), maxPosts: 5000, withReplies: false })
    expect(originals.posts.some((p) => p.replying_to)).toBe(false)
  })

  test('a backfill the result cap prevents is reported as truncation', async () => {
    await importWithHistory({ handle: 'ada', since: new Date(NOW - 100 * HOUR), until: new Date(NOW), maxPosts: 5000 })
    vi.mocked(importProfilePosts).mockClear()
    // The archive alone fills max_posts, so the older half of the range is never walked.
    const result = await importWithHistory({ handle: 'ada', since: new Date(NOW - 200 * HOUR), until: new Date(NOW), maxPosts: 101 })
    expect(result.posts).toHaveLength(101)
    expect(result.meta.archive.walked).toEqual([])
    expect(result.meta.truncated).toBe(true)
  })

  test('coverage, not post dates, decides the gaps: a repeat of the same request walks nothing older', async () => {
    // since falls between two hourly posts, so the oldest post is newer than since.
    const since = new Date(NOW - 100 * HOUR - 30 * 60_000)
    await importWithHistory({ handle: 'ada', since, until: new Date(NOW), maxPosts: 5000 })
    const index = await readHistoryIndex('ada')
    expect(index?.covered_since).toBe(since.toISOString())
    expect(index?.covered_until).toBe(new Date(NOW).toISOString())
    vi.setSystemTime(NOW + 2 * 60_000)
    vi.mocked(importProfilePosts).mockClear()
    const again = await importWithHistory({ handle: 'ada', since, until: new Date(NOW + 2 * 60_000), maxPosts: 5000 })
    expect(again.meta.archive.walked).toEqual(['top-up'])
    expect(vi.mocked(importProfilePosts).mock.calls[0][0].since!.getTime()).toBe(NOW - 6 * HOUR)
  })

  test('refresh re-walks the range', async () => {
    await importWithHistory({ handle: 'ada', since: new Date(NOW - 100 * HOUR), until: new Date(NOW), maxPosts: 5000 })
    vi.mocked(importProfilePosts).mockClear()
    const result = await importWithHistory({ handle: 'ada', since: new Date(NOW - 100 * HOUR), until: new Date(NOW), maxPosts: 5000, refresh: true })
    expect(result.meta.archive.walked).toEqual(['refresh'])
    expect(vi.mocked(importProfilePosts).mock.calls[0][0].since!.getTime()).toBe(NOW - 100 * HOUR)
    expect(result.posts).toHaveLength(101)
  })
  test('warm streams obey max_posts', async () => {
    await importWithHistory({ handle: 'ada', since: new Date(NOW - 100 * HOUR), until: new Date(NOW), maxPosts: 5000 })
    const streamed: FxTweet[] = []
    await importWithHistory({ handle: 'ada', since: new Date(NOW - 100 * HOUR), until: new Date(NOW), maxPosts: 10, onPost: p => streamed.push(p) })
    expect(streamed).toHaveLength(10)
  })

  test('cache reads do not refresh the upstream freshness timestamp', async () => {
    await importWithHistory({ handle: 'ada', since: new Date(NOW - 100 * HOUR), until: new Date(NOW) })
    vi.setSystemTime(NOW + 30_000)
    await importWithHistory({ handle: 'ada', since: new Date(NOW - 100 * HOUR), until: new Date(NOW) })
    expect((await readHistoryIndex('ada'))?.updated_at).toBe(new Date(NOW).toISOString())
  })

  test('stores the sorted engine result and preserves engine truncation', async () => {
    vi.mocked(importProfilePosts).mockImplementationOnce(async input => {
      input.onPost?.(post(NOW - 10 * HOUR))
      const result = await fakeEngine({ ...input, onPost: undefined, maxPosts: 1 })
      result.meta.truncated = true
      result.meta.oldest = new Date(NOW).toISOString()
      return result
    })
    const result = await importWithHistory({ handle: 'ada', since: new Date(NOW - 100 * HOUR), until: new Date(NOW), maxPosts: 1 })
    expect(result.posts.map(p => p.id)).toEqual([idAt(NOW)])
    expect(result.meta.truncated).toBe(true)
  })

  test('rejects reversed ranges even when the archive is warm', async () => {
    await importWithHistory({ handle: 'ada', since: new Date(NOW - 100 * HOUR), until: new Date(NOW) })
    await expect(importWithHistory({ handle: 'ada', since: new Date(NOW), until: new Date(NOW - HOUR) })).rejects.toMatchObject({ code: 'invalid_option' })
  })

  test('a capped top-up does not claim the unfetched gap as covered', async () => {
    await importWithHistory({ handle: 'ada', since: new Date(NOW - 100 * HOUR), until: new Date(NOW), maxPosts: 5000 })
    vi.setSystemTime(NOW + 100 * HOUR)
    vi.mocked(importProfilePosts).mockImplementationOnce(async input => {
      const result = await fakeEngine(input)
      result.meta.truncated = true
      result.meta.oldest = new Date(NOW + 99 * HOUR).toISOString()
      result.meta.floor_reached = true
      return result
    })
    await importWithHistory({ handle: 'ada', since: new Date(NOW - 100 * HOUR), until: new Date(NOW + 100 * HOUR), maxPosts: 2 })
    const result = await importWithHistory({ handle: 'ada', since: new Date(NOW - 100 * HOUR), until: new Date(NOW + 100 * HOUR), maxPosts: 5000 })
    expect(result.posts).toHaveLength(201)
    expect(result.meta.archive.walked).toEqual(['backfill'])
  })

})

describe('continuations strictly advance, cold and archive-served', () => {
  // An engine capped below one page: truncated, continuing from its oldest post.
  const capped = async (input: ImportInput): Promise<ImportResult> => {
    // Nothing is posted after NOW.
    const until = input.until!.getTime()
    const result = await fakeEngine({ ...input, until: new Date(Math.min(until, NOW)) })
    const oldest = Date.parse(result.posts.at(-1)!.created_at!)
    return { ...result, meta: { ...result.meta, truncated: true, next_until: new Date(oldest < until ? oldest : until - 1).toISOString() } }
  }
  const follow = async (steps: number, start = NOW) => {
    const since = new Date(NOW - 200 * HOUR)
    let until = start
    const pages: string[][] = []
    for (let step = 0; step <= steps; step += 1) {
      const result = await importWithHistory({ handle: 'ada', since, until: new Date(until), maxPosts: 3 })
      pages.push(result.posts.map((p) => p.id!))
      const next = Date.parse(result.meta.next_until!)
      expect(next).toBeLessThan(until)
      until = next
    }
    return pages
  }

  test('a capped walk continues past its own page, then from the archive', async () => {
    vi.mocked(importProfilePosts).mockImplementation(capped)
    const pages = await follow(3)
    // Each continuation repeats only the documented boundary post.
    for (let i = 1; i < pages.length; i += 1) expect(pages[i].filter((id) => pages[i - 1].includes(id))).toHaveLength(1)
    // Following the same continuations again is served from the archive and still advances.
    vi.mocked(importProfilePosts).mockClear()
    expect(await follow(3)).toEqual(pages)
  })

  test('an archive whose coverage ends at the request top still advances', async () => {
    // The first walk is the engine before its fix: coverage claimed down to `until` only.
    vi.mocked(importProfilePosts).mockImplementation(capped).mockImplementationOnce(async (input) => {
      const result = await capped(input)
      return { ...result, meta: { ...result.meta, next_until: input.until!.toISOString() } }
    })
    const pages = await follow(4)
    expect(new Set(pages.flat()).size).toBeGreaterThanOrEqual(8)
  })

  test('the same archive deep in history still advances when newer posts sit above its coverage', async () => {
    vi.mocked(importProfilePosts).mockImplementation(capped).mockImplementationOnce(async (input) => {
      const result = await capped(input)
      return { ...result, meta: { ...result.meta, next_until: input.until!.toISOString() } }
    })
    const pages = await follow(4, NOW - 50 * HOUR)
    // Each continuation repeats only the documented boundary post.
    for (let i = 2; i < pages.length; i += 1) expect(pages[i].filter((id) => pages[i - 1].includes(id))).toHaveLength(1)
    expect(new Set(pages.flat()).size).toBeGreaterThanOrEqual(8)
  })
})

test('a walked copy that leaves the bounded read does not hide an unread archived post', async () => {
  await importWithHistory({ handle: 'ada', since: new Date(NOW - 20 * HOUR), until: new Date(NOW), maxPosts: 5000 })
  vi.setSystemTime(NOW + 2 * 60_000)
  // The top-up returns the two newest posts rescored far back, which frees two places in the newest five.
  vi.mocked(importProfilePosts).mockImplementationOnce(async input => {
    const moved = [NOW, NOW - HOUR].map(ms => ({ ...post(ms), created_at: new Date(ms - 15 * HOUR).toUTCString() }))
    for (const p of moved) input.onPost?.(p)
    const result = await fakeEngine({ ...input, maxPosts: 0 })
    return { ...result, posts: moved, meta: { ...result.meta, count: moved.length } }
  })
  const walked = await importWithHistory({ handle: 'ada', since: new Date(NOW - 20 * HOUR), until: new Date(NOW + 2 * 60_000), maxPosts: 5 })
  expect(walked.meta.archive.walked).toEqual(['top-up'])
  const reread = await importWithHistory({ handle: 'ada', since: new Date(NOW - 20 * HOUR), until: new Date(NOW + 2 * 60_000), maxPosts: 5 })
  expect(reread.meta.archive.walked).toEqual([])
  expect(walked.posts.map(p => p.id)).toEqual(reread.posts.map(p => p.id))
  expect(walked.posts.map(p => p.id)).toEqual([2, 3, 4, 5, 6].map(h => idAt(NOW - h * HOUR)))
})

test('JSON and NDJSON select the same posts after a newer top-up evicts archived entries', async () => {
  await importWithHistory({ handle: 'ada', since: new Date(NOW - 10 * HOUR), until: new Date(NOW), maxPosts: 5 })
  const streamed: string[] = []
  const result = await importWithHistory({ handle: 'ada', until: new Date(NOW + 10 * HOUR), maxPosts: 5, onPost: p => streamed.push(p.id!) })
  expect(streamed).toEqual(result.posts.map(p => p.id))
  expect(streamed).toHaveLength(result.meta.count)
})

test('a failed archive read waits for the walk it overlapped before failing', async () => {
  let walked = false
  vi.mocked(importProfilePosts).mockImplementationOnce(async input => {
    await new Promise(resolve => setTimeout(resolve, 20))
    walked = true
    return fakeEngine(input)
  })
  resetHistoryStore({
    readIndex: async () => undefined, writeIndex: async () => {}, put: async () => 0, stats: async () => ({ count: 0 }), clear: async () => {},
    range: async () => { throw new Error('store down') },
  })
  await expect(importWithHistory({ handle: 'ada', until: new Date(NOW), maxPosts: 50 })).rejects.toThrow('store down')
  expect(walked).toBe(true)
})
