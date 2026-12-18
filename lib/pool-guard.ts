import { randomUUID } from 'node:crypto'
import { kv } from './kv.js'
import { rateLimit, windowClock } from './ratelimit.js'
import { redisConfig, redisPipeline } from './redis.js'
import { deliverServerEvents, serverEvent } from './server-events.js'

// Only this deployment shares credentials between FxEmbed and direct search.
// The public standby is independent and must remain available during a hold.
export const ACCOUNT_BASE = 'https://xmd-fx.pcstyle.workers.dev'
const accountHost = new URL(ACCOUNT_BASE).hostname
export function isAccountBase(base: string) {
  try {
    return new URL(base).hostname.replace(/\.$/, '') === accountHost
  } catch {
    // Leave invalid entries to the normal fetch failure and failover path.
    return false
  }
}

type Source = 'fx' | 'search'
type Failure = 'suspended' | 'auth' | 'unavailable' | 'throttled'
const prefix = 'xmd:account-pool:v1'
const hold = `${prefix}:hold`
const outstanding = `${prefix}:outstanding`
let nextEmergencyAlert = 0
let pendingSuspension: string | undefined

export async function poolHeld(): Promise<boolean> {
  if (preview()) return true
  try {
    if (redisConfig()) return (await checkPoolHealth()) !== 'reviewed'
    if (pendingSuspension) return true
    return process.env.VERCEL_ENV === 'production' || Boolean(await kv().get(hold))
  } catch { return true }
}

function preview() {
  return process.env.VERCEL_ENV !== 'production' && (process.env.XMD_WORKER === '1' || process.env.VERCEL_ENV === 'preview')
}

export async function alertPool(source: Source, reason: Failure | 'burst' | 'import_pressure' | 'unconfirmed', incident?: string) {
  if (process.env.VERCEL_ENV !== 'production') return
  const once = await rateLimit(`${prefix}:alert:${incident ?? `${source}:${reason}`}`, 1, incident ? 60 : 900, true)
  if (!once.allowed) {
    if (!once.degraded || reason !== 'suspended' || Date.now() < nextEmergencyAlert) return
    nextEmergencyAlert = Date.now() + 900_000
  }
  // Send immediately through the existing error-tracking channel, even if a
  // standby succeeds. No provider payload, account, handle or URL is included.
  const type = `AccountPool_${reason}`
  const value = `Account pool protection: ${source} ${reason}`
  const delivered = await deliverServerEvents([serverEvent('$exception', {
    $exception_type: type, $exception_message: value,
    $exception_list: [{ type, value }],
  })])
  const config = redisConfig()
  if (delivered && incident && config) {
    // A late acknowledgement must never overwrite manual clearance.
    const ack = `if redis.call('GET', KEYS[1]) == ARGV[1] then redis.call('SET', KEYS[1], 'suspended') end return 0`
    await redisPipeline(config, [['EVAL', ack, 1, hold, incident]]).catch(() => console.warn('[pool] alert acknowledgement failed'))
  }
}

export async function reportPoolFailure(source: Source, reason: Exclude<Failure, 'suspended'>, retryAfter = 60) {
  try {
    if (reason === 'unavailable' || reason === 'auth') {
      const failures = await rateLimit(`${prefix}:${source}:${reason}`, 2, 30, true)
      if (failures.allowed) {
        if (reason === 'auth') await alertPool(source, reason)
        return
      }
    }
    await kv().setDeadline(`${prefix}:${source}:pause`, Date.now() + Math.max(60, retryAfter) * 1000)
  } catch {
    console.error('[pool] could not persist protection state')
  }
  await alertPool(source, reason)
}

// Journal before dispatch. A lost completion (including a lost suspension
// write) must outlive the reporting isolate. Never expire unanswered entries.
// Allow the 12s provider timeout plus time for admission and completion I/O.
const HEALTH = `
local state = redis.call('GET', KEYS[1])
if state ~= 'reviewed' then return state or 'closed' end
local overdue = redis.call('ZRANGEBYSCORE', KEYS[2], '-inf', ARGV[1], 'LIMIT', 0, 1)
if overdue[1] then
  state = 'unconfirmed:' .. overdue[1]
  redis.call('SET', KEYS[1], state)
  return state
end`

async function notifyPending(state: string) {
  const [reason, source, id] = state.split(':')
  if (id && (source === 'fx' || source === 'search') && (reason === 'suspended' || reason === 'unconfirmed')) {
    await alertPool(source, reason, state)
  }
}

// The production timer retries even if every request is cached or no
// credential remains eligible for search.
export async function checkPoolHealth() {
  const config = redisConfig()
  if (!config || preview()) return 'closed'
  if (pendingSuspension) {
    await finishPoolRequest(pendingSuspension, true)
    if (pendingSuspension) return 'closed'
  }
  const [reply] = await redisPipeline<string>(config, [['EVAL', `${HEALTH} return state`, 2, hold, outstanding, Date.now()]])
  if (reply?.error || !reply?.result) throw new Error('Pool health unavailable')
  await notifyPending(reply.result)
  return reply.result
}

// Only the owner of a still-outstanding dispatch can close the pool. Manual
// clearance drains the old tickets atomically, fencing off late responses.
const FINISH = `
if ARGV[2] == 'suspended' and redis.call('ZSCORE', KEYS[2], ARGV[1]) and redis.call('GET', KEYS[1]) == 'reviewed' then
  redis.call('SET', KEYS[1], 'suspended:' .. ARGV[1])
  return 1
end
redis.call('ZREM', KEYS[2], ARGV[1])
return 0`

export async function finishPoolRequest(ticket: string, suspended = false) {
  const config = redisConfig()
  if (!config) {
    if (suspended) await kv().set(hold, 'suspended')
    return
  }
  if (suspended) pendingSuspension = ticket
  // Completion is idempotent. Retry a transient failure before relying on
  // the shared watchdog, which requires manual review even for a lost success.
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      const [reply] = await redisPipeline<number>(config, [['EVAL', FINISH, 2, hold, outstanding, ticket, suspended ? 'suspended' : 'done']])
      if (reply?.error || typeof reply?.result !== 'number') throw new Error('Pool completion unavailable')
      if (pendingSuspension === ticket) pendingSuspension = undefined
      if (reply.result === 0) return
      break
    } catch {
      if (attempt) console.error('[pool] could not confirm dispatch')
    }
  }
  if (suspended) await notifyPending(`suspended:${ticket}`)
}

const ADMIT = `${HEALTH}
if redis.call('EXISTS', KEYS[3]) > 0 then return 0 end
if KEYS[5] then
  local bulk = redis.call('INCR', KEYS[5])
  if bulk == 1 then redis.call('EXPIRE', KEYS[5], 20) end
  if bulk > tonumber(ARGV[2]) then return -1 end
end
local count = redis.call('INCR', KEYS[4])
if count == 1 then redis.call('EXPIRE', KEYS[4], 20) end
if count > tonumber(ARGV[3]) then return -1 end
redis.call('ZADD', KEYS[2], tonumber(ARGV[1]) + 20000, ARGV[4])
return 1`

// Normal load was ~13 calls/10s. Imports, pagination, hedges and retries
// share this ceiling with interactive requests across both deployments.
const MAX_DISPATCHES = 40
const MAX_BULK = 20

export async function admitPoolRequest(source: Source, bulk = false, wait?: (ms: number) => Promise<void>): Promise<string | false> {
  if (preview()) return false
  const pause = `${prefix}:${source}:pause`
  const ticket = `${source}:${randomUUID()}`
  const config = redisConfig()
  const clock = windowClock(10)
  const exhausted = async (): Promise<string | false> => {
    if (bulk && wait) {
      await wait(Math.max(0, (clock.bucket + 1) * 10_000 - Date.now()))
      return admitPoolRequest(source, true)
    }
    if (!bulk) await alertPool(source, 'burst')
    return false
  }
  try {
    if (pendingSuspension) {
      await finishPoolRequest(pendingSuspension, true)
      if (pendingSuspension) return false
    }
    if (config) {
      const { bucket } = clock
      const keys = [hold, outstanding, pause, `${prefix}:dispatch:${bucket}`]
      if (bulk) keys.push(`${prefix}:bulk:${bucket}`)
      const [result] = await redisPipeline<number | string>(config, [['EVAL', ADMIT, keys.length, ...keys, Date.now(), MAX_BULK, MAX_DISPATCHES, ticket]])
      if (result?.error || result?.result === undefined) throw new Error('Pool guard unavailable')
      if (typeof result.result === 'string') await notifyPending(result.result)
      if (result.result === -1) return exhausted()
      return result.result === 1 && ticket
    }
    if (process.env.VERCEL_ENV === 'production') return false
    if ((await kv().mget([hold, pause])).some(Boolean)) return false
    if (bulk && !(await rateLimit(`${prefix}:bulk`, MAX_BULK, 10, true)).allowed) return exhausted()
    const budget = await rateLimit(`${prefix}:dispatch`, MAX_DISPATCHES, 10, true)
    return budget.allowed ? ticket : exhausted()
  } catch {
    console.error('[pool] health unavailable, blocking dispatch')
    return false
  }
}
