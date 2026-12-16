import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest'
import { ConvertError, providerNotFoundResolution } from './errors.js'

process.env.FXTWITTER_BASE_URL = 'https://primary.example'
process.env.FXTWITTER_BROWSE_FALLBACK = 'https://standby.example'
const { fetchPosts } = await import('./tweet-fetch.js')
const { fetchFxProfile, fetchFxStatus, resetFxPool } = await import('./fxtwitter.js')
const { UPSTREAM_CANCELLED } = await import('./server-events.js')

const parent = { id: '100', text: 'Parent post body', author: { screen_name: 'ada' } }
const focal = {
  id: '200',
  text: 'Focal post body',
  author: { screen_name: 'ada' },
}

function hangUntilAborted(signal?: AbortSignal | null): Promise<Response> {
  return new Promise((_resolve, reject) => {
    if (signal?.aborted) return reject(signal.reason)
    signal?.addEventListener('abort', () => reject(signal.reason), { once: true })
  })
}

beforeEach(resetFxPool)
afterEach(() => {
  delete process.env.CONTEXT_DEV_API_KEY
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
})

describe('status conversion deadline and non-blocking replies', () => {
  test('a retained 404 is inconclusive when the budget prevents the next fallback', async () => {
    process.env.CONTEXT_DEV_API_KEY = 'ctxt_test_key'
    let clock = Date.now()
    vi.spyOn(Date, 'now').mockImplementation(() => clock)
    const hosts: string[] = []
    vi.stubGlobal('fetch', vi.fn(async (input: string) => {
      const host = new URL(input).host
      hosts.push(host)
      if (host === 'cdn.syndication.twimg.com') clock += 1_000
      return Response.json({ code: 404 }, { status: 404 })
    }))

    const error: unknown = await fetchPosts('ada', '200', 'off', 'full', 'off', { deadlineMs: 1_000 })
      .catch(error => error)
    expect(error).toMatchObject({ status: 404, code: 'syndication_error' })
    expect(error instanceof ConvertError && providerNotFoundResolution(error)).toBe('provider_unavailable')
    expect(hosts).not.toContain('api.context.dev')
  })

  test('a stalled primary FxTwitter base fails over to the standby inside the overall deadline', async () => {
    const calls: string[] = []
    vi.stubGlobal('fetch', vi.fn((input: string, init?: RequestInit) => {
      calls.push(input)
      if (new URL(input).host === 'primary.example') return hangUntilAborted(init?.signal)
      return Promise.resolve(Response.json({ thread: [parent, focal] }))
    }))

    const started = performance.now()
    const result = await fetchPosts('ada', '200', 'full', 'full', 'off', {
      deadlineMs: 600,
      fxAttemptTimeoutMs: 80,
    })
    const elapsed = performance.now() - started

    expect(result.source).toBe('fxtwitter')
    expect(result.tweets.map((tweet) => tweet.id)).toEqual(['100', '200'])
    expect(calls).toEqual([
      'https://primary.example/2/thread/200',
      'https://standby.example/2/thread/200',
    ])
    expect(elapsed).toBeLessThan(500)
  })

  test('both FxTwitter bases stalling still returns the syndication fallback within the deadline', async () => {
    const calls: string[] = []
    vi.stubGlobal('fetch', vi.fn((input: string, init?: RequestInit) => {
      const host = new URL(input).host
      calls.push(host)
      if (host === 'cdn.syndication.twimg.com') {
        return Promise.resolve(Response.json({
          id_str: '200',
          text: 'Syndication fallback body',
          user: { name: 'Ada', screen_name: 'ada' },
        }))
      }
      return hangUntilAborted(init?.signal)
    }))

    const started = performance.now()
    const result = await fetchPosts('ada', '200', 'full', 'full', 'top', {
      deadlineMs: 700,
      fxAttemptTimeoutMs: 80,
    })
    const elapsed = performance.now() - started

    expect(result.source).toBe('syndication')
    expect(result.tweets).toEqual([
      expect.objectContaining({ id: '200', text: 'Syndication fallback body', context: 'post' }),
    ])
    expect(calls).toEqual([
      'primary.example',
      'primary.example',
      'standby.example',
      'primary.example',
      'standby.example',
      'cdn.syndication.twimg.com',
    ])
    expect(elapsed).toBeLessThan(600)
  })

  test('hanging optional replies return the main post quickly without cooling down the FxTwitter base', async () => {
    const calls: string[] = []
    let replyAbortReason: unknown
    vi.stubGlobal('fetch', vi.fn((input: string, init?: RequestInit) => {
      calls.push(input)
      const { pathname } = new URL(input)
      if (pathname.startsWith('/2/conversation/')) {
        init?.signal?.addEventListener('abort', () => { replyAbortReason = init.signal?.reason }, { once: true })
        return hangUntilAborted(init?.signal)
      }
      if (pathname === '/2/thread/200') return Promise.resolve(Response.json({ thread: [parent, focal] }))
      return Promise.resolve(Response.json({ status: focal }))
    }))

    const started = performance.now()
    const result = await fetchPosts('ada', '200', 'full', 'full', 'top', {
      deadlineMs: 1_000,
      repliesTimeoutMs: 80,
    })
    const elapsed = performance.now() - started

    expect(result.source).toBe('fxtwitter')
    expect(result.repliesUnavailable).toBe(true)
    expect(result.tweets.map((tweet) => ({ id: tweet.id, context: tweet.context }))).toEqual([
      { id: '100', context: 'parent' },
      { id: '200', context: 'post' },
    ])
    expect(elapsed).toBeLessThan(500)
    expect(replyAbortReason).toBe(UPSTREAM_CANCELLED)

    // Cancelling slow optional replies must not put the primary base into cooldown.
    await fetchFxStatus('200')
    expect(calls[calls.length - 1]).toBe('https://primary.example/2/status/200')
  })

  test('a stalled parent walk stops at the overall deadline and stays retryable', async () => {
    vi.stubGlobal('fetch', vi.fn((input: string, init?: RequestInit) => {
      const { pathname } = new URL(input)
      if (pathname === '/2/thread/200') {
        return Promise.resolve(Response.json({ thread: [{ ...focal, replying_to: { status: '100' } }] }))
      }
      return hangUntilAborted(init?.signal)
    }))

    const started = performance.now()
    await expect(
      fetchPosts('ada', '200', 'full', 'full', 'off', {
        deadlineMs: 200,
        fxAttemptTimeoutMs: 150,
      }),
    ).rejects.toMatchObject({ status: 502, code: 'upstream_error' })
    expect(performance.now() - started).toBeLessThan(600)
  })

  test('tightened conversion timeouts do not cool down FxTwitter bases for unrelated profile reads', async () => {
    const profileCalls: string[] = []
    vi.stubGlobal('fetch', vi.fn((input: string, init?: RequestInit) => {
      const { pathname } = new URL(input)
      if (pathname === '/2/profile/ada') {
        profileCalls.push(input)
        return Promise.resolve(Response.json({
          user: { id: '1', name: 'Ada', screen_name: 'ada' },
        }))
      }
      return hangUntilAborted(init?.signal)
    }))

    await expect(
      fetchPosts('ada', '200', 'off', 'full', 'off', {
        deadlineMs: 160,
        fxAttemptTimeoutMs: 50,
      }),
    ).rejects.toMatchObject({ status: 502, code: 'upstream_error' })

    const profile = await fetchFxProfile('ada')
    expect(profile.screen_name).toBe('ada')
    expect(profileCalls.length).toBeGreaterThanOrEqual(1)
  })

  test('timed-out thread retries still leave budget for configured scrape fallbacks when syndication misses', async () => {
    process.env.CONTEXT_DEV_API_KEY = 'ctxt_test_key'
    const hosts: string[] = []
    vi.stubGlobal('fetch', vi.fn((input: string, init?: RequestInit) => {
      const host = new URL(input).host
      hosts.push(host)
      if (host === 'cdn.syndication.twimg.com') {
        return Promise.resolve(new Response('not found', { status: 404 }))
      }
      if (host === 'api.context.dev') {
        return Promise.resolve(Response.json({
          url: 'https://x.com/ada/status/200',
          markdown: 'Context.dev fallback body',
        }))
      }
      return hangUntilAborted(init?.signal)
    }))

    const started = performance.now()
    const result = await fetchPosts('ada', '200', 'full', 'full', 'off', {
      deadlineMs: 600,
      fxAttemptTimeoutMs: 150,
    })
    const elapsed = performance.now() - started

    expect(result.source).toBe('contextdev')
    expect(result.tweets).toEqual([
      expect.objectContaining({ id: '200', text: 'Context.dev fallback body', context: 'post' }),
    ])
    expect(hosts).toContain('api.context.dev')
    expect(elapsed).toBeLessThan(600)
  })

  test('stalled quoted-post retries across primary and standby still leave budget for healthy later fallbacks', async () => {
    process.env.CONTEXT_DEV_API_KEY = 'ctxt_test_key'
    const calls: string[] = []
    vi.stubGlobal('fetch', vi.fn((input: string, init?: RequestInit) => {
      const url = new URL(input)
      calls.push(`${url.host}${url.pathname}`)
      if (url.pathname === '/2/status/200') {
        return new Promise((resolve) => setTimeout(() => resolve(Response.json({
          status: {
            id: '200',
            text: 'The start of a long post…',
            truncated: true,
            quoted_status_id_str: '456',
            author: { screen_name: 'ada' },
          },
        })), 150))
      }
      if (url.pathname === '/2/status/456') {
        return hangUntilAborted(init?.signal)
      }
      if (url.host === 'cdn.syndication.twimg.com') {
        return Promise.resolve(new Response('not found', { status: 404 }))
      }
      if (url.host === 'api.context.dev') {
        return Promise.resolve(Response.json({
          url: 'https://x.com/ada/status/200',
          markdown: [
            '# ada on X',
            '## Conversation',
            '- [@ada](https://x.com/ada)',
            '[ada](https://x.com/ada)',
            '[@ada](https://x.com/ada)',
            'The start of a long post and the complete remainder recovered by Context.dev.',
            '[3:50 PM · Mar 21, 2026](https://x.com/ada/status/200)·',
          ].join('\n\n'),
        }))
      }
      return hangUntilAborted(init?.signal)
    }))

    const started = performance.now()
    const result = await fetchPosts('ada', '200', 'off', 'full', 'off', {
      deadlineMs: 600,
      fxAttemptTimeoutMs: 250,
    })
    const elapsed = performance.now() - started

    expect(result.tweets[0]?.text).toBe('The start of a long post and the complete remainder recovered by Context.dev.')
    expect(result.gaps).toEqual(['quoted post'])
    expect(calls.some((call) => call.startsWith('api.context.dev'))).toBe(true)
    expect(elapsed).toBeLessThan(600)
  })
})
