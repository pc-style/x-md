// Keep Cloudflare DNS and TLS working for clients with cached addresses.
// Removing the script assignment sends this hostname to the SaaS fallback.
import assert from 'node:assert/strict'
import { pathToFileURL } from 'node:url'
import { fallbackOrigin, probes, vercelTarget } from './saas-stage.mjs'

export async function rollback(request, host, apply = false) {
  const staging = probes.some(p => p.hostname === host)
  assert(staging || ['mdfromx.com', 'fast.mdfromx.com'].includes(host), 'Unknown hostname')
  const script = staging ? 'x-md-mirror' : 'x-md-production'
  const pattern = `${host}/*`
  const fallback = await request('/custom_hostnames/fallback_origin')
  assert(fallback.origin === fallbackOrigin && fallback.status === 'active', 'Fallback unavailable')
  const records = await request(`/dns_records?name=${fallbackOrigin}`)
  assert(records.length === 1 && records[0].proxied && records[0].type === 'CNAME' &&
    records[0].content === vercelTarget, 'Unexpected Vercel origin')
  const [custom] = await request(`/custom_hostnames?hostname=${host}`)
  assert(custom?.hostname === host && !custom.custom_origin_server && custom.status === 'active' &&
    custom.ssl?.status === 'active', 'Check hostname, origin and certificate')
  const routes = await request('/workers/routes')
  const route = routes.find(r => r.pattern === pattern)
  assert(route && !routes.some(r => r !== route && r.pattern.replace(/^https?:\/\//i, '').toLowerCase().startsWith(`${host}/`)), 'Check route precedence')
  if (!route.script) return 'Already assigned to fallback'
  assert.equal(route.script, script, 'Unexpected Worker')
  if (!apply) return `Dry run: ${pattern} from ${script} to ${fallbackOrigin}`
  const path = `/workers/routes/${route.id}`
  const current = await request(path)
  assert(current.pattern === pattern && current.script === script, 'Route changed')
  await request(path, { pattern })
  const updated = await request(path)
  assert(updated.pattern === pattern && !updated.script, 'Check route state before retrying')
  return 'Route updated. Verify Vercel responses from each region before restoring DNS.'
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const [host, mode] = process.argv.slice(2)
  assert(!mode || mode === '--apply', 'Use <hostname> [--apply]')
  const { CLOUDFLARE_API_TOKEN: token, CLOUDFLARE_ZONE_ID: zone } = process.env
  assert(token && /^[a-f0-9]{32}$/.test(zone ?? ''), 'Supply the pcstyle.dev zone ID and API token')
  const request = async (path, body) => {
    const response = await fetch(`https://api.cloudflare.com/client/v4/zones/${zone}${path}`, {
      method: body ? 'PUT' : 'GET', redirect: 'error', signal: AbortSignal.timeout(15000),
      headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
      body: JSON.stringify(body),
    })
    const reply = await response.json()
    assert(response.ok && reply.success, `Cloudflare ${response.status} at ${path}`)
    return reply.result
  }
  assert.equal((await request('')).name, 'pcstyle.dev')
  console.log(await rollback(request, host, mode === '--apply'))
}
