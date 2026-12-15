// Read-only client rehearsal. Pin only the TCP destination, never Host or TLS identity.
import { strict as assert } from 'node:assert'
import { get } from 'node:https'
import { isIPv4 } from 'node:net'
import { createHash } from 'node:crypto'

const origins = process.argv.slice(2)
assert(origins.length && origins.every(isIPv4), 'Pass the verified Vercel origin IPv4 addresses')
const admin = process.env.X_MD_ADMIN_TOKEN
const client = process.env.MONID_MDFROMX_API_KEY
assert(admin && client, 'Set X_MD_ADMIN_TOKEN and MONID_MDFROMX_API_KEY in the environment')

function read(ip, path, key, status) {
  const hostname = 'mdfromx.com'
  return new Promise((resolve, reject) => {
    get({ hostname, path, agent: false, signal: AbortSignal.timeout(15000),
      ...(ip && { family: 4, lookup: (_, __, answer) => answer(null, ip, 4) }),
      headers: { accept: path.startsWith('/api/admin/') ? 'application/json' : 'text/markdown',
        ...(key && { authorization: `Bearer ${key}` }) },
    }, res => {
      const chunks = []
      res.on('error', reject)
      res.on('data', chunk => chunks.push(chunk))
      res.on('end', () => resolve({ code: res.statusCode, headers: res.headers, body: Buffer.concat(chunks) }))
    }).on('error', reject)
  }).then(({ code, headers, body }) => {
    assert.equal(code, status, `${hostname} ${path}: expected ${status}, got ${code}`)
    if (ip) {
      assert(headers['x-vercel-id'] && !headers['x-xmd-mirror'], 'Wrong fallback origin')
    } else assert.equal(headers['x-xmd-backend'], 'cloudflare')
    if (key === client) assert.equal(headers['x-api-key-status'], 'valid')
    return body
  })
}

async function check(ip) {
  const start = performance.now()
  const path = '/jack/status/20'
  const [post, keyed, config] = await Promise.all([
    read(ip, path, null, 200), read(ip, path, client, 200),
    read(ip, '/api/admin/keys', admin, 200), read(ip, '/api/admin/keys', 'invalid', 401),
    read(ip, path, 'invalid', 401),
  ])
  for (const body of [post, keyed]) assert(body.includes('just setting up my twttr'), 'Unexpected Markdown')
  const keys = JSON.parse(config).keys.map(({ lastUsedAt, ...rest }) => rest).sort((a, b) => a.id.localeCompare(b.id))
  assert(keys.length > 0, 'Missing key records')
  console.log(ip ?? 'production', '5 checks passed in', Math.round(performance.now() - start), 'ms')
  // Live reply rankings can differ between caches. Compare the key inventory independently.
  return createHash('sha256').update(JSON.stringify(keys)).digest('hex')
}

const before = await check(origins[0])
assert.equal(await check(null), before, 'Production key configuration differs')
for (const ip of origins) assert.equal(await check(ip), before, 'Fallback key configuration differs')
