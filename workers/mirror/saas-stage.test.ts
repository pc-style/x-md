import { expect, test } from 'vitest'
import { stage, target, probes, fallbackOrigin, vercelTarget } from './saas-stage.mjs'

function fixture() {
  const data = new Map<string, unknown>([
    ['', { name: 'pcstyle.dev', status: 'active' }],
    ['/custom_hostnames?per_page=100', []],
    ['/custom_hostnames/fallback_origin', null],
    [`/dns_records?name=${fallbackOrigin}`, []],
    [`/dns_records?name=${target}`, []],
    ['/workers/routes', [{ pattern: 'install.pcstyle.dev/*', script: 'other' }]],
  ])
  const writes: unknown[] = []
  const run = () => stage(async ({ path, method, body }: { path: string; method: string; body: object }) => {
    const key = path.replace(/^\/zones\/test/, '')
    if (method !== 'GET') {
      writes.push(body)
      return { success: true, result: { ...body, status: 'pending' } }
    }
    return { success: data.has(key), result: data.get(key) }
  }, 'test')
  return { data, writes, run }
}

test('does not take over a shared fallback or publish records before activation', async () => {
  const { data, writes, run } = fixture()
  data.set('/custom_hostnames/fallback_origin', { origin: 'other.pcstyle.dev', status: 'active' })
  await expect(run()).rejects.toThrow('Existing fallback')
  expect(writes).toEqual([])
  data.set('/custom_hostnames/fallback_origin', null)
  expect(await run()).toEqual({ ready: false, waiting: 'fallback' })
  expect(writes).toEqual([
    { name: target, type: 'AAAA', content: '100::', proxied: true },
    { name: fallbackOrigin, type: 'CNAME', content: vercelTarget, proxied: true },
    { origin: fallbackOrigin },
  ])
})

test('requires both hostname and TLS validation and routes only staging to the mirror', async () => {
  const { data, writes, run } = fixture()
  data.set('/custom_hostnames/fallback_origin', { origin: fallbackOrigin, status: 'active' })
  data.set(`/dns_records?name=${fallbackOrigin}`, [{ type: 'CNAME', content: vercelTarget, proxied: true }])
  data.set(`/dns_records?name=${target}`, [{ type: 'AAAA', content: '100::', proxied: true }])
  const hosts = probes.map(({ hostname }: { hostname: string }, i: number) => ({
    hostname, status: i ? 'pending' : 'active', ssl: { status: i ? 'active' : 'pending' },
  }))
  data.set('/custom_hostnames?per_page=100', hosts)
  expect((await run()).ready).toBe(false)
  expect(writes).toEqual([])
  hosts[0].ssl.status = hosts[1].status = 'active'
  expect((await run()).ready).toBe(true)
  expect(writes).toEqual([
    { pattern: 'xmd-stage-cname.mdfromx.com/*', script: 'x-md-mirror' },
    { pattern: 'xmd-stage-alias.mdfromx.com/*', script: 'x-md-mirror' },
  ])
  data.set('/workers/routes', [...writes])
  writes.length = 0
  expect((await run()).ready).toBe(true)
  expect(writes).toEqual([])
})
