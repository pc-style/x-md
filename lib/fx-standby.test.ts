import { afterEach, expect, test, vi } from 'vitest'

process.env.FXTWITTER_BASE_URL = 'https://primary.example,https://second.example'
process.env.FXTWITTER_BROWSE_FALLBACK = 'https://standby.example/'
const { fetchFxProfile, fetchFxProfileStatuses, fetchFxConnections, fetchFxConversationReplies, searchFxStatuses, resetFxPool } = await import('./fxtwitter.js')
const { convertTweet, markdownResponse } = await import('./converter.js')
const { fetchPosts } = await import('./tweet-fetch.js')

afterEach(() => {
  vi.useRealTimers()
  vi.unstubAllGlobals()
  resetFxPool()
})

test('a malformed base cannot prevent startup or failover to a healthy base', async () => {
  vi.resetModules()
  vi.stubEnv('FXTWITTER_BASE_URL', 'bad base,https://second.example')
  try {
    await import('./import.js')
    const fx = await import('./fxtwitter.js')
    vi.stubGlobal('fetch', async (url: string) => {
      expect(new URL(url).hostname).toBe('second.example')
      return Response.json({ user: { screen_name: 'ada' } })
    })
    await expect(fx.fetchFxProfile('ada')).resolves.toMatchObject({ screen_name: 'ada' })
  } finally {
    vi.unstubAllEnvs()
  }
})

test('an explicit suspension wins before the slower connection lookup returns stale data', async () => {
  vi.useFakeTimers()
  vi.stubGlobal('fetch', vi.fn((url: string) => new Promise<Response>(resolve => {
    if (new URL(url).host === 'primary.example') {
      setTimeout(() => resolve(Response.json({ code: 404, reason: 'suspended' }, { status: 404 })), 900)
    } else setTimeout(() => resolve(Response.json({ results: [{ id: '21' }] })), 500)
  })))
  const check = expect(fetchFxConnections('ada', 'followers')).rejects.toMatchObject({ status: 404 })
  await vi.advanceTimersByTimeAsync(1500)
  await check
})

test('a slow healthy primary never hedges to the standby', async () => {
  vi.useFakeTimers()
  vi.resetModules()
  vi.stubEnv('FXTWITTER_BASE_URL', 'https://primary.example')
  const single = await import('./fxtwitter.js')
  vi.unstubAllEnvs()
  const fetch = vi.fn(() => new Promise<Response>(resolve => {
    setTimeout(() => resolve(Response.json({ results: [] })), 1000)
  }))
  vi.stubGlobal('fetch', fetch)
  const pending = single.fetchFxConnections('ada', 'followers')
  await vi.advanceTimersByTimeAsync(1100)
  await pending
  expect(fetch).toHaveBeenCalledTimes(1)
})

test('a browse standby recovers reads without receiving search queries or bulk walks', async () => {
  const standby: string[] = []
  vi.stubGlobal('fetch', vi.fn(async (url: string) => {
    const { host, pathname } = new URL(url)
    if (host !== 'standby.example') return Response.json({ code: 404 }, { status: 404 })
    standby.push(pathname)
    if (pathname === '/2/profile/ada') return Response.json({ user: { screen_name: 'ada' } })
    return Response.json({ results: [{ id: '21', replying_to: { status: '20' } }] })
  }))
  await expect(fetchFxProfileStatuses('ada', undefined, 100, { retries: 2 })).rejects.toMatchObject({ status: 503 })
  await expect(searchFxStatuses('example', 'latest')).resolves.toMatchObject({ noTimeline: true })
  await expect(fetchFxProfile('ada')).resolves.toMatchObject({ screen_name: 'ada' })
  await expect(fetchFxProfileStatuses('ada', undefined, 100, { browse: true, retries: 2 })).resolves.toMatchObject({ results: [{ id: '21' }] })
  await expect(fetchFxConnections('ada', 'following')).resolves.toMatchObject({ results: [{ id: '21' }] })
  // Callers that do not request retry stay on the main pool.
  await expect(fetchFxConversationReplies('20')).rejects.toMatchObject({ status: 404 })
  await expect(fetchFxConversationReplies('20', 'recency', 10, undefined, true)).resolves.toMatchObject([{ id: '21' }])
  expect(standby).toEqual(['/2/profile/ada', '/2/profile/ada/statuses', '/2/profile/ada/following', '/2/conversation/20'])
})

const focalPost = { id: '20', text: 'focal post' }
const missingConversation = () => Response.json({ code: 404 }, { status: 404 })

function mockConversionFetch(respond: (host: string, signal?: AbortSignal | null) => Response | Promise<Response>) {
  const replyHosts: string[] = []
  vi.stubGlobal('fetch', vi.fn(async (url: string, init?: RequestInit) => {
    const { host, pathname } = new URL(url)
    if (pathname === '/2/thread/20') return Response.json({ thread: [focalPost] })
    expect(pathname).toBe('/2/conversation/20')
    replyHosts.push(host)
    return respond(host, init?.signal)
  }))
  return replyHosts
}

test.each([true, false])('conversion preserves reply completeness when standby succeeds: %s', async standbySucceeds => {
  const replyHosts = mockConversionFetch(host => host === 'standby.example' && standbySucceeds
    ? Response.json({ replies: [{ id: '21', text: 'standby reply', replying_to: { status: '20' } }] })
    : missingConversation())

  const result = await convertTweet({ url: 'https://x.com/ada/status/20', nocache: true })
  expect(replyHosts).toEqual(['second.example', 'standby.example'])
  expect(result.posts.map(({ id }) => id)).toEqual(standbySucceeds ? ['20', '21'] : ['20'])
  expect(result.repliesUnavailable).toBe(standbySucceeds ? undefined : true)
  expect(markdownResponse(result).headers['X-Conversion-Degraded']).toBe(standbySucceeds ? undefined : 'true')
})

test('an exhausted conversion deadline prevents dispatching to the standby', async () => {
  vi.useFakeTimers()
  const replyHosts = mockConversionFetch(() => {
    vi.setSystemTime(Date.now() + 1000)
    return missingConversation()
  })

  const result = await fetchPosts('ada', '20', 'full', 'full', 'top', { deadlineMs: 1000 })
  expect(replyHosts).toEqual(['second.example'])
  expect(result.repliesUnavailable).toBe(true)
})

test('the standby cannot extend the conversion deadline', async () => {
  vi.useFakeTimers()
  let standbySignal: AbortSignal | null | undefined
  const replyHosts = mockConversionFetch((host, signal) => {
    if (host !== 'standby.example') return missingConversation()
    standbySignal = signal
    return new Promise(() => {})
  })

  const pending = fetchPosts('ada', '20', 'full', 'full', 'top', { deadlineMs: 1000 })
  await vi.advanceTimersByTimeAsync(1000)
  expect(replyHosts).toEqual(['second.example', 'standby.example'])
  expect(standbySignal?.aborted).toBe(true)
  expect((await pending).repliesUnavailable).toBe(true)
})

test('conversion still makes one reply attempt when no standby is configured', async () => {
  vi.resetModules()
  vi.stubEnv('FXTWITTER_BROWSE_FALLBACK', '')
  try {
    const { fetchPosts } = await import('./tweet-fetch.js')
    const replyHosts = mockConversionFetch(missingConversation)
    const result = await fetchPosts('ada', '20', 'full')
    expect(replyHosts).toEqual(['second.example'])
    expect(result.repliesUnavailable).toBe(true)
  } finally {
    vi.unstubAllEnvs()
  }
})

test('an unreachable standby sits out instead of being asked on every read', async () => {
  vi.resetModules()
  vi.stubEnv('FXTWITTER_BASE_URL', 'https://primary.example')
  const single = await import('./fxtwitter.js')
  vi.unstubAllEnvs()
  const standby = vi.fn()
  vi.stubGlobal('fetch', vi.fn(async (url: string) => {
    if (new URL(url).host !== 'standby.example') return Response.json({ code: 404 }, { status: 404 })
    standby()
    throw new TypeError('connection refused')
  }))
  for (let i = 0; i < 3; i += 1) await expect(single.fetchFxConnections('ada', 'followers')).rejects.toBeDefined()
  expect(standby).toHaveBeenCalledTimes(1)
})

test('a bulk walk still reports a page that went missing after a short answer', async () => {
  const answers = () => {
    let first = true
    return vi.fn(async () => {
      if (!first) return Response.json({ code: 404 }, { status: 404 })
      first = false
      return Response.json({ results: [{ id: '21' }] })
    })
  }
  vi.stubGlobal('fetch', answers())
  await expect(fetchFxProfileStatuses('ada', 'c', 100, { retries: 2 })).rejects.toMatchObject({ code: 'partial_upstream_failure' })
  vi.stubGlobal('fetch', answers())
  await expect(fetchFxProfileStatuses('ada', 'c', 100, { browse: true, retries: 2 })).resolves.toMatchObject({ results: [{ id: '21' }] })
})

test('cooling primaries leave a first-page miss on the standby retryable on the mixed timeline', async () => {
  vi.stubGlobal('fetch', vi.fn(async (url: string) => {
    const { host, pathname } = new URL(url)
    if (host !== 'standby.example') return new Response('busy', { status: 500 })
    if (pathname.endsWith('/statuses')) return Response.json({ code: 404 }, { status: 404 })
    return Response.json({ results: [] })
  }))
  await fetchFxConnections('ada', 'followers')
  await expect(fetchFxProfileStatuses('ada', undefined, 100, { browse: true, retries: 2 })).rejects.toMatchObject({ code: 'upstream_unavailable' })
})
