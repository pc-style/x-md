import { kv } from './kv.js'
import { rateLimit, windowClock } from './ratelimit.js'
import { redisConfig, redisPipeline } from './redis.js'
import { deliverServerEvents, serverEvent } from './server-events.js'

// Only this deployment shares credentials between FxEmbed and direct search.
// The public standby is independent and must remain available during a hold.
export const ACCOUNT_BASE = 'https://xmd-fx.pcstyle.workers.dev'
type Source = 'fx' | 'search'
type Failure = 'suspended' | 'auth' | 'unavailable' | 'throttled'
const prefix = 'xmd:account-pool:v1'
const hold = `${prefix}:hold`
let nextEmergencyAlert = 0

export async function poolHeld(): Promise<boolean> {
  if (pendingHold || preview()) return true
  const state = await kv().get(hold)
  return redisConfig() ? state !== 'reviewed' : process.env.VERCEL_ENV === 'production' || Boolean(state)
}

function preview() {
  return process.env.VERCEL_ENV !== 'production' && (process.env.XMD_WORKER === '1' || process.env.VERCEL_ENV === 'preview')
}

export async function alertPool(source: Source, reason: Failure | 'burst' | 'import_pressure') {
  if (process.env.VERCEL_ENV !== 'production') return
  const once = await rateLimit(`${prefix}:alert:${source}:${reason}`, 1, reason === 'suspended' ? 60 : 900, true)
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
  if (delivered && reason === 'suspended' && config) {
    // A late acknowledgement must never overwrite manual clearance.
    const ack = `if redis.call('GET', KEYS[1]) == ARGV[1] then redis.call('SET', KEYS[1], 'suspended') end return 0`
    await redisPipeline(config, [['EVAL', ack, 1, hold, `pending:${source}`]]).catch(() => console.warn('[pool] alert acknowledgement failed'))
  }
}

// If the shared write fails, do not resume dispatch from this isolate just
// because Redis recovered. Retry publishing the hold on the next admission.
let pendingHold: Source | undefined

export async function reportPoolFailure(source: Source, reason: Failure, retryAfter = 60) {
  try {
    if (reason === 'suspended') {
      // No expiry: an operator must review the pool before reopening either path.
      pendingHold = source
      await kv().set(hold, `pending:${source}`)
      pendingHold = undefined
    } else {
      if (reason === 'unavailable' || reason === 'auth') {
        const failures = await rateLimit(`${prefix}:${source}:${reason}`, 2, 30, true)
        if (failures.allowed) {
          if (reason === 'auth') await alertPool(source, reason)
          return
        }
      }
      await kv().setDeadline(`${prefix}:${source}:pause`, Date.now() + Math.max(60, retryAfter) * 1000)
    }
  } catch {
    console.error('[pool] could not persist protection state')
  }
  await alertPool(source, reason)
}

// Check the breaker and reserve a slot atomically. Never spend a slot while
// paused, or wait on a second Redis round trip before each upstream fetch.
// The incident pool starts closed even on an empty store. Only an operator
// may set the hold to 'reviewed' after reviewing both providers.
const ADMIT = `
local state = redis.call('GET', KEYS[1])
if state == 'pending:fx' then return -2 end
if state == 'pending:search' then return -3 end
if state ~= 'reviewed' or redis.call('EXISTS', KEYS[2]) > 0 then return 0 end
if KEYS[4] then
  local bulk = redis.call('INCR', KEYS[4])
  if bulk == 1 then redis.call('EXPIRE', KEYS[4], 20) end
  if bulk > tonumber(ARGV[2]) then return -1 end
end
local count = redis.call('INCR', KEYS[3])
if count == 1 then redis.call('EXPIRE', KEYS[3], 20) end
if count > tonumber(ARGV[1]) then return -1 end
return 1`

// Normal load was ~13 calls/10s. Imports, pagination, hedges and retries
// share this ceiling with interactive requests across both deployments.
const MAX_DISPATCHES = 40
const MAX_BULK = 20

export async function admitPoolRequest(source: Source, bulk = false, wait?: (ms: number) => Promise<void>): Promise<boolean> {
  if (preview()) return false
  const keys = [hold, `${prefix}:${source}:pause`]
  const config = redisConfig()
  const clock = windowClock(10)
  const exhausted = async () => {
    if (bulk && wait) {
      await wait(Math.max(0, (clock.bucket + 1) * 10_000 - Date.now()))
      return admitPoolRequest(source, true)
    }
    if (!bulk) await alertPool(source, 'burst')
    return false
  }
  try {
    if (pendingHold) {
      await reportPoolFailure(pendingHold, 'suspended')
      return false
    }
    if (config) {
      const { bucket } = clock
      keys.push(`${prefix}:dispatch:${bucket}`)
      if (bulk) keys.push(`${prefix}:bulk:${bucket}`)
      const [result] = await redisPipeline<number>(config, [['EVAL', ADMIT, keys.length, ...keys, MAX_DISPATCHES, MAX_BULK]])
      if (result?.error || result?.result === undefined) throw new Error('Pool guard unavailable')
      if (result.result === -2 || result.result === -3) await alertPool(result.result === -2 ? 'fx' : 'search', 'suspended')
      if (result.result === -1) return exhausted()
      return result.result === 1
    }
    if (process.env.VERCEL_ENV === 'production') return false
    if ((await kv().mget(keys)).some(Boolean)) return false
    if (bulk && !(await rateLimit(`${prefix}:bulk`, MAX_BULK, 10, true)).allowed) return exhausted()
    const budget = await rateLimit(`${prefix}:dispatch`, MAX_DISPATCHES, 10, true)
    return budget.allowed || exhausted()
  } catch {
    console.error('[pool] health unavailable, blocking dispatch')
    return false
  }
}
