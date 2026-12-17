import { afterEach, beforeEach, expect, test, vi } from 'vitest'
import { browse } from './browse.js'
import { resetMemoryCache } from './cache.js'
import { resetFxPool } from './fxtwitter.js'

const posts = Array.from({ length: 30 }, (_, i) => ({ id: String(i + 1), text: `post ${i + 1}`, author: { screen_name: 'ada' } }))
const users = Array.from({ length: 30 }, (_, i) => ({ id: String(i + 1), screen_name: `user${i + 1}` }))

beforeEach(() => {
  vi.stubEnv('CACHE_DISABLED', '0')
  vi.stubEnv('CACHE_PERSIST', '0')
  resetMemoryCache()
  resetFxPool()
})
afterEach(() => { vi.unstubAllGlobals(); vi.unstubAllEnvs(); resetMemoryCache(); resetFxPool() })

test.each(['profile', 'followers'] as const)('overlapping %s pages share pending origin work and retain distinct output', async resource => {
  let release!: () => void
  const gate = new Promise<void>(resolve => { release = resolve })
  let lists = 0
  let identities = 0
  vi.stubGlobal('fetch', vi.fn(async (input: string) => {
    const path = new URL(String(input)).pathname
    if (path === '/2/profile/ada') { identities++; await gate; return Response.json({ user: { screen_name: 'ada' } }) }
    lists++
    await gate
    return Response.json({ results: resource === 'profile' ? posts : users, cursor: { bottom: 'next' } })
  }))
  const pending = Array.from({ length: 6 }, (_, index) => browse({ resource, handle: 'ada', page: index + 1, limit: 2 }))
  try {
    await vi.waitFor(() => expect(lists).toBeGreaterThan(0))
  } finally { release() }
  const results = await Promise.all(pending)
  expect(lists).toBe(1)
  expect(identities).toBe(resource === 'profile' ? 1 : 0)
  results.forEach((result, index) => {
    expect((result.posts ?? result.users)?.map(item => item.id)).toEqual([String(index * 2 + 1), String(index * 2 + 2)])
    expect(result.nextCursor).toBe(`${resource === 'profile' ? 'profile:' : ''}@${index * 2 + 2}`)
  })
})

test('a later page fetches a new snapshot after earlier work settles', async () => {
  let requests = 0
  vi.stubGlobal('fetch', vi.fn(async () => {
    requests++
    return Response.json({ results: users.map(user => ({ ...user, name: `snapshot ${requests}` })), cursor: { bottom: 'next' } })
  }))
  const first = await browse({ resource: 'followers', handle: 'ada', page: 1, limit: 2 })
  const next = await browse({ resource: 'followers', handle: 'ada', page: 2, limit: 2 })
  expect(first.users?.[0].name).toBe('snapshot 1')
  expect(next.users?.[0].name).toBe('snapshot 2')
  expect(requests).toBe(2)
})

test('explicit bypasses do not join another request’s pending page', async () => {
  let release!: () => void
  const gate = new Promise<void>(resolve => { release = resolve })
  let requests = 0
  vi.stubGlobal('fetch', vi.fn(async () => { requests++; await gate; return Response.json({ results: users }) }))
  const pending = [browse({ resource: 'followers', handle: 'ada', limit: 2 }), browse({ resource: 'followers', handle: 'ada', limit: 2, nocache: true })]
  try { await vi.waitFor(() => expect(requests).toBe(2)) } finally { release() }
  const results = await Promise.all(pending)
  expect(results.map(result => result.cache)).toEqual(['miss', 'bypass'])
})

test('different upstream counts and relations remain separate', async () => {
  let release!: () => void
  const gate = new Promise<void>(resolve => { release = resolve })
  const paths: string[] = []
  vi.stubGlobal('fetch', vi.fn(async (input: string) => { paths.push(String(input)); await gate; return Response.json({ results: users }) }))
  const pending = Promise.all([
    browse({ resource: 'followers', handle: 'ada', limit: 2 }),
    browse({ resource: 'followers', handle: 'ada', limit: 3 }),
    browse({ resource: 'following', handle: 'ada', limit: 2 }),
  ])
  try { await vi.waitFor(() => expect(paths).toHaveLength(3)) } finally { release() }
  await pending
  expect(paths).toHaveLength(3)
  expect(paths.some(path => path.includes('/following?'))).toBe(true)
  expect(paths.some(path => path.includes('count=3'))).toBe(true)
})

test('a shared upstream failure clears pending work for a later retry', async () => {
  let release!: () => void
  const gate = new Promise<void>(resolve => { release = resolve })
  let requests = 0
  vi.stubGlobal('fetch', vi.fn(async () => {
    requests++
    await gate
    return requests === 1 ? new Response('{}', { status: 503 }) : Response.json({ results: users })
  }))
  const settled = Promise.allSettled([
    browse({ resource: 'followers', handle: 'ada', page: 1, limit: 2 }),
    browse({ resource: 'followers', handle: 'ada', page: 2, limit: 2 }),
  ])
  try { await vi.waitFor(() => expect(requests).toBe(1)) } finally { release() }
  expect((await settled).map(result => result.status)).toEqual(['rejected', 'rejected'])
  const recovered = await browse({ resource: 'followers', handle: 'ada', page: 2, limit: 2 })
  expect(recovered.users?.map(user => user.id)).toEqual(['3', '4'])
  expect(requests).toBe(2)
})

test('a terminal connection cursor ends the walk without losing the last offset block', async () => {
  const calls: (string | null)[] = []
  vi.stubGlobal('fetch', vi.fn(async (url: string) => {
    const cursor = new URL(url).searchParams.get('cursor')
    calls.push(cursor)
    if (cursor) return new Response('{}', { status: 500 })
    return Response.json({ results: users.slice(0, 3), cursor: { bottom: '0|2133349052610247434' } })
  }))
  const input = { resource: 'followers', handle: 'ada', limit: 2 }
  const first = await browse(input)
  expect(first.nextCursor).toBe('@2')
  const last = await browse({ ...input, cursor: first.nextCursor })
  expect(last.users?.map(user => user.id)).toEqual(['3'])
  expect(last.nextCursor).toBeUndefined()
  const old = await browse({ ...input, cursor: '0|2133349052610247434' })
  expect(old.users).toEqual([])
  expect(old.nextCursor).toBeUndefined()
  expect(calls).toEqual([null, null])
})

test('an extra encoding layer preserves both connection cursor precision and offset', async () => {
  const cursor = '1538928173223771384|2133349052610248652'
  const fetchMock = vi.fn(async (url: string) => new URL(url).searchParams.get('cursor') === cursor
    ? Response.json({ results: users }) : new Response('{}', { status: 500 }))
  vi.stubGlobal('fetch', fetchMock)
  const input = { resource: 'following', handle: 'ada', limit: 2 }
  const page = await browse({ ...input, cursor: encodeURIComponent(`${cursor}@12`).toLowerCase() })
  expect(page.users?.map(user => user.id)).toEqual(['13', '14'])
  expect(page.nextCursor).toBe(`${cursor}@14`)
  expect((await browse({ ...input, cursor: `${cursor}@12` })).cache).toBe('hit')
  expect(fetchMock).toHaveBeenCalledTimes(1)
})

test('disabled caching leaves overlapping origin requests independent', async () => {
  vi.stubEnv('CACHE_DISABLED', '1')
  let release!: () => void
  const gate = new Promise<void>(resolve => { release = resolve })
  const fetchMock = vi.fn(async () => { await gate; return Response.json({ results: users }) })
  vi.stubGlobal('fetch', fetchMock)
  const pending = Promise.all([
    browse({ resource: 'followers', handle: 'ada', page: 1, limit: 2 }),
    browse({ resource: 'followers', handle: 'ada', page: 2, limit: 2 }),
  ])
  try { await vi.waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(2)) } finally { release() }
  await pending
  expect(fetchMock).toHaveBeenCalledTimes(2)
})
