import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest'

const scraperOptions = vi.fn()
const fetchSearchTweets = vi.fn()
const fetchSearchProfiles = vi.fn()
vi.mock('./pool-guard.js', () => ({ admitPoolRequest: vi.fn(async () => 'search:fixture'), finishPoolRequest: vi.fn(), reportPoolFailure: vi.fn() }))
vi.mock('@the-convocation/twitter-scraper', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@the-convocation/twitter-scraper')>()
  return {
    ...actual,
    Scraper: class { constructor(options: unknown) { return scraperOptions(options) }; setCookies = vi.fn(async () => {}); fetchSearchTweets = fetchSearchTweets; fetchSearchProfiles = fetchSearchProfiles },
  }
})

import { ApiError, AuthenticationError, type Tweet } from '@the-convocation/twitter-scraper'
import { createApiKey, touchApiKey } from './apikeys.js'
import { resetKv } from './kv.js'
import { resetPool } from './pool.js'
import { admitPoolRequest, finishPoolRequest, reportPoolFailure } from './pool-guard.js'
import { ACCOUNT_PUBLIC_COUNTER, ACCOUNT_WINDOW_SEC, accountIpKey, accountKeyKey } from './quotas.js'
import { peekRateLimit, resetRateLimits } from './ratelimit.js'
import { defaultKeyLimitPer15m, healthyAccountCount, poolCapacityPer15m, resetXSessions, searchPoolSnapshot, searchRateModel, searchXStatuses, searchXUsers, tweetToFx, xsearchConfigured } from './xsearch.js'

const sessions = [
  { id: 'a', authToken: 'tokA', ct0: 'csrfA' },
  { id: 'b', authToken: 'tokB', ct0: 'csrfB' },
]

function tweet(overrides: Partial<Tweet> = {}): Tweet {
  return { hashtags: [], mentions: [], photos: [], videos: [], thread: [], urls: [], ...overrides }
}

beforeEach(() => {
  vi.clearAllMocks()
  vi.spyOn(console, 'warn').mockImplementation(() => {})
  resetXSessions(sessions)
  resetRateLimits()
  resetKv()
})
afterEach(() => {
  resetXSessions(undefined)
  vi.useRealTimers()
})

describe('tweetToFx', () => {
  test('maps ids, author, metrics, media, reply parent and quote', () => {
    const fx = tweetToFx(tweet({
      id: '1', username: 'ada', name: 'Ada', userId: '7', text: 'hi', likes: 3, retweets: 2, replies: 1, views: 50, bookmarkCount: 4,
      timeParsed: new Date('2026-09-06T16:24:21Z'), timestamp: 1788712, permanentUrl: 'https://twitter.com/ada/status/1',
      inReplyToStatusId: '0', photos: [{ id: 'p', url: 'https://img/p.jpg', alt_text: 'alt' }],
      quotedStatus: tweet({ id: '2', username: 'bob', text: 'q' }),
    }))
    expect(fx).toMatchObject({
      id: '1', text: 'hi', likes: 3, retweets: 2, replies: 1, views: 50, bookmarks: 4, created_timestamp: 1788712,
      url: 'https://twitter.com/ada/status/1',
      author: { name: 'Ada', screen_name: 'ada', url: 'https://x.com/ada', id: '7' },
      replying_to_status: ['0'],
      media: { photos: [{ type: 'photo', url: 'https://img/p.jpg', alt: 'alt' }] },
      quote: { id: '2', author: { screen_name: 'bob' } },
    })
    expect(fx.created_at).toBe('Sun Sep 06 16:24:21 +0000 2026')
    expect(tweetToFx(tweet({ id: '3', username: 'c' })).url).toBe('https://x.com/c/status/3')
  })
})

describe('searchXStatuses', () => {
  test('is configured when sessions exist and returns a mapped page with cursors', async () => {
    expect(xsearchConfigured()).toBe(true)
    fetchSearchTweets.mockResolvedValue({ tweets: [tweet({ id: '1', username: 'ada' })], next: 'N', previous: 'P' })
    const page = await searchXStatuses('q', 'top', undefined, 5)
    expect(fetchSearchTweets).toHaveBeenCalledWith('q', 5, 0, undefined)
    expect(page).toMatchObject({ results: [{ id: '1' }], cursor: { bottom: 'N', top: 'P' } })
  })

  test('rotates to the next session on 429 and disables a session on auth failure', async () => {
    const limited = new ApiError(new Response('', { status: 429 }), {})
    fetchSearchTweets
      .mockRejectedValueOnce(limited)
      .mockResolvedValueOnce({ tweets: [tweet({ id: '2', username: 'b' })] })
    const first = await searchXStatuses('q', 'latest')
    expect(first.results[0]?.id).toBe('2')
    expect(fetchSearchTweets).toHaveBeenCalledTimes(2)
    expect(finishPoolRequest).toHaveBeenCalledBefore(reportPoolFailure)

    // a is cooling; b now fails auth -> nothing left -> 503
    fetchSearchTweets.mockReset().mockRejectedValue(new AuthenticationError('bad'))
    await expect(searchXStatuses('q', 'latest')).rejects.toMatchObject({ status: 503, code: 'search_unavailable' })
    expect(fetchSearchTweets).toHaveBeenCalledTimes(1)
    await expect(searchXStatuses('q', 'latest')).rejects.toMatchObject({ code: 'search_unavailable' })
    expect(fetchSearchTweets).toHaveBeenCalledTimes(1)
  })

  test.each([[200, 64], [403, 64], [200, '64'], [403, '64']])('HTTP %i suspension (%j) stops failover and retires only the matching credentials', async (status, code) => {
    vi.useFakeTimers({ toFake: ['Date'] })
    const { Scraper } = await vi.importActual<typeof import('@the-convocation/twitter-scraper')>('@the-convocation/twitter-scraper')
    scraperOptions.mockImplementationOnce(options => new Scraper(options))
    const fetcher = vi.spyOn(globalThis, 'fetch').mockResolvedValue(Response.json({
      errors: [{ code: 32 }, { code, message: 'sensitive detail' }],
    }, { status, headers: { 'set-cookie': 'private=value' } }))
    try {
      await expect(searchXStatuses('q', 'latest', undefined, 20, 'ip')).rejects.toMatchObject({ status: 503, code: 'search_unavailable' })
      expect(fetcher).toHaveBeenCalledTimes(1)
      expect(scraperOptions).toHaveBeenCalledTimes(1)
      expect(finishPoolRequest).toHaveBeenCalledExactlyOnceWith('search:fixture', true)
      expect(JSON.stringify(vi.mocked(console.warn).mock.calls)).not.toMatch(/sensitive detail|private=value|tokA|tokB/)
      expect(searchRateModel()).toMatchObject({ activeAccounts: 1, healthyAccounts: 1, poolPer15m: 40 })
      const counters = [accountIpKey('ip'), ACCOUNT_PUBLIC_COUNTER, 'xsearch:session:a', 'xsearch:session:b']
      const { current } = await peekRateLimit(counters, ACCOUNT_WINDOW_SEC)
      expect(current.slice(0, 2)).toEqual([1, 1])
      const suspended = sessions[current[2] ? 0 : 1]!
      vi.setSystemTime(Date.now() + 365 * 86400_000)
      resetXSessions([{ ...suspended, id: 'renamed' }])
      await expect(searchXUsers('q', undefined, 20, { kind: 'key', id: 'k', limit: 1 })).rejects.toMatchObject({ status: 503 })
      expect((await peekRateLimit([accountKeyKey('k')], ACCOUNT_WINDOW_SEC)).current).toEqual([0])
      expect(fetchSearchProfiles).not.toHaveBeenCalled()
      expect(finishPoolRequest).toHaveBeenCalledTimes(1)
      resetXSessions([{ ...suspended, authToken: 'replacement' }])
      scraperOptions.mockImplementationOnce(options => new Scraper(options))
      const instructions = [{ type: 'TimelineReplaceEntry', entry: { content: { cursorType: 'Bottom', value: 'next' } } }]
      fetcher.mockResolvedValueOnce(Response.json({ data: { search_by_raw_query: { search_timeline: { timeline: { instructions } } } } }))
      expect(await searchXStatuses('q', 'latest')).toMatchObject({ cursor: { bottom: 'next' } })
      expect(fetcher).toHaveBeenCalledTimes(2)
    } finally {
      fetcher.mockRestore()
    }
  })

  test('stops after two dispatches without spending a third budget or treating ordinary auth as suspension', async () => {
    resetXSessions([...sessions, { id: 'c', authToken: 'tokC', ct0: 'csrfC' }])
    fetchSearchProfiles.mockRejectedValueOnce(new AuthenticationError('suspended 64: private detail'))
      .mockRejectedValueOnce(new ApiError(new Response('', { status: 403 }), { errors: [{ code: 32 }] }))
      .mockResolvedValue({ profiles: [] })
    await expect(searchXUsers('q')).rejects.toMatchObject({ status: 503 })
    expect(fetchSearchProfiles).toHaveBeenCalledTimes(2)
    expect(vi.mocked(reportPoolFailure).mock.calls).toEqual([['search', 'auth'], ['search', 'auth']])
    expect(JSON.stringify(vi.mocked(console.warn).mock.calls)).not.toContain('private detail')
    expect((await peekRateLimit(['xsearch:session:a', 'xsearch:session:b', 'xsearch:session:c'], ACCOUNT_WINDOW_SEC)).current.sort()).toEqual([0, 1, 1])
    await searchXUsers('q')
  })

  test('guard denial refunds unused budgets, retaining only a prior dispatch and its caller charge', async () => {
    const counters = [accountIpKey('ip'), ACCOUNT_PUBLIC_COUNTER, 'xsearch:session:a', 'xsearch:session:b']
    const search = () => searchXStatuses('q', 'latest', undefined, 20, 'ip')
    vi.mocked(admitPoolRequest).mockResolvedValueOnce(false)
    await expect(search()).rejects.toMatchObject({ status: 503 })
    expect(admitPoolRequest).toHaveBeenCalledExactlyOnceWith('search')
    expect(fetchSearchTweets).not.toHaveBeenCalled()
    expect(healthyAccountCount()).toBe(2)
    expect((await peekRateLimit(counters, ACCOUNT_WINDOW_SEC)).current).toEqual([0, 0, 0, 0])

    vi.mocked(admitPoolRequest).mockResolvedValueOnce('search:fixture').mockResolvedValueOnce(false)
    fetchSearchTweets.mockRejectedValueOnce(new AuthenticationError('bad'))
    await expect(search()).rejects.toMatchObject({ status: 503 })
    expect(admitPoolRequest).toHaveBeenCalledTimes(3)
    expect(fetchSearchTweets).toHaveBeenCalledTimes(1)
    expect(healthyAccountCount()).toBe(1)
    const { current } = await peekRateLimit(counters, ACCOUNT_WINDOW_SEC)
    expect(current.slice(0, 2)).toEqual([1, 1])
    expect(current.slice(2).sort()).toEqual([0, 1])
  })

  test.each([[403, 3600_000], [429, 900_000], [502, 30_000]])('shares HTTP %i cooldowns across cold starts until expiry', async (status, ttl) => {
    vi.useFakeTimers({ toFake: ['Date'] })
    const pool = sessions.slice(0, 1)
    resetXSessions(pool)
    fetchSearchTweets.mockRejectedValueOnce(new ApiError(new Response('', { status }), {})).mockResolvedValue({ tweets: [] })
    await expect(searchXStatuses('q', 'latest')).rejects.toMatchObject({ status: 503 })
    resetXSessions(pool)
    vi.setSystemTime(Date.now() + ttl - 1)
    await expect(searchXStatuses('q', 'latest')).rejects.toMatchObject({ status: 503 })
    expect(healthyAccountCount()).toBe(0)
    expect(searchRateModel().activeAccounts).toBe(status === 403 ? 0 : 1)
    expect(fetchSearchTweets).toHaveBeenCalledTimes(1)
    vi.setSystemTime(Date.now() + 1)
    await searchXStatuses('q', 'latest')
    expect(fetchSearchTweets).toHaveBeenCalledTimes(2)
  })

  test('charges failed public and keyed lookups once even when both sessions fail', async () => {
    vi.useFakeTimers({ toFake: ['Date'] })
    vi.setSystemTime(new Date('2026-09-07T12:00:00Z'))
    fetchSearchTweets.mockRejectedValue(new Error('timeout'))
    await expect(searchXStatuses('q', 'latest', undefined, 20, 'ip')).rejects.toMatchObject({ status: 503 })
    vi.setSystemTime(Date.now() + 30_000)
    await expect(searchXStatuses('q', 'latest', undefined, 20, { kind: 'key', id: 'k', limit: 1 })).rejects.toMatchObject({ status: 503 })
    const counters = [accountIpKey('ip'), ACCOUNT_PUBLIC_COUNTER, accountKeyKey('k'), 'xsearch:session:a', 'xsearch:session:b']
    expect((await peekRateLimit(counters, ACCOUNT_WINDOW_SEC)).current).toEqual([1, 1, 1, 2, 2])
    vi.setSystemTime(Date.now() + 30_000)
    await expect(searchXStatuses('q', 'latest', undefined, 20, { kind: 'key', id: 'k', limit: 1 })).rejects.toMatchObject({ status: 429 })
    expect(fetchSearchTweets).toHaveBeenCalledTimes(4)
  })

  test.each([[414, 400, 'invalid_option'], [400, 503, 'search_unavailable'], [422, 503, 'search_unavailable']])('an HTTP %i rejection answers %i and does not cool down sessions', async (status, answer, code) => {
    fetchSearchTweets.mockRejectedValueOnce(new ApiError(new Response('', { status }), {})).mockResolvedValue({ tweets: [] })
    await expect(searchXStatuses('q', 'latest', 'invalid', 20, 'ip')).rejects.toMatchObject({ status: answer, code })
    expect(fetchSearchTweets).toHaveBeenCalledTimes(1)
    resetXSessions(sessions)
    await searchXStatuses('ok', 'latest', undefined, 20, 'another')
    expect(healthyAccountCount()).toBe(2)
  })

  test('an exhausted allowance answers 429 even while every session cools down', async () => {
    fetchSearchTweets.mockRejectedValue(new Error('timeout'))
    const key = { kind: 'key', id: 'spent', limit: 1 } as const
    await expect(searchXStatuses('q', 'latest', undefined, 20, key)).rejects.toMatchObject({ status: 503 })
    await expect(searchXStatuses('q', 'latest', undefined, 20, key)).rejects.toMatchObject({ status: 429 })
    await expect(searchXStatuses('q', 'latest', undefined, 20, 'fresh')).rejects.toMatchObject({ status: 503 })
    expect((await peekRateLimit([accountIpKey('fresh')], ACCOUNT_WINDOW_SEC)).current).toEqual([0])
    expect(fetchSearchTweets).toHaveBeenCalledTimes(2)
  })

  test('an auth outage on every session is a 503 for a fresh public caller, not a full pool', async () => {
    fetchSearchTweets.mockRejectedValue(new AuthenticationError('bad'))
    await expect(searchXStatuses('q', 'latest', undefined, 20, 'first')).rejects.toMatchObject({ status: 503 })
    await expect(searchXStatuses('q', 'latest', undefined, 20, 'fresh')).rejects.toMatchObject({ status: 503, code: 'search_unavailable' })
    expect((await peekRateLimit([accountIpKey('fresh')], ACCOUNT_WINDOW_SEC)).current).toEqual([0])
  })

  test('stops calling X once the per-session budget (40 per 15 min, 2 sessions) is spent', async () => {
    fetchSearchTweets.mockResolvedValue({ tweets: [] })
    for (let i = 0; i < 80; i += 1) await searchXStatuses('q', 'latest')
    expect(fetchSearchTweets).toHaveBeenCalledTimes(80)
    await expect(searchXStatuses('q', 'latest', undefined, 20, 'ip')).rejects.toMatchObject({ code: 'search_unavailable' })
    expect((await peekRateLimit([accountIpKey('ip'), ACCOUNT_PUBLIC_COUNTER], ACCOUNT_WINDOW_SEC)).current).toEqual([0, 0])
    expect(fetchSearchTweets).toHaveBeenCalledTimes(80)
  })

  test.each([['latest', 1], ['top', 0], ['photos', 2], ['media', 2], ['videos', 3]])('maps %s and caps upstream count', async (feed, mode) => {
    fetchSearchTweets.mockResolvedValue({ tweets: [] })
    await searchXStatuses('q', feed as string, 'cursor', 50)
    expect(fetchSearchTweets).toHaveBeenCalledWith('q', 20, mode, 'cursor')
  })

  test('maps user profiles and shares the account budget with post searches', async () => {
    resetXSessions([sessions[0]!])
    fetchSearchTweets.mockResolvedValue({ tweets: [] })
    fetchSearchProfiles.mockResolvedValue({ profiles: [{ userId: '1', username: 'ada', name: 'Ada', biography: 'Builder', followersCount: 42 }], next: 'N' })
    const result = await searchXUsers('ada', 'C', 50)
    expect(fetchSearchProfiles).toHaveBeenCalledWith('ada', 20, 'C')
    expect(result).toMatchObject({ results: [{ screen_name: 'ada', description: 'Builder', followers: 42 }], cursor: { bottom: 'N' } })
    for (let i = 0; i < 39; i++) await searchXStatuses('q', 'latest')
    await expect(searchXUsers('ada')).rejects.toMatchObject({ code: 'search_unavailable' })
    expect(fetchSearchProfiles).toHaveBeenCalledTimes(1)
  })

  test('503s with no sessions', async () => {
    resetXSessions([])
    expect(xsearchConfigured()).toBe(false)
    await expect(searchXStatuses('q', 'latest')).rejects.toMatchObject({ code: 'search_unavailable' })
  })
})

describe('rate model', () => {
  test('applies X cap with 20% headroom and derives the pool', () => {
    const model = searchRateModel()
    expect(model.xCapPerAccount).toBe(50)
    expect(model.perAccountBudget).toBe(40) // floor(50 * 0.8)
    expect(model.publicIpBudget).toBe(10)
    expect(model.activeAccounts).toBe(2)
    expect(poolCapacityPer15m()).toBe(80) // 2 * 40
    expect(healthyAccountCount()).toBe(2)
    expect(defaultKeyLimitPer15m()).toBe(26) // floor(80 / 3)
  })
})

describe('per-IP account fairness', () => {
  test('public IP allowance is a fixed 10 per window regardless of account count', async () => {
    fetchSearchTweets.mockResolvedValue({ tweets: [] })
    for (const ip of ['a', 'b', 'c', 'd']) {
      for (let n = 0; n < 10; n++) await searchXStatuses('q', 'latest', undefined, 20, ip)
      await expect(searchXStatuses('q', 'latest', undefined, 20, ip)).rejects.toMatchObject({ status: 429, policy: 'account-ip' })
    }
    expect(fetchSearchTweets).toHaveBeenCalledTimes(40)
    await searchXStatuses('q', 'latest', undefined, 20, 'e')
    expect(fetchSearchTweets).toHaveBeenCalledTimes(41)
  })

  test('per-IP allowance is charged once per search, even when a failover retries upstream', async () => {
    fetchSearchTweets.mockRejectedValueOnce(new AuthenticationError('bad')).mockResolvedValue({ tweets: [] })
    // First call: auth failure disables one account and retries on the other (2 upstream calls, 1 IP charge).
    await searchXStatuses('q', 'latest', undefined, 20, 'a')
    for (let n = 0; n < 9; n++) await searchXStatuses('q', 'latest', undefined, 20, 'a')
    await expect(searchXStatuses('q', 'latest', undefined, 20, 'a')).rejects.toMatchObject({ status: 429 })
    expect(fetchSearchTweets).toHaveBeenCalledTimes(11)
  })

  test('post and user searches share one IP allowance', async () => {
    resetXSessions([sessions[0]!])
    fetchSearchTweets.mockResolvedValue({ tweets: [] })
    for (let n = 0; n < 10; n++) await searchXStatuses('q', 'latest', undefined, 20, 'a')
    await expect(searchXUsers('q', undefined, 20, 'a')).rejects.toMatchObject({ status: 429 })
    expect(fetchSearchProfiles).not.toHaveBeenCalled()
  })
})

describe('API-key allowance', () => {
  test('a key gets its own quota, separate from public IP limits', async () => {
    fetchSearchTweets.mockResolvedValue({ tweets: [] })
    const caller = { kind: 'key' as const, id: 'k1', limit: 3 }
    for (let n = 0; n < 3; n++) await searchXStatuses('q', 'latest', undefined, 20, caller)
    await expect(searchXStatuses('q', 'latest', undefined, 20, caller)).rejects.toMatchObject({ status: 429, policy: 'account-key' })
    // A public caller is unaffected by the key's exhausted quota.
    await searchXStatuses('q', 'latest', undefined, 20, 'fresh-ip')
    expect(fetchSearchTweets).toHaveBeenCalledTimes(4)
  })
})

describe('dynamic public pool', () => {
  const WINDOW_START = new Date('2026-09-07T12:00:00Z').getTime()
  const publicBurst = async (ips: string[]) => {
    for (const ip of ips) for (let n = 0; n < 10; n++) await searchXStatuses('q', 'latest', undefined, 20, ip)
  }

  beforeEach(() => {
    vi.useFakeTimers({ toFake: ['Date'] })
    vi.setSystemTime(WINDOW_START)
    fetchSearchTweets.mockResolvedValue({ tweets: [] })
  })

  test('spreads requests and counts only unused slots on ready sessions after failover', async () => {
    await publicBurst(['a', 'b'])
    const keys = ['xsearch:session:a', 'xsearch:session:b']
    expect((await peekRateLimit(keys, ACCOUNT_WINDOW_SEC)).current).toEqual([10, 10])
    fetchSearchTweets.mockRejectedValueOnce(new ApiError(new Response('', { status: 429 }), {}))
    await searchXStatuses('q', 'latest', undefined, 20, 'c')
    resetPool()
    expect(await searchPoolSnapshot()).toMatchObject({ publicUsed: 21, publicRemaining: 29 })
    vi.setSystemTime(WINDOW_START + 900_000)
    expect(await searchPoolSnapshot()).toMatchObject({ publicUsed: 0, publicRemaining: 80 })
  })

  test('after saturation, a distributed burst leaves slots for later callers without burning their quotas', async () => {
    await publicBurst(['a', 'b', 'c', 'd', 'e', 'f', 'g', 'h'])
    vi.setSystemTime(WINDOW_START + 900_000)
    for (let i = 0; i < 64; i++) await searchXStatuses('q', 'latest', undefined, 20, `ip${i}`)
    const later = () => searchXStatuses('q', 'latest', undefined, 20, 'later')
    await expect(later()).rejects.toMatchObject({ status: 429, retryAfter: 60 })
    expect((await peekRateLimit([accountIpKey('later'), ACCOUNT_PUBLIC_COUNTER], ACCOUNT_WINDOW_SEC)).current).toEqual([0, 64])
    vi.setSystemTime(WINDOW_START + 960_000)
    await later()
    await expect(later()).rejects.toMatchObject({ status: 429, retryAfter: 60 })
    vi.setSystemTime(WINDOW_START + 1740_000)
    for (let i = 0; i < 15; i++) await searchXStatuses('q', 'latest', undefined, 20, `late${i}`)
    expect(fetchSearchTweets).toHaveBeenCalledTimes(160)
  })

  test('after a cooldown, retry waits for the first slice above the number already served', async () => {
    await publicBurst(['a', 'b', 'c', 'd', 'e', 'f', 'g', 'h'])
    vi.setSystemTime(WINDOW_START + 900_000)
    for (let i = 0; i < 63; i++) await searchXStatuses('q', 'latest', undefined, 20, `ip${i}`)
    fetchSearchTweets.mockRejectedValueOnce(new ApiError(new Response('', { status: 429 }), {}))
    await searchXStatuses('q', 'latest', undefined, 20, 'failover')
    // The survivor spent 32 plus the retry. 64 + 7 = 71, releasing 57 now and one per minute.
    expect(await searchPoolSnapshot()).toMatchObject({ publicUsed: 64, publicCap: 71 })
    await expect(searchXStatuses('q', 'latest', undefined, 20, 'later')).rejects.toMatchObject({ retryAfter: 480 })
    vi.setSystemTime(WINDOW_START + 1380_000)
    await searchXStatuses('q', 'latest', undefined, 20, 'later')
  })

  test('an active key reservation caps what the public can draw from the 80-call pool', async () => {
    const { record } = await createApiKey('friend', 70)
    await touchApiKey(record)
    resetPool()
    await publicBurst(['a']) // public cap = 80 − 70 = 10
    // Reported against the caller's own per-IP policy: the shared pool is never advertised.
    await expect(searchXStatuses('q', 'latest', undefined, 20, 'b')).rejects.toMatchObject({ status: 429, policy: 'account-ip', message: expect.stringMatching(/Public search capacity/) })
    expect(fetchSearchTweets).toHaveBeenCalledTimes(10)
    // The friend is untouched by the public exhaustion.
    await searchXStatuses('q', 'latest', undefined, 20, { kind: 'key', id: record.id, limit: 70 })
    expect(fetchSearchTweets).toHaveBeenCalledTimes(11)
  })

  test('rejected public requests are refunded, so capacity released later is usable', async () => {
    const { record } = await createApiKey('friend', 70)
    await touchApiKey(record)
    resetPool()
    await publicBurst(['a'])
    for (let n = 0; n < 5; n++) await expect(searchXStatuses('q', 'latest', undefined, 20, 'b')).rejects.toMatchObject({ status: 429 })
    // 14 minutes in with the friend never having used the window: reservation decays to ceil(70/15) = 5 → public cap 75.
    vi.setSystemTime(WINDOW_START + 14 * 60_000)
    resetPool()
    await publicBurst(['b', 'c', 'd', 'e', 'f', 'g']) // 10 + 60 = 70 ≤ 75
    expect(fetchSearchTweets).toHaveBeenCalledTimes(70)
  })

  test('an idle key releases its whole allowance to the public', async () => {
    const { record } = await createApiKey('sleeper', 70)
    await touchApiKey(record, WINDOW_START - 3 * 3_600_000)
    resetPool()
    await publicBurst(['a', 'b', 'c', 'd', 'e', 'f', 'g', 'h']) // full 80
    expect(fetchSearchTweets).toHaveBeenCalledTimes(80)
  })
})


test.each(['caller', 'timeout'])('scraper transport preserves %s cancellation', async source => {
  fetchSearchTweets.mockResolvedValue({ tweets: [] })
  await searchXStatuses('q', 'latest')
  const callback = scraperOptions.mock.calls[0][0].fetch
  const caller = new AbortController()
  const timeout = new AbortController()
  const timer = vi.spyOn(AbortSignal, 'timeout').mockReturnValue(timeout.signal)
  const fetcher = vi.spyOn(globalThis, 'fetch').mockResolvedValue(new Response('{}'))
  try {
    await callback('https://x.com/test', { signal: caller.signal })
    const signal = fetcher.mock.calls[0][1]!.signal!
    expect(signal.aborted).toBe(false)
    const reason = new Error('cancelled')
    ;(source === 'caller' ? caller : timeout).abort(reason)
    expect(signal.aborted).toBe(true)
    expect(signal.reason).toBe(reason)
  } finally {
    timer.mockRestore(); fetcher.mockRestore()
  }
})

test('preserves circle reply targets and display mentions from search', () => {
  const fx = tweetToFx(tweet({ id: '2', username: 'bob', inReplyToStatusId: '1', text: '@ada hi @carol',
    __raw_UNSTABLE: { in_reply_to_screen_name: 'ada', display_text_range: [5, 14], entities: { user_mentions: [{ screen_name: 'ada', indices: [0, 4] }, { screen_name: 'carol', indices: [8, 14] }] } },
  }))
  expect(fx.replying_to).toEqual({ screen_name: 'ada', status: '1' })
  expect(fx.raw_text).toMatchObject({ display_text_range: [5, 14], facets: [{ type: 'mention', original: '@ada', indices: [0, 4] }, { type: 'mention', original: '@carol', indices: [8, 14] }] })
})
