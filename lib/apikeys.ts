/**
 * API key store. Keys grant a higher, per-key search allowance drawn from the
 * account pool (see `xsearch.ts`). Secrets are shown once at creation and only
 * their SHA-256 hash is persisted, so a store leak cannot reveal usable keys.
 *
 * Intentionally undocumented in the public skill/API surface: keys are handed
 * out privately and managed from the admin dashboard.
 */
import { createHash, randomBytes } from 'node:crypto'
import { kv } from './kv.js'
import { redisConfig, redisPipeline } from './redis.js'

export interface ApiKeyRecord {
  id: string
  label: string
  /** Account-backed search allowance per 15 minutes. */
  limitPer15m: number
  /** Bulk imports per 15 minutes. Absent on keys minted before imports existed: they get the policy default. */
  importPer15m?: number
  disabled: boolean
  createdAt: number
  /** Stored under its own key so activity stamps never race admin edits of the record. */
  lastUsedAt?: number
  /** SHA-256 of the secret; server-side only, stripped from admin responses. */
  hash: string
}

/** Admin-facing view of a key with the secret hash removed. */
export type ApiKeyView = Omit<ApiKeyRecord, 'hash'>

const INDEX = 'apikeys:ids'
const recordKey = (id: string) => `apikey:rec:${id}`
const hashKey = (hash: string) => `apikey:hash:${hash}`
const lastUsedKey = (id: string) => `apikey:last:${id}`

/** The shape `createApiKey` mints. Anything else cannot match a stored hash, so it is refused without a store read. */
const SECRET_SHAPE = /^xmd_[0-9a-f]{48}$/

function hashSecret(raw: string): string {
  return createHash('sha256').update(raw).digest('hex')
}

export function toView(record: ApiKeyRecord): ApiKeyView {
  const { hash: _hash, ...view } = record
  return view
}

function parseRecord(raw: string | null, lastUsed: string | null): ApiKeyRecord | null {
  if (!raw) return null
  const record = JSON.parse(raw) as ApiKeyRecord
  const stamp = lastUsed ? Number(lastUsed) : NaN
  return Number.isFinite(stamp) ? { ...record, lastUsedAt: stamp } : record
}

function stripStamp(record: ApiKeyRecord): ApiKeyRecord {
  const { lastUsedAt: _stamp, ...rest } = record
  return rest as ApiKeyRecord
}

export async function createApiKey(label: string, limitPer15m: number, importPer15m?: number): Promise<{ record: ApiKeyRecord; secret: string }> {
  const id = randomBytes(6).toString('hex')
  const secret = `xmd_${randomBytes(24).toString('hex')}`
  const hash = hashSecret(secret)
  const record: ApiKeyRecord = { id, label, limitPer15m, ...(importPer15m !== undefined ? { importPer15m } : {}), disabled: false, createdAt: Date.now(), hash }
  // Record and index first, hash mapping last: a partial failure leaves a visible,
  // unusable key that the dashboard can delete, never an invisible usable one.
  await kv().set(recordKey(id), JSON.stringify(record))
  await kv().sadd(INDEX, id)
  await kv().set(hashKey(hash), id)
  return { record, secret }
}

export async function getApiKey(id: string): Promise<ApiKeyRecord | null> {
  const [raw, last] = await kv().mget([recordKey(id), lastUsedKey(id)])
  return parseRecord(raw ?? null, last ?? null)
}

/** Every key id in the index. A listing is this read plus `getApiKeys`; callers that can use the ids before the records arrive (lib/pool.ts) take the halves separately. */
export async function listApiKeyIds(): Promise<string[]> {
  return kv().smembers(INDEX)
}

/** The records behind `ids`, newest first; ids with no record are skipped. */
export async function getApiKeys(ids: readonly string[]): Promise<ApiKeyRecord[]> {
  if (ids.length === 0) return []
  const values = await kv().mget([...ids.map(recordKey), ...ids.map(lastUsedKey)])
  return ids
    .map((_, i) => parseRecord(values[i] ?? null, values[ids.length + i] ?? null))
    .filter((record): record is ApiKeyRecord => record !== null)
    .sort((a, b) => b.createdAt - a.createdAt)
}

export async function listApiKeys(): Promise<ApiKeyRecord[]> {
  return getApiKeys(await listApiKeyIds())
}

export async function updateApiKey(
  id: string,
  patch: Partial<Pick<ApiKeyRecord, 'label' | 'limitPer15m' | 'importPer15m' | 'disabled'>>,
): Promise<ApiKeyRecord | null> {
  const current = await getApiKey(id)
  if (!current) return null
  const next: ApiKeyRecord = { ...current, ...patch }
  await kv().set(recordKey(id), JSON.stringify(stripStamp(next)))
  return next
}

export async function deleteApiKey(id: string): Promise<boolean> {
  const current = await getApiKey(id)
  if (!current) return false
  await kv().del(hashKey(current.hash))
  await kv().del(recordKey(id))
  await kv().del(lastUsedKey(id))
  await kv().srem(INDEX, id)
  return true
}

const RESOLVE_KEY_LUA = `local id = redis.call('GET', KEYS[1])
if not id then return nil end
return { redis.call('GET', 'apikey:rec:' .. id), redis.call('GET', 'apikey:last:' .. id) }`

/**
 * Resolve a presented secret. Returns the record for a valid, enabled key;
 * `'invalid'` when a key was presented but is unknown or disabled; `null` when
 * no key was presented (anonymous request).
 */
export async function resolveApiKey(raw: string | undefined | null): Promise<ApiKeyRecord | 'invalid' | null> {
  if (!raw) return null
  // The token is attacker-chosen and its request skips the CDN, so a malformed
  // one must not cost a billed store command.
  if (!SECRET_SHAPE.test(raw)) return 'invalid'
  const hk = hashKey(hashSecret(raw))
  const config = redisConfig()
  if (config) {
    const [reply] = await redisPipeline<[string | null, string | null] | null>(config, [['EVAL', RESOLVE_KEY_LUA, 1, hk]], 3000)
    if (reply?.error) throw new Error(reply.error)
    const pair = reply?.result
    if (!Array.isArray(pair)) return 'invalid'
    const record = parseRecord(pair[0] ?? null, pair[1] ?? null)
    if (!record || record.disabled) return 'invalid'
    return record
  }
  const id = await kv().get(hk)
  if (!id) return 'invalid'
  const record = await getApiKey(id)
  if (!record || record.disabled) return 'invalid'
  return record
}

/** Re-stamp at most this often; idle detection works in minutes, so seconds of slack are fine. */
const TOUCH_INTERVAL_MS = 30_000

/**
 * Best-effort last-used stamp. Writes only the stamp key, so it can never
 * overwrite a concurrent admin edit (disable, limit change) of the record.
 */
export async function touchApiKey(record: ApiKeyRecord, now = Date.now()): Promise<void> {
  if (record.lastUsedAt && now - record.lastUsedAt < TOUCH_INTERVAL_MS) return
  try {
    await kv().set(lastUsedKey(record.id), String(now))
  } catch {
    // non-critical
  }
}

/** A key's bulk-import allowance per 15 minutes; keys minted before imports existed use the policy default. */
export function importAllowance(record: Pick<ApiKeyRecord, 'importPer15m'>, fallback: number): number {
  return record.importPer15m ?? fallback
}
