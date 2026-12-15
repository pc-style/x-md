// Run from each probe region. No credentials, redirects or production cache bypass.
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { resolveCname, resolve4 } from 'node:dns/promises'
import { setTimeout as wait } from 'node:timers/promises'
import { probes, target } from './saas-stage.mjs'

const [cname, alias] = probes.map(p => p.hostname)
const hosts = ['mdfromx.com', 'x-md-mirror.pcstyle.workers.dev']
const baseline = process.argv[2] === '--baseline'
if (!baseline) {
  assert.deepEqual(await resolveCname(cname), [target])
  assert((await resolve4(alias)).length > 0)
  hosts.push(cname, alias)
}

async function sample(host) {
  const start = performance.now()
  const r = await fetch(`https://${host}/jack/status/20?thread=off`, {
    headers: { accept: 'text/markdown' }, redirect: 'error', signal: AbortSignal.timeout(10000),
  })
  const ms = Math.round(performance.now() - start)
  const body = await r.text()
  const h = r.headers
  assert.equal(r.status, 200, `${host}: ${r.status}`)
  assert(h.get('content-type')?.startsWith('text/markdown') && body.includes('just setting up my twttr'), host)
  if (host === 'mdfromx.com') {
    assert(h.get('x-xmd-backend') === 'cloudflare' && !h.has('x-xmd-mirror'), host)
  } else {
    assert(h.has('cf-ray') && h.get('x-xmd-mirror') === 'cloudflare' && !h.has('x-vercel-id'), host)
  }
  return {
    ms, hash: createHash('sha256').update(body).digest('hex'),
    hit: (h.get('x-xmd-edge') ?? h.get('x-vercel-cache')) === 'HIT',
    pop: h.get('cf-ray')?.split('-').pop() ?? h.get('x-vercel-id')?.split('::')[0],
  }
}

const rows = hosts.map(() => [])
const prime = await Promise.all(hosts.map(sample))
assert(prime.every(v => v.hash === prime[0].hash), 'Warmup Markdown mismatch')
await wait(1800)
for (let batch = 0; batch < 60; batch++) {
  await Promise.all(hosts.map(async (host, i) => {
    const group = await Promise.all(Array.from({ length: 5 }, () => sample(host)))
    assert(group.every(v => v.hash === prime[0].hash), `${host}: Markdown changed`)
    rows[i].push(...group)
  }))
  if (batch < 59) await wait(1100)
}
for (const [i, row] of rows.entries()) {
  const times = row.map(v => v.ms).sort((a, b) => a - b)
  const q = p => times[Math.ceil(p * times.length) - 1]
  console.log(JSON.stringify({ host: hosts[i], pop: [...new Set(row.map(v => v.pop))],
    matched: row.length, hits: row.filter(v => v.hit).length, p50: q(.5), p95: q(.95), p99: q(.99) }))
}
