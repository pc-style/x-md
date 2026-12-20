import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest'

process.env.FXTWITTER_BASE_URL = 'https://primary.example'
process.env.FXTWITTER_BROWSE_FALLBACK = 'https://standby.example'
const { convertTweet } = await import('./converter.js')
const { fetchFxStatus, resetFxPool } = await import('./fxtwitter.js')

const url = 'https://x.com/ada/status/200'
const parent = { id: '100', text: 'Parent post body', author: { screen_name: 'ada' } }
const focal = {
  id: '200',
  text: 'Focal post body',
  author: { screen_name: 'ada' },
  article: { title: 'Full article', content: { blocks: [{ text: 'Article body from FxTwitter' }] } },
  quote: { id: '300', text: 'Quoted post body', author: { screen_name: 'eve' } },
}
const miss = () => Response.json({ code: 404, message: 'NOT_FOUND' }, { status: 404 })
const unavailable = () => new Response('Unavailable', { status: 503 })
const throttled = () => new Response('Slow down', { status: 429, headers: { 'retry-after': '30' } })

function convert(thread: 'off' | 'full' = 'off') {
  return convertTweet({ url, thread, replies: 'off', nocache: true, full: true })
}

beforeEach(resetFxPool)
afterEach(() => {
  vi.restoreAllMocks()
  vi.unstubAllEnvs()
  vi.unstubAllGlobals()
})

describe('FxTwitter post read retries', () => {
  test.each([
    ['timeout', () => {
      vi.spyOn(AbortSignal, 'timeout').mockReturnValueOnce(AbortSignal.abort(new DOMException('Timed out', 'TimeoutError')))
      return () => new Response(null)
    }],
    ['408', () => () => new Response('Request Timeout', { status: 408 })],
    ['429', () => throttled],
    ['503', () => unavailable],
    ['unclear not-found', () => miss],
    ['unstructured 404', () => () => Response.json({}, { status: 404 })],
    ['empty payload', () => () => Response.json({ code: 200 })],
  ])('recovers full Markdown after a status %s', async (_label, prepareFailure) => {
    const fail = prepareFailure()
    const calls: string[] = []
    vi.stubGlobal('fetch', vi.fn(async (input: string, init?: RequestInit) => {
      calls.push(input)
      init?.signal?.throwIfAborted()
      return new URL(input).host === 'primary.example' ? fail() : Response.json({ status: focal })
    }))

    const result = await convert()
    expect(result).toMatchObject({ source: 'fxtwitter', warnings: [], format: 'markdown' })
    expect(result.body).toContain('## Full article\n\nArticle body from FxTwitter')
    expect(result.body).toContain('> Quoted post body')
    expect(calls).toEqual(['https://primary.example/2/status/200', 'https://standby.example/2/status/200'])
  })

  test.each([400, 401, 403])('a plain %i skips the standby and falls back to syndication', async (status) => {
    for (const errorResponse of [Response.json({}, { status }), new Response('Request rejected', { status })]) {
      const calls: string[] = []
      vi.stubGlobal('fetch', vi.fn(async (input: string) => {
        const host = new URL(input).host
        calls.push(host)
        if (host === 'primary.example') return errorResponse
        if (host === 'standby.example') return Response.json({ status: focal })
        return Response.json({ id_str: '200', text: 'Post from syndication' })
      }))

      const result = await convert()
      expect(result.source).toBe('syndication')
      expect(result.body).toContain('Post from syndication')
      expect(calls).toEqual(['primary.example', 'cdn.syndication.twimg.com'])
    }
  })

  test.each([403, 503, 'network error'])('recovers a single post from the thread endpoint after syndication %s', async (failure) => {
    vi.stubEnv('CONTEXT_DEV_API_KEY', '')
    vi.stubEnv('FIRECRAWL_API_KEY', '')
    const calls: string[] = []
    vi.stubGlobal('fetch', vi.fn(async (input: string) => {
      const { host, pathname } = new URL(input)
      calls.push(`${host}${pathname}`)
      if (host === 'cdn.syndication.twimg.com') {
        if (typeof failure === 'string') throw new TypeError('fetch failed')
        return Response.json({ error: 'Forbidden.' }, { status: failure })
      }
      if (pathname === '/2/thread/200') return Response.json({ thread: [parent, focal] })
      return Response.json({}, { status: 403 })
    }))

    const result = await convert()

    expect(result).toMatchObject({ source: 'fxtwitter', warnings: [], postCount: 1 })
    expect(result.body).toContain('Focal post body')
    expect(result.body).not.toContain('Parent post body')
    expect(calls).toEqual(['primary.example/2/status/200', 'cdn.syndication.twimg.com/tweet-result', 'primary.example/2/thread/200'])
  })

  test('does not scrape a post the alternate thread endpoint reports as private', async () => {
    vi.stubEnv('CONTEXT_DEV_API_KEY', 'ctxt_test_key')
    const calls: string[] = []
    vi.stubGlobal('fetch', vi.fn(async (input: string | URL) => {
      const { host, pathname } = new URL(input)
      calls.push(host)
      if (pathname === '/2/thread/200') return Response.json({ code: 404, message: 'PRIVATE_TWEET' }, { status: 404 })
      return Response.json({ error: 'Forbidden.' }, { status: 403 })
    }))

    await expect(convert()).rejects.toMatchObject({ code: 'private_tweet' })
    expect(calls).toEqual(['primary.example', 'cdn.syndication.twimg.com', 'primary.example'])
  })

  test('falls through to Context.dev on syndication HTTP 403 without repeating a full thread read', async () => {
    vi.stubEnv('CONTEXT_DEV_API_KEY', 'ctxt_test_key')
    const calls: string[] = []
    vi.stubGlobal('fetch', vi.fn(async (input: string | URL) => {
      const { host, pathname } = new URL(input)
      calls.push(`${host}${pathname}`)
      if (host === 'api.context.dev') return Response.json({ success: true, url, markdown: 'Post from Context.dev' })
      return Response.json({ error: 'Forbidden.' }, { status: 403 })
    }))

    const result = await convert('full')

    expect(result.source).toBe('contextdev')
    expect(result.body).toContain('Post from Context.dev')
    expect(calls).toEqual([
      'primary.example/2/thread/200',
      'primary.example/2/status/200',
      'cdn.syndication.twimg.com/tweet-result',
      'api.context.dev/v1/web/scrape/markdown',
    ])
  })

  test.each(['404', 'empty payload'])('recovers the full thread after a thread %s', async (failure) => {
    const fetchMock = vi.fn(async (input: string) => new URL(input).host === 'primary.example'
      ? failure === '404' ? miss() : Response.json({ thread: [] })
      : Response.json({ thread: [parent, focal] }))
    vi.stubGlobal('fetch', fetchMock)

    const result = await convert('full')
    expect(result).toMatchObject({ source: 'fxtwitter', warnings: [], postCount: 2 })
    expect(result.body).toContain('Parent post body')
    expect(result.body).toContain('Article body from FxTwitter')
    expect(fetchMock.mock.calls).toEqual([['https://primary.example/2/thread/200', expect.anything()], ['https://standby.example/2/thread/200', expect.anything()]])
  })

  test.each([
    ['miss', miss],
    ['503', unavailable],
  ])('keeps ranked replies after an empty thread and a standby %s', async (_label, standbyFailure) => {
    const calls: string[] = []
    vi.stubGlobal('fetch', vi.fn(async (input: string) => {
      calls.push(input)
      const { host, pathname } = new URL(input)
      if (pathname === '/2/thread/200') {
        return host === 'primary.example' ? Response.json({ thread: [] }) : standbyFailure()
      }
      if (pathname === '/2/status/200') {
        return Response.json({ status: { ...focal, replying_to: { status: '100' } } })
      }
      if (pathname === '/2/status/100') return Response.json({ status: parent })
      return Response.json({ replies: [{ id: '400', text: 'Ranked reply body', replying_to: { status: '200' } }] })
    }))

    const result = await convertTweet({ url, thread: 'full', replies: 'recent', nocache: true, full: true })
    expect(result.posts.map((post) => post.context)).toEqual(['parent', 'post', 'reply'])
    expect(result.body).toContain('Ranked reply body')
    expect(calls).toEqual([
      'https://primary.example/2/thread/200',
      'https://primary.example/2/conversation/200?ranking_mode=recency',
      'https://standby.example/2/thread/200',
      'https://primary.example/2/status/200',
      'https://primary.example/2/status/100',
    ])
  })

  test('a private standby response stops the fallback after an empty thread', async () => {
    const calls: string[] = []
    vi.stubGlobal('fetch', vi.fn(async (input: string) => {
      calls.push(input)
      return new URL(input).host === 'primary.example'
        ? Response.json({ thread: [] })
        : Response.json({ code: 404, message: 'PRIVATE_TWEET' }, { status: 404 })
    }))

    await expect(convert('full')).rejects.toMatchObject({ code: 'private_tweet' })
    expect(calls).toEqual(['https://primary.example/2/thread/200', 'https://standby.example/2/thread/200'])
  })

  test('recovers a missing parent from the standby without refetching the focal post', async () => {
    const calls: string[] = []
    vi.stubGlobal('fetch', vi.fn(async (input: string) => {
      calls.push(input)
      if (input.endsWith('/thread/200')) {
        return Response.json({ thread: [{ ...focal, replying_to: { status: '100' } }] })
      }
      return new URL(input).host === 'primary.example' ? miss() : Response.json({ status: parent })
    }))

    const result = await convert('full')
    expect(result.posts.map((post) => post.context)).toEqual(['parent', 'post'])
    expect(result.body).toContain('Parent post body')
    expect(calls).toEqual([
      'https://primary.example/2/thread/200',
      'https://primary.example/2/status/100',
      'https://standby.example/2/status/100',
    ])
  })

  test.each([true, false])('a parent miss paired with an outage stays retryable (primary missed: %s)', async (primaryMissed) => {
    vi.stubGlobal('fetch', vi.fn(async (input: string) => {
      if (input.endsWith('/thread/200')) {
        return Response.json({ thread: [{ ...focal, replying_to: { status: '100' } }] })
      }
      return (new URL(input).host === 'primary.example') === primaryMissed ? miss() : unavailable()
    }))

    await expect(convert('full')).rejects.toMatchObject(primaryMissed
      ? { status: 503, code: 'upstream_rate_limited' }
      : { status: 502, code: 'upstream_error' })
  })

  test('an empty parent status followed by a standby outage stays retryable', async () => {
    vi.stubGlobal('fetch', vi.fn(async (input: string) => {
      if (input.endsWith('/thread/200')) {
        return Response.json({ thread: [{ ...focal, replying_to: { status: '100' } }] })
      }
      return new URL(input).host === 'primary.example' ? Response.json({}) : unavailable()
    }))

    await expect(convert('full')).rejects.toMatchObject({ status: 503, code: 'upstream_rate_limited' })
  })

  test('a lone standby miss for a known parent does not cache an incomplete thread', async () => {
    vi.stubEnv('CACHE_PERSIST', '0')
    const calls: string[] = []
    vi.stubGlobal('fetch', vi.fn(async (input: string) => {
      calls.push(input)
      if (input.endsWith('/status/201')) {
        return new URL(input).host === 'primary.example' ? throttled() : Response.json({ status: { ...focal, id: '201' } })
      }
      if (input.endsWith('/thread/200')) {
        return Response.json({ thread: [{ ...focal, replying_to: { status: '100' } }] })
      }
      return new URL(input).host === 'standby.example' ? miss() : Response.json({ status: parent })
    }))

    await fetchFxStatus('201')
    const request = () => convertTweet({ url, thread: 'full', replies: 'off', full: true })
    await expect(request()).rejects.toMatchObject({ status: 502, code: 'upstream_error', retryAfter: 30 })
    expect(calls.slice(2)).toEqual(['https://standby.example/2/thread/200', 'https://standby.example/2/status/100'])

    resetFxPool()
    await expect(request()).resolves.toMatchObject({ postCount: 2, body: expect.stringContaining('Parent post body') })
  })

  test('a private post is authoritative and never asks the standby', async () => {
    const fetchMock = vi.fn(async () => Response.json({ code: 404, message: 'PRIVATE_TWEET' }, { status: 404 }))
    vi.stubGlobal('fetch', fetchMock)

    await expect(convert()).rejects.toMatchObject({ code: 'private_tweet' })
    expect(fetchMock).toHaveBeenCalledTimes(1)
  })

  test('a miss on both bases still falls back to syndication, with only one backup attempt', async () => {
    const calls: string[] = []
    vi.stubGlobal('fetch', vi.fn(async (input: string) => {
      const host = new URL(input).host
      calls.push(host)
      return host === 'cdn.syndication.twimg.com' ? Response.json({}) : miss()
    }))

    await expect(convert()).rejects.toMatchObject({ status: 404, code: 'syndication_empty' })
    expect(calls).toEqual(['primary.example', 'standby.example', 'cdn.syndication.twimg.com'])
  })

  test('a healthy standby can serve reads while the primary cools, but not while it is cooling too', async () => {
    const calls: string[] = []
    vi.stubGlobal('fetch', vi.fn(async (input: string) => {
      calls.push(input)
      return new URL(input).host === 'primary.example' || input.endsWith('/201')
        ? throttled()
        : Response.json({ status: focal })
    }))

    await expect(fetchFxStatus('200')).resolves.toMatchObject(focal)
    await expect(fetchFxStatus('201')).rejects.toMatchObject({ code: 'upstream_rate_limited' })
    await expect(fetchFxStatus('202')).rejects.toMatchObject({ code: 'upstream_rate_limited' })
    expect(calls).toEqual([
      'https://primary.example/2/status/200',
      'https://standby.example/2/status/200',
      'https://standby.example/2/status/201',
    ])
  })
})
