import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest'
import { ConvertError } from './errors.js'

vi.mock('./fxtwitter.js', async (importOriginal) => ({
  getParentStatusId: (await importOriginal<typeof import('./fxtwitter.js')>()).getParentStatusId,
  fetchFxConversationChain: vi.fn(),
  fetchFxConversationReplies: vi.fn(),
  fetchFxFullThread: vi.fn(),
  fetchFxStatus: vi.fn(),
  fetchFxThread: vi.fn(),
}))

vi.mock('./syndication.js', () => ({
  fetchSyndicationStatus: vi.fn(),
}))

vi.mock('./contextdev.js', () => ({
  fetchContextDevStatus: vi.fn(),
}))

vi.mock('./firecrawl.js', () => ({
  fetchFirecrawlStatus: vi.fn(),
}))

import {
  CONVERSION_DEADLINE_MS,
  CONVERSION_REPLIES_TIMEOUT_MS,
  FX_POST_ATTEMPT_TIMEOUT_MS,
  fetchPosts,
} from './tweet-fetch.js'
import { UPSTREAM_CANCELLED } from './server-events.js'
import { fetchFxConversationChain, fetchFxConversationReplies, fetchFxFullThread, fetchFxStatus, fetchFxThread } from './fxtwitter.js'
import { fetchSyndicationStatus } from './syndication.js'
import { fetchContextDevStatus } from './contextdev.js'
import { fetchFirecrawlStatus } from './firecrawl.js'
import type { PostCandidate } from './post-completeness.js'

const ORIGINAL_CONTEXT_KEY = process.env.CONTEXT_DEV_API_KEY
const ORIGINAL_FIRECRAWL_KEY = process.env.FIRECRAWL_API_KEY

function restoreEnv() {
  if (ORIGINAL_CONTEXT_KEY === undefined) delete process.env.CONTEXT_DEV_API_KEY
  else process.env.CONTEXT_DEV_API_KEY = ORIGINAL_CONTEXT_KEY
  if (ORIGINAL_FIRECRAWL_KEY === undefined) delete process.env.FIRECRAWL_API_KEY
  else process.env.FIRECRAWL_API_KEY = ORIGINAL_FIRECRAWL_KEY
}

describe('fetchPosts provider fallbacks', () => {
  beforeEach(() => {
    vi.resetAllMocks()
    vi.mocked(fetchFxConversationReplies).mockResolvedValue([])
    delete process.env.CONTEXT_DEV_API_KEY
    delete process.env.FIRECRAWL_API_KEY
  })

  afterEach(() => {
    restoreEnv()
    vi.useRealTimers()
  })

  test('runs thread retrieval and optional ranked replies in parallel with isolated cooldown', async () => {
    vi.useFakeTimers()
    vi.mocked(fetchFxFullThread).mockImplementation(async () => {
      await new Promise((resolve) => setTimeout(resolve, 1000))
      return [{ id: '1', text: 'parent' }, { id: '2', text: 'post' }, { id: '3', text: 'continuation' }]
    })
    vi.mocked(fetchFxConversationReplies).mockImplementation(async () => {
      await new Promise((resolve) => setTimeout(resolve, 1000))
      return [{ id: '4', text: 'reply' }]
    })

    const started = Date.now()
    const result = fetchPosts('alice', '2', 'full')
    await vi.runAllTimersAsync()

    expect((await result).tweets.map(({ id, context }) => ({ id, context }))).toEqual([
      { id: '1', context: 'parent' }, { id: '2', context: 'post' },
      { id: '3', context: 'thread' }, { id: '4', context: 'reply' },
    ])
    expect(Date.now() - started).toBe(1000)
    expect(fetchFxConversationReplies).toHaveBeenCalledWith('2', 'likes', 10, expect.any(AbortSignal), { standbyWithin: expect.any(Function) }, true)
  })

  test('a private thread aborts optional replies and never starts fallbacks', async () => {
    vi.mocked(fetchFxFullThread).mockRejectedValue(new ConvertError(404, 'Post is private.', 'private_tweet'))

    await expect(fetchPosts('alice', '2', 'full')).rejects.toMatchObject({ status: 404, code: 'private_tweet' })

    const replySignal = vi.mocked(fetchFxConversationReplies).mock.calls[0]?.[3]
    expect(replySignal?.aborted).toBe(true)
    expect(fetchFxStatus).not.toHaveBeenCalled()
    expect(fetchSyndicationStatus).not.toHaveBeenCalled()
  })

  test('a thread outage aborts optional replies and preserves the status fallback', async () => {
    vi.mocked(fetchFxFullThread).mockRejectedValue(new ConvertError(502, 'Thread unavailable.', 'fxtwitter_error'))
    vi.mocked(fetchFxStatus).mockResolvedValue({ id: '2', text: 'focal post' })

    const result = await fetchPosts('alice', '2', 'full')

    const replySignal = vi.mocked(fetchFxConversationReplies).mock.calls[0]?.[3]
    expect(replySignal?.aborted).toBe(true)
    expect(result).toEqual({ tweets: [{ id: '2', text: 'focal post', context: 'post' }], source: 'fxtwitter' })
  })

  test('uses Context.dev after FxTwitter and syndication when configured', async () => {
    process.env.CONTEXT_DEV_API_KEY = 'ctxt_secret_test'
    vi.mocked(fetchFxStatus).mockRejectedValue(new ConvertError(502, 'fx down', 'fxtwitter_error'))
    vi.mocked(fetchSyndicationStatus).mockRejectedValue(
      new ConvertError(502, 'syndication down', 'syndication_error'),
    )
    vi.mocked(fetchContextDevStatus).mockResolvedValue({ id: '123', text: 'from contextdev' })

    const result = await fetchPosts('alice', '123', 'off')

    expect(result).toEqual({
      tweets: [{ id: '123', text: 'from contextdev', context: 'post' }],
      source: 'contextdev',
    })
    expect(fetchContextDevStatus).toHaveBeenCalledWith('alice', '123', expect.any(AbortSignal))
    expect(fetchFirecrawlStatus).not.toHaveBeenCalled()
  })

  test('falls through from Context.dev to Firecrawl when both are configured', async () => {
    process.env.CONTEXT_DEV_API_KEY = 'ctxt_secret_test'
    process.env.FIRECRAWL_API_KEY = 'fc_test'
    vi.mocked(fetchFxStatus).mockRejectedValue(new ConvertError(502, 'fx down', 'fxtwitter_error'))
    vi.mocked(fetchSyndicationStatus).mockRejectedValue(
      new ConvertError(502, 'syndication down', 'syndication_error'),
    )
    vi.mocked(fetchContextDevStatus).mockRejectedValue(
      new ConvertError(502, 'context down', 'contextdev_error'),
    )
    vi.mocked(fetchFirecrawlStatus).mockResolvedValue({ id: '123', text: 'from firecrawl' })

    const result = await fetchPosts('alice', '123', 'off')

    expect(result).toEqual({
      tweets: [{ id: '123', text: 'from firecrawl', context: 'post' }],
      source: 'firecrawl',
    })
    expect(fetchContextDevStatus).toHaveBeenCalledWith('alice', '123', expect.any(AbortSignal))
    expect(fetchFirecrawlStatus).toHaveBeenCalledWith('alice', '123', expect.any(AbortSignal))
  })

  test('an out-of-credits Firecrawl skip keeps the earlier provider failure', async () => {
    process.env.CONTEXT_DEV_API_KEY = 'ctxt_secret_test'
    process.env.FIRECRAWL_API_KEY = 'fc_test'
    vi.mocked(fetchFxStatus).mockRejectedValue(new ConvertError(502, 'fx down', 'fxtwitter_error'))
    vi.mocked(fetchSyndicationStatus).mockRejectedValue(new ConvertError(502, 'syndication down', 'syndication_error'))
    vi.mocked(fetchContextDevStatus).mockRejectedValue(new ConvertError(502, 'context down', 'contextdev_error'))
    vi.mocked(fetchFirecrawlStatus).mockRejectedValue(new ConvertError(502, 'out of credits', 'firecrawl_unavailable'))

    await expect(fetchPosts('alice', '123', 'off')).rejects.toMatchObject({ code: 'contextdev_error' })
  })

  test('does not try optional scrape providers when keys are absent', async () => {
    vi.mocked(fetchFxStatus).mockRejectedValue(new ConvertError(502, 'fx down', 'fxtwitter_error'))
    vi.mocked(fetchSyndicationStatus).mockResolvedValue({ id: '123', text: 'from syndication' })

    const result = await fetchPosts('alice', '123', 'off')

    expect(result.source).toBe('syndication')
    expect(fetchContextDevStatus).not.toHaveBeenCalled()
    expect(fetchFirecrawlStatus).not.toHaveBeenCalled()
  })

  test('hedges slow status fetches without letting a faster fallback replace the primary', async () => {
    vi.useFakeTimers()
    let finishStatus!: (tweet: { id: string; text: string }) => void
    vi.mocked(fetchFxStatus).mockReturnValueOnce(new Promise(resolve => { finishStatus = resolve }))
    vi.mocked(fetchSyndicationStatus).mockResolvedValueOnce({ id: '2', text: 'less complete fallback' })
    const pending = fetchPosts('alice', '2', 'off')

    await vi.advanceTimersByTimeAsync(300)
    const hedged = vi.mocked(fetchSyndicationStatus).mock.calls.length
    finishStatus({ id: '2', text: 'complete primary' })
    const result = await pending

    expect(hedged).toBe(1)
    expect(result).toEqual({ source: 'fxtwitter', tweets: [{ id: '2', text: 'complete primary', context: 'post' }] })
  })

  test('a hedged fallback cannot override a delayed private-post error', async () => {
    vi.useFakeTimers()
    let failStatus!: (error: unknown) => void
    vi.mocked(fetchFxStatus).mockReturnValueOnce(new Promise((_resolve, reject) => { failStatus = reject }))
    vi.mocked(fetchSyndicationStatus).mockResolvedValueOnce({ id: '2', text: 'fallback' })
    const pending = fetchPosts('alice', '2', 'off')
    const check = expect(pending).rejects.toMatchObject({ code: 'private_tweet' })

    await vi.advanceTimersByTimeAsync(300)
    failStatus(new ConvertError(404, 'private', 'private_tweet'))

    await check
    expect(fetchContextDevStatus).not.toHaveBeenCalled()
    expect(fetchFirecrawlStatus).not.toHaveBeenCalled()
  })

  test('cancels the hedge timer when the primary is fast', async () => {
    vi.useFakeTimers()
    vi.mocked(fetchFxStatus).mockResolvedValueOnce({ id: '2', text: 'primary' })
    await fetchPosts('alice', '2', 'off')
    await vi.advanceTimersByTimeAsync(300)
    expect(fetchSyndicationStatus).not.toHaveBeenCalled()
  })

  test('uses an already completed hedge only after the primary fails', async () => {
    vi.useFakeTimers()
    let failStatus!: (error: unknown) => void
    vi.mocked(fetchFxStatus).mockReturnValueOnce(new Promise((_resolve, reject) => { failStatus = reject }))
    vi.mocked(fetchSyndicationStatus).mockResolvedValueOnce({ id: '2', text: 'fallback' })
    let settled = false
    const pending = fetchPosts('alice', '2', 'off').then(result => { settled = true; return result })

    await vi.advanceTimersByTimeAsync(1000)
    expect(settled).toBe(false)
    failStatus(new ConvertError(502, 'fx down', 'fxtwitter_network'))
    const result = await pending

    expect(result.source).toBe('syndication')
    expect(fetchSyndicationStatus).toHaveBeenCalledOnce()
    expect(fetchSyndicationStatus.mock.calls[0][2]?.aborted).toBe(true)
  })

  test('initial thread throttles still allow the focal-post fallback', async () => {
    const throttle = new ConvertError(503, 'fx throttled', 'upstream_rate_limited', 5)
    vi.mocked(fetchFxFullThread).mockRejectedValueOnce(throttle)
    vi.mocked(fetchFxStatus).mockRejectedValueOnce(throttle)
    vi.mocked(fetchSyndicationStatus).mockResolvedValueOnce({ id: '2', text: 'fallback post' })

    const result = await fetchPosts('alice', '2', 'full')

    expect(result).toEqual({ source: 'syndication', tweets: [{ id: '2', text: 'fallback post', context: 'post' }] })
    expect(fetchFxStatus).toHaveBeenCalledWith('2', false, {
      signal: expect.any(AbortSignal),
      timeoutMs: FX_POST_ATTEMPT_TIMEOUT_MS,
      budgetMs: expect.any(Number),
    })
    expect(fetchSyndicationStatus).toHaveBeenCalledWith('alice', '2', expect.any(AbortSignal))
    expect(vi.mocked(fetchFxConversationReplies).mock.calls[0]?.[3]?.aborted).toBe(true)
  })

  test('thread=full still starts with FxTwitter full thread before fallback chain', async () => {
    process.env.CONTEXT_DEV_API_KEY = 'ctxt_secret_test'
    vi.mocked(fetchFxFullThread).mockResolvedValue([{ id: '1', text: 'thread' }, { id: '123', text: 'focal' }])

    const result = await fetchPosts('alice', '123', 'full')

    expect(result).toEqual({ tweets: [{ id: '1', text: 'thread', context: 'parent' }, { id: '123', text: 'focal', context: 'post' }], source: 'fxtwitter' })
    expect(fetchFxFullThread).toHaveBeenCalledWith('123', {
      signal: expect.any(AbortSignal),
      timeoutMs: FX_POST_ATTEMPT_TIMEOUT_MS,
    })
    expect(fetchFxStatus).not.toHaveBeenCalled()
    expect(fetchContextDevStatus).not.toHaveBeenCalled()
  })

  test('discards mismatched status and thread payloads without merging or rendering them', async () => {
    vi.mocked(fetchFxFullThread).mockResolvedValue([{ id: 'other', text: 'wrong thread' }])
    vi.mocked(fetchFxStatus).mockResolvedValue({ id: 'other', text: 'wrong post' })
    vi.mocked(fetchSyndicationStatus).mockResolvedValue({ id: '123', text: 'requested post' })
    const result = await fetchPosts('alice', '123', 'full')
    expect(result).toEqual({ tweets: [{ id: '123', text: 'requested post', context: 'post' }], source: 'syndication' })
    expect(vi.mocked(fetchFxConversationReplies).mock.calls[0]?.[3]?.aborted).toBe(true)
  })

  test.each([
    ['2115121451913056655', '2115106580375146967', 'off'],
    ['2129907625684865481', '2129900075510108490', 'full'],
  ] as const)('resolves repost %s to the original confirmed by syndication', async (requested, id, mode) => {
    const original = { id, url: `https://x.com/alice/status/${id}`, text: 'original', reposted_by: { id: '1084576391847399429' } }
    vi.mocked(fetchFxFullThread).mockResolvedValue([original])
    vi.mocked(fetchFxStatus).mockResolvedValue(original)
    vi.mocked(fetchSyndicationStatus).mockResolvedValue({ id, text: 'preview' })
    expect(await fetchPosts('i', requested, mode)).toEqual({
      source: 'fxtwitter', tweets: [{ ...original, context: 'post' }],
      ...(mode === 'full' && { repliesUnavailable: true }),
    })
  })

  test.each(['full', 'thread'] as const)('keeps confirmed repost continuations in %s context', async context => {
    const author = { screen_name: 'alice' }
    const original = { id: '456', url: 'https://x.com/alice/status/456', author, text: 'original', reposted_by: { id: '7' } }
    vi.mocked(fetchFxFullThread).mockResolvedValueOnce([original, { id: '457', author, text: 'next' }])
    vi.mocked(fetchFxStatus).mockResolvedValue(original)
    vi.mocked(fetchSyndicationStatus).mockResolvedValue({ id: '456', text: 'preview' })
    const result = await fetchPosts('i', '999', 'full', context)
    expect(result.tweets.map(post => [post.id, post.context])).toEqual([['456', 'post'], ['457', 'thread']])
    expect(result.repliesUnavailable).toBe(context === 'full' ? true : undefined)
    expect(fetchFxFullThread).toHaveBeenCalledTimes(1)
  })

  test('restores a missing parent without dropping the repost continuation', async () => {
    const original = { id: '456', url: 'https://x.com/alice/status/456', text: 'original', reposted_by: { id: '7' }, replying_to_status: ['455'] }
    vi.mocked(fetchFxFullThread).mockResolvedValueOnce([original, { id: '457', text: 'next' }])
    vi.mocked(fetchFxStatus).mockResolvedValue(original)
    vi.mocked(fetchSyndicationStatus).mockResolvedValue({ id: '456', text: 'preview' })
    vi.mocked(fetchFxConversationChain).mockResolvedValueOnce([{ id: '455', text: 'parent' }, original])
    const result = await fetchPosts('i', '999', 'full', 'full', 'off')
    expect(result.tweets.map(post => [post.id, post.context])).toEqual([['455', 'parent'], ['456', 'post'], ['457', 'thread']])
    expect(result.repliesUnavailable).toBeUndefined()
  })

  test.each([
    [null, '456', '456'],
    [{ id: '7' }, '789', '456'],
    [{ id: '7' }, '456', '789'],
  ] as const)('rejects unproven reposts (marker %j, permalink %s, syndication %s)', async (reposted_by, linked, confirmed) => {
    vi.mocked(fetchFxStatus).mockResolvedValue({ id: '456', url: `https://x.com/alice/status/${linked}`, reposted_by })
    vi.mocked(fetchSyndicationStatus).mockResolvedValue({ id: confirmed, text: 'wrong post' })
    await expect(fetchPosts('i', '999', 'off')).rejects.toMatchObject({ code: 'syndication_mismatched_post' })
  })

  test('does not return a repost when syndication says the post is gone', async () => {
    vi.mocked(fetchFxStatus).mockResolvedValue({ id: '456', url: 'https://x.com/alice/status/456', reposted_by: { id: '7' } })
    vi.mocked(fetchSyndicationStatus).mockRejectedValue(new ConvertError(404, 'gone', 'syndication_empty'))
    await expect(fetchPosts('i', '999', 'off')).rejects.toMatchObject({ status: 404, code: 'syndication_empty' })
  })

  test('fails when neither provider proves the requested identity', async () => {
    vi.mocked(fetchFxStatus).mockResolvedValue({ id: '123', url: 'https://x.com/bob/status/456' })
    vi.mocked(fetchSyndicationStatus).mockResolvedValue({ text: 'unknown post' })
    await expect(fetchPosts('alice', '123', 'off')).rejects.toMatchObject({ code: 'syndication_mismatched_post' })
  })

  test('fills truncated text without replacing primary metrics or author', async () => {
    const full = 'The start of a long note and everything that comes after it.'
    vi.mocked(fetchFxStatus).mockResolvedValue({ id: '123', text: 'The start of a long note…', truncated: true, likes: 8 })
    vi.mocked(fetchSyndicationStatus).mockResolvedValue({ id: '123', text: full, likes: 3 })
    const result = await fetchPosts('alice', '123', 'off')
    expect(result.tweets[0]).toMatchObject({ text: full, likes: 8 })
    expect(result.gaps).toBeUndefined()
    expect(fetchFxThread).not.toHaveBeenCalled()
  })

  test('uses the full note payload before deciding whether to fall back', async () => {
    const candidate: PostCandidate = {
      id: '123', text: 'short preview', truncated: true,
      note_tweet: { note_tweet_results: { result: { text: 'Full long-form text supplied in note_tweet.' } } },
    }
    vi.mocked(fetchFxStatus).mockResolvedValue(candidate)
    const result = await fetchPosts('alice', '123', 'off')
    expect(result.tweets[0].text).toBe('Full long-form text supplied in note_tweet.')
    expect(result.gaps).toBeUndefined()
    expect(fetchSyndicationStatus).not.toHaveBeenCalled()
  })

  test('uses complete Fx text when it expands a shortened URL in the syndication preview', async () => {
    vi.mocked(fetchFxStatus).mockRejectedValue(new ConvertError(502, 'FX status down'))
    vi.mocked(fetchSyndicationStatus).mockResolvedValue({
      id: '123', truncated: true, text: 'See https://t.co/abc for details…',
    } as PostCandidate)
    const text = 'See https://example.com/a/long/path for details and the remaining full post.'
    vi.mocked(fetchFxThread).mockResolvedValue([{ id: '123', text }])
    const result = await fetchPosts('alice', '123', 'off')
    expect(result.tweets[0].text).toBe(text)
    expect(result.gaps).toBeUndefined()
  })

  test('fills a syndication article preview from the richer thread endpoint', async () => {
    const blocks = [{ text: 'Opening paragraph' }, { text: 'The missing paragraphs' }]
    vi.mocked(fetchFxStatus).mockRejectedValue(new ConvertError(502, 'FX status down'))
    vi.mocked(fetchSyndicationStatus).mockResolvedValue({
      id: '123', article: { title: 'Title', preview_text: 'Opening paragraph', content: { blocks: blocks.slice(0, 1) } },
    })
    vi.mocked(fetchFxThread).mockResolvedValue([{ id: '123', article: { content: { blocks } } }])
    const result = await fetchPosts('alice', '123', 'off')
    expect(result.tweets[0].article).toMatchObject({ title: 'Title', content: { blocks } })
    expect(result.gaps).toBeUndefined()
  })

  test('fetches the missing quote by its own status ID', async () => {
    vi.mocked(fetchFxStatus).mockResolvedValueOnce({ id: '123', text: 'my post', quoted_status_id_str: '456' })
      .mockResolvedValueOnce({ id: '456', text: 'full quote' })
    const result = await fetchPosts('alice', '123', 'off')
    expect(result.tweets[0].quote).toMatchObject({ id: '456', text: 'full quote' })
    expect(result.gaps).toBeUndefined()
    expect(fetchFxStatus).toHaveBeenNthCalledWith(2, '456', false, {
      signal: expect.any(AbortSignal),
      timeoutMs: FX_POST_ATTEMPT_TIMEOUT_MS,
      budgetMs: expect.any(Number),
    })
  })

  test('fills quote.article from the quoted status rather than replacing the parent', async () => {
    const article = { title: 'Title', preview_text: 'Preview', content: { blocks: [{ text: 'Full body' }] } }
    vi.mocked(fetchFxFullThread).mockResolvedValue([{ id: '123', text: 'my post', quote: { id: '456', article: { title: 'Title', preview_text: 'Preview' } } }])
    vi.mocked(fetchFxStatus).mockResolvedValueOnce({ id: '456', article })
    const result = await fetchPosts('alice', '123', 'full')
    expect(result.tweets[0]).toMatchObject({ text: 'my post', quote: { id: '456', article } })
    expect(result.gaps).toBeUndefined()
    expect(fetchSyndicationStatus).not.toHaveBeenCalled()
  })

  test('fills real video playback without mistaking a thumbnail for a video', async () => {
    const thumbnail_url = 'https://pbs.twimg.com/video_thumb/image.jpg'
    const baseVideo = { type: 'video', url: thumbnail_url, thumbnail_url }
    const url = 'https://video.twimg.com/123/main.mp4'
    vi.mocked(fetchFxStatus).mockResolvedValue({ id: '123', text: 'post', media: { all: [baseVideo], videos: [baseVideo] } })
    vi.mocked(fetchSyndicationStatus).mockResolvedValue({ id: '123', media: { videos: [{ type: 'video', thumbnail_url, variants: [{ url }] }] } })
    const result = await fetchPosts('alice', '123', 'off')
    expect(result.tweets[0].media?.all?.[0]).toMatchObject({ url, thumbnail_url, variants: [{ url }] })
    expect(result.tweets[0].media?.videos?.[0]).toMatchObject({ url, thumbnail_url })
    expect(result.gaps).toBeUndefined()
  })

  test('keeps irreparable fields marked even when providers return a valid ID', async () => {
    vi.mocked(fetchFxStatus).mockResolvedValueOnce({
      id: '123', text: 'the excerpt', truncated: true, quoted_status_id_str: '456',
      article: { title: 'Title', preview_text: 'Only a preview' },
      media: { videos: [{ type: 'video', url: 'https://img/thumb.jpg', variants: [{ url: 'https://img/thumb.jpg' }] }] },
    }).mockResolvedValueOnce({ id: '789', text: 'wrong quote' })
    vi.mocked(fetchSyndicationStatus).mockResolvedValue({ id: '123', text: 'unrelated body' })
    const result = await fetchPosts('alice', '123', 'off')
    expect(result).toMatchObject({ source: 'fxtwitter', tweets: [{ text: 'the excerpt' }], gaps: ['long-form text', 'article body', 'quoted post', 'video playback'] })
    expect(result.tweets[0].quote).toBeUndefined()
  })

  test('appends top replies in API order, caps, dedupes, and labels context', async () => {
    vi.mocked(fetchFxFullThread).mockResolvedValue([
      { id: '1', text: 'parent' }, { id: '2', text: 'post' }, { id: '3', text: 'continuation' },
    ])
    vi.mocked(fetchFxConversationReplies).mockResolvedValue([
      { id: '3', text: 'duplicate' }, { id: '4', text: 'reply' },
    ])

    const result = await fetchPosts('alice', '2', 'full')

    expect(fetchFxConversationReplies).toHaveBeenCalledWith('2', 'likes', 10, expect.any(AbortSignal), { standbyWithin: expect.any(Function) }, true)
    expect(result.tweets.map(({ id, context }) => ({ id, context }))).toEqual([
      { id: '1', context: 'parent' }, { id: '2', context: 'post' },
      { id: '3', context: 'thread' }, { id: '4', context: 'reply' },
    ])
  })

  test('starts optional replies immediately alongside the thread fetch', async () => {
    let finishThread!: (tweets: Array<{ id: string; text: string }>) => void
    vi.mocked(fetchFxFullThread).mockReturnValueOnce(new Promise(resolve => { finishThread = resolve }))
    vi.mocked(fetchFxConversationReplies).mockResolvedValue([{ id: '3', text: 'reply' }])

    const pending = fetchPosts('alice', '2', 'full')
    const repliesStarted = vi.mocked(fetchFxConversationReplies).mock.calls.length
    finishThread([{ id: '2', text: 'post' }])
    const result = await pending

    expect(repliesStarted).toBe(1)
    expect(result.tweets.map(post => post.id)).toEqual(['2', '3'])
  })

  test('private thread errors abort reply retrieval and skip fallbacks', async () => {
    vi.mocked(fetchFxFullThread).mockRejectedValueOnce(new ConvertError(404, 'private', 'private_tweet'))
    vi.mocked(fetchFxConversationReplies).mockResolvedValue([{ id: '3', text: 'reply' }])

    await expect(fetchPosts('alice', '2', 'full')).rejects.toMatchObject({ code: 'private_tweet' })
    expect(vi.mocked(fetchFxConversationReplies).mock.calls[0]?.[3]?.aborted).toBe(true)
    expect(fetchFxStatus).not.toHaveBeenCalled()
    expect(fetchSyndicationStatus).not.toHaveBeenCalled()
  })

  test('recent maps to recency and conversation failure keeps the thread', async () => {
    vi.mocked(fetchFxFullThread).mockResolvedValue([{ id: '2', text: 'post' }])
    vi.mocked(fetchFxConversationReplies).mockRejectedValue(new Error('conversation unavailable'))
    const result = await fetchPosts('alice', '2', 'full', 'full', 'recent')
    expect(fetchFxConversationReplies).toHaveBeenCalledWith('2', 'recency', 10, expect.any(AbortSignal), { standbyWithin: expect.any(Function) }, true)
    expect(result.repliesUnavailable).toBe(true)
    expect(result.tweets).toEqual([{ id: '2', text: 'post', context: 'post' }])
  })

  test('thread context and replies=off both opt out of conversation requests', async () => {
    vi.mocked(fetchFxFullThread).mockResolvedValue([{ id: '2' }])
    await fetchPosts('alice', '2', 'full', 'thread', 'top')
    await fetchPosts('alice', '2', 'full', 'full', 'off')
    expect(fetchFxConversationReplies).not.toHaveBeenCalled()
  })

  test('thread context retains only the focal author while replies=off preserves full parents', async () => {
    vi.mocked(fetchFxFullThread).mockResolvedValue([
      { id: '1', author: { screen_name: 'other' } },
      { id: '2', author: { screen_name: 'Alice' } },
      { id: '3', author: { screen_name: 'alice' } },
    ])
    const authorThread = await fetchPosts('alice', '2', 'full', 'thread', 'top')
    expect(authorThread.tweets.map((tweet) => tweet.id)).toEqual(['2', '3'])
    const noReplies = await fetchPosts('alice', '2', 'full', 'full', 'off')
    expect(noReplies.tweets.map((tweet) => tweet.id)).toEqual(['1', '2', '3'])
  })

  test('uses the requested handle when focal author metadata is missing', async () => {
    vi.mocked(fetchFxFullThread).mockResolvedValue([
      { id: '1', author: { screen_name: 'other' } },
      { id: '2' },
      { id: '3', author: { screen_name: 'Alice' } },
    ])

    const result = await fetchPosts('alice', '2', 'full', 'thread', 'top')
    expect(result.tweets.map((tweet) => tweet.id)).toEqual(['2', '3'])
  })

  test('preserves ranked replies even if the focal post arrives much earlier', async () => {
    vi.useFakeTimers()
    vi.mocked(fetchFxFullThread).mockImplementation(async () => {
      await new Promise((resolve) => setTimeout(resolve, 450))
      return [{ id: '1', text: 'parent' }, { id: '2', text: 'post' }]
    })
    vi.mocked(fetchFxConversationReplies).mockImplementation(async (_id, _ranking, _limit, signal) => {
      return await new Promise((resolve) => {
        const timer = setTimeout(() => resolve([{ id: '3', text: 'late reply' }]), 2500)
        signal?.addEventListener('abort', () => { clearTimeout(timer); resolve([]) }, { once: true })
      })
    })

    const pending = fetchPosts('alice', '2', 'full')
    await vi.runAllTimersAsync()
    const result = await pending

    expect(result.tweets.map((tweet) => tweet.id)).toEqual(['1', '2', '3'])
  })

  test('slow optional replies do not hold up the main post and are cancelled cleanly', async () => {
    vi.useFakeTimers()
    vi.mocked(fetchFxFullThread).mockImplementation(async () => {
      await new Promise((resolve) => setTimeout(resolve, 200))
      return [{ id: '1', text: 'parent' }, { id: '2', text: 'post' }]
    })
    vi.mocked(fetchFxConversationReplies).mockImplementation(() => new Promise(() => {}))

    const started = Date.now()
    const pending = fetchPosts('alice', '2', 'full')
    await vi.advanceTimersByTimeAsync(200 + CONVERSION_REPLIES_TIMEOUT_MS)
    const result = await pending

    expect(Date.now() - started).toBe(200 + CONVERSION_REPLIES_TIMEOUT_MS)
    expect(result).toEqual({
      source: 'fxtwitter',
      repliesUnavailable: true,
      tweets: [
        { id: '1', text: 'parent', context: 'parent' },
        { id: '2', text: 'post', context: 'post' },
      ],
    })
    const replySignal = vi.mocked(fetchFxConversationReplies).mock.calls[0][3]
    expect(replySignal?.aborted).toBe(true)
    expect(replySignal?.reason).toBe(UPSTREAM_CANCELLED)
  })

  test('optional replies are clamped to the remaining overall conversion deadline', async () => {
    vi.useFakeTimers()
    vi.mocked(fetchFxFullThread).mockImplementation(async () => {
      await new Promise((resolve) => setTimeout(resolve, CONVERSION_DEADLINE_MS - 500))
      return [{ id: '2', text: 'post' }]
    })
    vi.mocked(fetchFxConversationReplies).mockImplementation(() => new Promise(() => {}))

    const started = Date.now()
    const pending = fetchPosts('alice', '2', 'full')
    await vi.advanceTimersByTimeAsync(CONVERSION_DEADLINE_MS)
    const result = await pending

    expect(Date.now() - started).toBe(CONVERSION_DEADLINE_MS)
    expect(result).toEqual({
      source: 'fxtwitter',
      repliesUnavailable: true,
      tweets: [{ id: '2', text: 'post', context: 'post' }],
    })
    expect(vi.mocked(fetchFxConversationReplies).mock.calls[0][3]?.reason).toBe(UPSTREAM_CANCELLED)
  })

  test('stalled fallbacks share the overall deadline so a later responsive fallback returns in time', async () => {
    vi.useFakeTimers()
    process.env.CONTEXT_DEV_API_KEY = 'ctxt_secret_test'
    process.env.FIRECRAWL_API_KEY = 'fc_test'
    vi.mocked(fetchFxStatus).mockRejectedValue(new ConvertError(502, 'fx down', 'fxtwitter_error'))
    vi.mocked(fetchSyndicationStatus).mockImplementation(() => new Promise(() => {}))
    vi.mocked(fetchContextDevStatus).mockImplementation(() => new Promise(() => {}))
    vi.mocked(fetchFirecrawlStatus).mockImplementation(async () => {
      await new Promise((resolve) => setTimeout(resolve, 1000))
      return { id: '123', text: 'from firecrawl' }
    })

    const started = Date.now()
    let finishedAt = 0
    const pending = fetchPosts('alice', '123', 'off').then((value) => {
      finishedAt = Date.now()
      return value
    })
    await vi.advanceTimersByTimeAsync(CONVERSION_DEADLINE_MS)
    const result = await pending

    expect(result).toEqual({
      source: 'firecrawl',
      tweets: [{ id: '123', text: 'from firecrawl', context: 'post' }],
    })
    expect(finishedAt - started).toBe(11_000)
    expect(finishedAt - started).toBeLessThan(CONVERSION_DEADLINE_MS)
    expect(vi.mocked(fetchSyndicationStatus).mock.calls[0][2]?.aborted).toBe(true)
    expect(vi.mocked(fetchContextDevStatus).mock.calls[0][2]?.aborted).toBe(true)
  })

  test('all stalled providers fail at the overall deadline instead of stacking ceilings', async () => {
    vi.useFakeTimers()
    process.env.CONTEXT_DEV_API_KEY = 'ctxt_secret_test'
    process.env.FIRECRAWL_API_KEY = 'fc_test'
    vi.mocked(fetchFxStatus).mockImplementation(() => new Promise(() => {}))
    vi.mocked(fetchSyndicationStatus).mockImplementation(() => new Promise(() => {}))
    vi.mocked(fetchContextDevStatus).mockImplementation(() => new Promise(() => {}))
    vi.mocked(fetchFirecrawlStatus).mockImplementation(() => new Promise(() => {}))

    const started = Date.now()
    const pending = fetchPosts('alice', '123', 'off')
    const check = expect(pending).rejects.toMatchObject({ status: 502, code: 'upstream_error' })
    await vi.advanceTimersByTimeAsync(CONVERSION_DEADLINE_MS)
    await check

    expect(Date.now() - started).toBe(CONVERSION_DEADLINE_MS)
    expect(fetchContextDevStatus).toHaveBeenCalledTimes(1)
    expect(fetchFirecrawlStatus).toHaveBeenCalledTimes(1)
  })

  test('returns an already-completed syndication hedge if FxTwitter stalls until the deadline', async () => {
    vi.useFakeTimers()
    vi.mocked(fetchFxStatus).mockImplementation(() => new Promise(() => {}))
    vi.mocked(fetchSyndicationStatus).mockResolvedValueOnce({ id: '2', text: 'hedged fallback' })

    const started = Date.now()
    const pending = fetchPosts('alice', '2', 'off')
    await vi.advanceTimersByTimeAsync(CONVERSION_DEADLINE_MS)
    const result = await pending

    expect(Date.now() - started).toBe(CONVERSION_DEADLINE_MS)
    expect(result).toEqual({
      source: 'syndication',
      tweets: [{ id: '2', text: 'hedged fallback', context: 'post' }],
    })
  })

  test('a stalled alternate thread check after a syndication mismatch leaves budget for later fallbacks', async () => {
    vi.useFakeTimers()
    process.env.CONTEXT_DEV_API_KEY = 'ctxt_secret_test'
    vi.mocked(fetchFxStatus).mockRejectedValue(new ConvertError(502, 'fx down', 'fxtwitter_error'))
    vi.mocked(fetchSyndicationStatus).mockResolvedValueOnce({ id: '999', text: 'wrong post' })
    vi.mocked(fetchFxThread).mockImplementation(() => new Promise(() => {}))
    vi.mocked(fetchContextDevStatus).mockResolvedValueOnce({ id: '123', text: 'from contextdev' })

    const started = Date.now()
    let finishedAt = 0
    const pending = fetchPosts('alice', '123', 'off').then((value) => {
      finishedAt = Date.now()
      return value
    })
    await vi.advanceTimersByTimeAsync(CONVERSION_DEADLINE_MS)
    const result = await pending

    expect(result).toEqual({
      source: 'contextdev',
      tweets: [{ id: '123', text: 'from contextdev', context: 'post' }],
    })
    expect(finishedAt - started).toBeLessThan(CONVERSION_DEADLINE_MS)
    expect(fetchFxThread).toHaveBeenCalledWith('123', {
      signal: expect.any(AbortSignal),
      timeoutMs: FX_POST_ATTEMPT_TIMEOUT_MS,
      budgetMs: expect.any(Number),
    })
    expect(vi.mocked(fetchFxThread).mock.calls[0]?.[1]?.signal?.aborted).toBe(true)
  })

  test('a stalled quoted-post fetch leaves budget for later fallbacks', async () => {
    vi.useFakeTimers()
    process.env.CONTEXT_DEV_API_KEY = 'ctxt_secret_test'
    vi.mocked(fetchFxStatus)
      .mockResolvedValueOnce({ id: '123', text: 'The start of a long post…', truncated: true, quoted_status_id_str: '456' })
      .mockImplementationOnce(() => new Promise(() => {}))
    vi.mocked(fetchSyndicationStatus).mockResolvedValueOnce(undefined)
    vi.mocked(fetchContextDevStatus).mockResolvedValueOnce({
      id: '123',
      text: 'The start of a long post and the complete remainder recovered by Context.dev.',
    })

    const started = Date.now()
    let finishedAt = 0
    const pending = fetchPosts('alice', '123', 'off').then((value) => {
      finishedAt = Date.now()
      return value
    })
    await vi.advanceTimersByTimeAsync(CONVERSION_DEADLINE_MS)
    const result = await pending

    expect(result).toMatchObject({
      source: 'fxtwitter',
      tweets: [{
        id: '123',
        text: 'The start of a long post and the complete remainder recovered by Context.dev.',
        quoted_status_id_str: '456',
        context: 'post',
      }],
      gaps: ['quoted post'],
    })
    expect(finishedAt - started).toBeLessThan(CONVERSION_DEADLINE_MS)
    expect(fetchFxStatus).toHaveBeenNthCalledWith(2, '456', false, {
      signal: expect.any(AbortSignal),
      timeoutMs: FX_POST_ATTEMPT_TIMEOUT_MS,
      budgetMs: expect.any(Number),
    })
    expect(vi.mocked(fetchFxStatus).mock.calls[1]?.[2]?.signal?.aborted).toBe(true)
  })
})
