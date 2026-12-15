import { afterEach, expect, test, vi } from 'vitest'

process.env.FXTWITTER_BASE_URL = 'https://primary.example'
process.env.FXTWITTER_BROWSE_FALLBACK = 'https://standby.example/'
const { fetchFxProfileStatuses, fetchFxConnections, fetchFxConversationReplies, searchFxStatuses, resetFxPool } = await import('./fxtwitter.js')

afterEach(() => {
  vi.unstubAllGlobals()
  resetFxPool()
})

test('a browse standby recovers reads without receiving search queries or bulk walks', async () => {
  const standby: string[] = []
  vi.stubGlobal('fetch', vi.fn(async (url: string) => {
    const { host, pathname } = new URL(url)
    if (host === 'primary.example') return Response.json({ code: 404 }, { status: 404 })
    standby.push(pathname)
    return Response.json({ results: [{ id: '21', replying_to: { status: '20' } }] })
  }))
  await expect(fetchFxProfileStatuses('ada', undefined, 100, { retries: 2 })).rejects.toMatchObject({ status: 503 })
  await expect(searchFxStatuses('example', 'latest')).resolves.toMatchObject({ noTimeline: true })
  await expect(fetchFxProfileStatuses('ada', undefined, 100, { browse: true, retries: 1 })).resolves.toMatchObject({ results: [{ id: '21' }] })
  await expect(fetchFxConnections('ada', 'following')).resolves.toMatchObject({ results: [{ id: '21' }] })
  await expect(fetchFxConversationReplies('20')).resolves.toMatchObject([{ id: '21' }])
  expect(standby).toEqual(['/2/profile/ada/statuses', '/2/profile/ada/following', '/2/conversation/20'])
})
