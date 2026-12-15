// Staging only. Use the existing Cloudflare API connection's request function.
// Re-run after activation or DNS validation. Never replace a shared fallback.
export const target = 'xmd-edge.pcstyle.dev'
export const fallbackOrigin = 'xmd-vercel.pcstyle.dev'
export const vercelTarget = '993491669210cff0.vercel-dns-017.com'
export const probes = [
  { hostname: 'xmd-stage-cname.mdfromx.com', type: 'CNAME' },
  { hostname: 'xmd-stage-alias.mdfromx.com', type: 'ALIAS' },
]

export async function stage(request, zoneId) {
  async function call(path, method = 'GET', body) {
    const response = await request({ path: `/zones/${zoneId}${path}`, method, body })
    if (!response.success) throw new Error(`${method} ${path} failed`)
    return response.result
  }
  const zone = await call('')
  if (zone.name !== 'pcstyle.dev' || zone.status !== 'active') throw new Error('Wrong SaaS zone')
  const hosts = await call('/custom_hostnames?per_page=100')
  if (hosts.some(h => !probes.some(p => p.hostname === h.hostname))) throw new Error('Shared SaaS zone')
  const fallback = await call('/custom_hostnames/fallback_origin')
  if (fallback?.origin && fallback.origin !== fallbackOrigin) throw new Error('Existing fallback')
  const origins = await call(`/dns_records?name=${fallbackOrigin}`)
  if (origins.some(r => r.type !== 'CNAME' || r.content !== vercelTarget || !r.proxied)) throw new Error('Origin occupied')
  const records = await call(`/dns_records?name=${target}`)
  if (records.some(r => r.type !== 'AAAA' || r.content !== '100::' || !r.proxied)) throw new Error('Target occupied')
  const routes = await call('/workers/routes')
  for (const { hostname } of probes) {
    if (routes.some(r => r.pattern === `${hostname}/*` && r.script !== 'x-md-mirror')) throw new Error('Route occupied')
  }
  if (!records.length) await call('/dns_records', 'POST', { name: target, type: 'AAAA', content: '100::', proxied: true })
  if (!origins.length) await call('/dns_records', 'POST', { name: fallbackOrigin, type: 'CNAME', content: vercelTarget, proxied: true })
  if (!fallback?.origin) await call('/custom_hostnames/fallback_origin', 'PUT', { origin: fallbackOrigin })
  if (fallback?.status !== 'active') return { ready: false, waiting: 'fallback' }

  const pending = []
  for (const { hostname } of probes) {
    const host = hosts.find(h => h.hostname === hostname) ?? await call('/custom_hostnames', 'POST', {
      hostname, ssl: { method: 'txt', type: 'dv' },
    })
    if (host.status !== 'active' || host.ssl?.status !== 'active') {
      pending.push(hostname)
      continue
    }
    const pattern = `${hostname}/*`
    if (!routes.some(r => r.pattern === pattern)) await call('/workers/routes', 'POST', { pattern, script: 'x-md-mirror' })
  }
  // Only publish the two Vercel test records after both certificates are active.
  return pending.length ? { ready: false, pending } : { ready: true, dns: probes.map(p => ({ ...p, value: target })) }
}
