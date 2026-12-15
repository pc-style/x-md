import { expect, test } from 'vitest'
import { rollback } from './rollback-saas.mjs'

function fixture() {
  const route = { id: 'one', pattern: 'fast.mdfromx.com/*', script: 'x-md-production' }
  const data: Record<string, unknown> = {
    '/custom_hostnames/fallback_origin': { origin: 'xmd-vercel.pcstyle.dev', status: 'active' },
    '/dns_records?name=xmd-vercel.pcstyle.dev': [{ type: 'CNAME', content: '993491669210cff0.vercel-dns-017.com', proxied: true }],
    '/custom_hostnames?hostname=fast.mdfromx.com': [{ hostname: 'fast.mdfromx.com', status: 'active', ssl: { status: 'active' } }],
    '/workers/routes': [route, { id: 'two', pattern: 'mdfromx.com/*', script: 'x-md-production' }],
    '/workers/routes/one': route,
  }
  const writes: unknown[] = []
  const request = async (path: string, body?: object) => {
    if (body) {
      writes.push([path, body])
      data[path] = { id: 'one', ...body }
      data['/workers/routes'] = [data[path]]
    }
    return data[path]
  }
  return { data, request, writes }
}

test('only unassigns the selected Worker, once, after explicit apply', async () => {
  const { request, writes } = fixture()
  await rollback(request, 'fast.mdfromx.com')
  expect(writes).toEqual([])
  await rollback(request, 'fast.mdfromx.com', true)
  await rollback(request, 'fast.mdfromx.com', true)
  expect(writes).toEqual([['/workers/routes/one', { pattern: 'fast.mdfromx.com/*' }]])
})

test('a scheme-specific route must not keep serving the Worker after rollback', async () => {
  const { request, data, writes } = fixture()
  data['/workers/routes'] = [data['/workers/routes/one'], { pattern: 'https://fast.mdfromx.com/api/*', script: 'x-md-production' }]
  await expect(rollback(request, 'fast.mdfromx.com', true)).rejects.toThrow('route precedence')
  expect(writes).toEqual([])
})

test.each([
  ['/custom_hostnames/fallback_origin', { origin: 'xmd-edge.pcstyle.dev', status: 'active' }],
  ['/dns_records?name=xmd-vercel.pcstyle.dev', [{ type: 'AAAA', content: '100::', proxied: true }]],
  ['/workers/routes/one', { pattern: 'fast.mdfromx.com/*', script: 'another-worker' }],
] as const)('refuses unsafe rollback when %s changes', async (path, replacement) => {
  const { request, data, writes } = fixture()
  data[path] = replacement
  await expect(rollback(request, 'fast.mdfromx.com', true)).rejects.toThrow()
  expect(writes).toEqual([])
})
