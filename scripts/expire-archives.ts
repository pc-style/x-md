/**
 * bun scripts/expire-archives.ts [--apply]
 *
 * One-off backfill for archives written before they expired. Gives every
 * `hist:{handle}:*` key without an expiry the one an import would have left:
 * `ARCHIVE_TTL_SECONDS` after the index's `updated_at` (the last import that
 * changed the archive; an import answered from the archive alone leaves it
 * unchanged), or from now when the index is missing. Archives idle for longer
 * than that are deleted at once. `NX` sets the expiry only on a key that still
 * has none when the command runs, so an import that renews an archive while
 * this runs keeps its renewal (needs Redis 7 or later). Without `--apply` it
 * only reports.
 * Uses the same `KV_REST_API_*` or `UPSTASH_REDIS_REST_*` pair as the app.
 */
import { ARCHIVE_TTL_SECONDS } from '../lib/history.js'
import { redisConfig, redisPipeline, type RedisCommand } from '../lib/redis.js'

const apply = process.argv.includes('--apply')
const config = redisConfig()
if (!config) throw new Error('Set KV_REST_API_URL and KV_REST_API_TOKEN (or the UPSTASH_REDIS_REST_* pair).')
async function run<T>(commands: RedisCommand[]) {
  const replies = await redisPipeline<T>(config!, commands, 30_000)
  const failed = replies.find((reply) => reply.error)
  if (failed) throw new Error(`${commands[replies.indexOf(failed)][0]} failed: ${failed.error}`)
  return replies
}

// Keys without an expiry, grouped by handle. SCAN can return a key twice.
const handles = new Map<string, Set<string>>()
let cursor = '0'
do {
  const [scan] = await run<[string, string[]]>([['SCAN', cursor, 'MATCH', 'hist:*', 'COUNT', 1000]])
  const [next, keys] = scan.result!
  cursor = next
  if (!keys.length) continue
  const ttls = await run<number>(keys.map((key) => ['TTL', key]))
  keys.forEach((key, i) => {
    if (ttls[i].result !== -1) return
    const handle = key.slice('hist:'.length, key.lastIndexOf(':'))
    handles.set(handle, (handles.get(handle) ?? new Set()).add(key))
  })
} while (cursor !== '0')

const now = Date.now()
const archives = [...handles]
const updated: (string | null | undefined)[] = []
for (let i = 0; i < archives.length; i += 500) {
  const replies = await run<string | null>(archives.slice(i, i + 500).map(([handle]) => ['HGET', `hist:${handle}:index`, 'updated_at']))
  updated.push(...replies.map((reply) => reply.result))
}
let deleted = 0
const commands: RedisCommand[] = []
for (const [i, [, keys]] of archives.entries()) {
  const last = Date.parse(updated[i] ?? '') || now
  const at = Math.floor((last + ARCHIVE_TTL_SECONDS * 1000) / 1000)
  if (at * 1000 <= now) deleted += 1
  // EXPIREAT in the past deletes the key.
  for (const key of keys) commands.push(['EXPIREAT', key, at, 'NX'])
}

console.log(`${handles.size} archives without an expiry: ${deleted} idle past ${ARCHIVE_TTL_SECONDS / 86_400} days (deleted now), ${handles.size - deleted} expire later.`)
if (!apply) {
  console.log('Dry run. Pass --apply to set the expiries.')
} else {
  let set = 0
  for (let i = 0; i < commands.length; i += 500) {
    const replies = await run(commands.slice(i, i + 500))
    set += replies.filter((reply) => reply.result === 1).length
  }
  console.log(`Set ${set} of ${commands.length} expiries.${set < commands.length ? ' Imports renewed the rest meanwhile.' : ''}`)
}
