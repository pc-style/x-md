import { trackCache } from './server-events.js'
import { redisConfig, redisPipeline } from './redis.js'
import { createHash } from 'node:crypto'
import { mkdir, readFile, writeFile } from 'node:fs/promises'
import path from 'node:path'
import { defaultCacheTtlSeconds } from './cache-policy.js'
import { deflateRawSync, inflateRawSync } from 'node:zlib'

export type CacheStatus = 'hit' | 'miss' | 'bypass'

interface CacheEnvelope<T> {
  value: T
  expiresAt: number
  storedAt: number
  retainUntil?: number
}

const COMPRESS_PREFIX = 'z1:'
const COMPRESS_MIN_BYTES = 512

function encodeEnvelope<T>(entry: CacheEnvelope<T>): string {
  const raw = JSON.stringify(entry)
  if (raw.length < COMPRESS_MIN_BYTES) return raw
  const compressed = deflateRawSync(Buffer.from(raw, 'utf8')).toString('base64')
  const encoded = `${COMPRESS_PREFIX}${compressed}`
  return encoded.length < raw.length ? encoded : raw
}

function decodeEnvelope<T>(raw: string): CacheEnvelope<T> | undefined {
  const json = raw.startsWith(COMPRESS_PREFIX)
    ? inflateRawSync(Buffer.from(raw.slice(COMPRESS_PREFIX.length), 'base64')).toString('utf8')
    : raw
  return parseEnvelope<T>(json)
}

const memory = new Map<string, CacheEnvelope<unknown>>()
const MAX_MEMORY_ENTRIES = 500
const lookups = new Map<string, Promise<unknown>>()
const fills = new Map<string, Promise<unknown>>()

/** Share only pending work; settled misses and failures must be retried. */
async function singleFlight<T>(pending: Map<string, Promise<unknown>>, key: string, fn: (release: () => void) => Promise<T>): Promise<T> {
  const existing = pending.get(key)
  if (existing) return existing as Promise<T>
  // Keep unique-key bursts bounded without evicting work other callers await.
  if (pending.size >= MAX_MEMORY_ENTRIES) return fn(() => {})
  let operation: Promise<T> | undefined
  const release = () => {
    if (operation && pending.get(key) === operation) pending.delete(key)
  }
  operation = fn(release)
  pending.set(key, operation)
  try {
    return await operation
  } finally {
    release()
  }
}

function ttlMs(): number {
  return defaultCacheTtlSeconds() * 1000
}

function cacheDisabled(): boolean {
  return process.env.CACHE_DISABLED === '1' || process.env.CACHE_DISABLED === 'true'
}

function diskCacheEnabled(): boolean {
  if (process.env.VERCEL) return false
  if (process.env.CACHE_PERSIST === '0' || process.env.CACHE_PERSIST === 'false') return false
  return true
}

function cacheDir(): string {
  return process.env.CACHE_DIR ?? path.join(process.cwd(), '.cache', 'conversions')
}

function hashKey(key: string): string {
  return createHash('sha256').update(key).digest('hex')
}

function touchMemory<T>(key: string, entry: CacheEnvelope<T>): void {
  memory.delete(key)
  memory.set(key, entry)
}

function pruneMemory(): void {
  while (memory.size > MAX_MEMORY_ENTRIES) {
    const oldest = memory.keys().next().value
    if (oldest === undefined) break
    memory.delete(oldest)
  }
}

function readEnvelope<T>(entry: CacheEnvelope<T> | undefined): T | undefined {
  if (!entry) return undefined
  if (Date.now() >= entry.expiresAt) return undefined
  return entry.value
}

function readMemory<T>(key: string): { value: T; status: 'hit' } | undefined {
  const entry = memory.get(key) as CacheEnvelope<T> | undefined
  const value = readEnvelope(entry)
  if (entry && value !== undefined) {
    touchMemory(key, entry)
    return { value, status: 'hit' }
  }
  if (!entry?.retainUntil || entry.retainUntil <= Date.now()) memory.delete(key)
  return undefined
}

/**
 * `JSON.parse` only proves the bytes were JSON. A durable entry can predate a
 * shape change or be written by something else, and a non-numeric `expiresAt`
 * would read as unexpired forever, so reject anything that is not an envelope.
 */
function parseEnvelope<T>(raw: string): CacheEnvelope<T> | undefined {
  const parsed: unknown = JSON.parse(raw)
  if (!parsed || typeof parsed !== 'object') return undefined
  const entry = parsed as Partial<CacheEnvelope<T>>
  if (!('value' in entry)) return undefined
  if (!isTimestamp(entry.storedAt) || !isTimestamp(entry.expiresAt)) return undefined
  return entry as CacheEnvelope<T>
}

function isTimestamp(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value)
}

async function readDisk<T>(key: string): Promise<CacheEnvelope<T> | undefined> {
  if (!diskCacheEnabled()) return undefined
  try {
    const file = path.join(cacheDir(), `${hashKey(key)}.json`)
    const raw = await readFile(file, 'utf8')
    return parseEnvelope<T>(raw)
  } catch {
    return undefined
  }
}

async function writeDisk<T>(key: string, entry: CacheEnvelope<T>): Promise<void> {
  if (!diskCacheEnabled()) return
  try {
    const dir = cacheDir()
    await mkdir(dir, { recursive: true })
    const file = path.join(dir, `${hashKey(key)}.json`)
    await writeFile(file, JSON.stringify(entry), 'utf8')
  } catch {
    // Best-effort disk cache for local dev.
  }
}

/**
 * Shared cross-instance layer over the same Upstash/Vercel KV Redis the rate
 * limiter uses. Serverless instances do not share the in-process `memory` map,
 * so without this every isolated instance repeats upstream work on a cold key.
 * Best-effort: a store failure leaves the request to fall through to the origin.
 */
function sharedKey(key: string): string {
  return `cache:${hashKey(key)}`
}

async function readShared<T>(key: string): Promise<CacheEnvelope<T> | undefined> {
  const config = redisConfig()
  if (!config) return undefined
  try {
    const data = await redisPipeline<string | null>(config, [['GET', sharedKey(key)]], 3000)
    if (data[0]?.error) throw new Error(data[0].error)
    const raw = data[0]?.result
    if (!raw) return undefined
    return decodeEnvelope<T>(raw)
  } catch (error) {
    console.warn(`[cache] shared read failed: ${String(error).slice(0, 120)}`)
    return undefined
  }
}

async function readSharedMany<T>(keys: readonly string[]): Promise<Array<CacheEnvelope<T> | undefined>> {
  const config = redisConfig()
  if (!config || keys.length === 0) return keys.map(() => undefined)
  if (keys.length === 1) return [await readShared<T>(keys[0]!)]
  try {
    const data = await redisPipeline<Array<string | null>>(config, [['MGET', ...keys.map(sharedKey)]], 3000)
    if (data[0]?.error) throw new Error(data[0].error)
    const raws = data[0]?.result ?? []
    return keys.map((_, i) => {
      const raw = raws[i]
      if (!raw) return undefined
      try { return decodeEnvelope<T>(raw) } catch { return undefined }
    })
  } catch (error) {
    console.warn(`[cache] shared read failed: ${String(error).slice(0, 120)}`)
    return keys.map(() => undefined)
  }
}

async function writeShared<T>(key: string, entry: CacheEnvelope<T>, ttl: number): Promise<void> {
  const config = redisConfig()
  if (!config) return
  const seconds = Math.max(1, Math.ceil(ttl / 1000))
  try {
    const data = await redisPipeline(config, [['SET', sharedKey(key), encodeEnvelope(entry), 'EX', seconds]], 3000)
    if (data[0]?.error) throw new Error(data[0].error)
  } catch (error) {
    console.warn(`[cache] shared write failed: ${String(error).slice(0, 120)}`)
  }
}

/** Test hook: drop the in-process hot layer to simulate a fresh runtime instance. */
export function resetMemoryCache(): void {
  memory.clear()
  lookups.clear()
  fills.clear()
}

export function buildCacheKey(parts: Record<string, string | number>): string {
  return Object.entries(parts)
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([k, v]) => `${k}=${v}`)
    .join('&')
}

interface SnapshotFallback<T> {
  key: string
  derive: (full: T) => T | undefined
}

export async function getCached<T>(key: string, fallback?: SnapshotFallback<T>): Promise<{ value: T; status: CacheStatus } | undefined> {
  const mem = readMemory<T>(key)
  if (mem) return mem

  if (fallback) {
    const hot = readMemory<T>(fallback.key)
    const value = hot && fallback.derive(hot.value)
    if (value !== undefined) return { value, status: 'hit' }
  }
  const lookupKey = fallback ? JSON.stringify([key, fallback.key]) : key
  return singleFlight(lookups, lookupKey, async () => {
    const [shared, full] = fallback ? await readSharedMany<T>([key, fallback.key]) : [await readShared<T>(key)]
    const fromShared = readEnvelope(shared)
    if (fromShared !== undefined && shared) {
      touchMemory(key, shared)
      pruneMemory()
      return { value: fromShared, status: 'hit' as const }
    }

    if (fallback) {
      const entry = readEnvelope(full) !== undefined ? full : await readDisk<T>(fallback.key)
      if (entry && readEnvelope(entry) !== undefined) {
        touchMemory(fallback.key, entry)
        pruneMemory()
        const value = fallback.derive(entry.value)
        if (value !== undefined) return { value, status: 'hit' as const }
      }
    }
    const disk = await readDisk<T>(key)
    const fromDisk = readEnvelope(disk)
    if (fromDisk !== undefined && disk) {
      touchMemory(key, disk)
      pruneMemory()
      return { value: fromDisk, status: 'hit' as const }
    }

    // Keep the expired copy from this lookup so an outage needs no second Redis read.
    const now = Date.now()
    const retained = [shared, disk]
      .filter((entry): entry is CacheEnvelope<T> => !!entry && isTimestamp(entry.retainUntil) && entry.retainUntil > now)
      .sort((a, b) => b.storedAt - a.storedAt)[0]
    if (retained && retained.storedAt > (memory.get(key)?.storedAt ?? -1)) {
      touchMemory(key, retained)
      pruneMemory()
    }
    return undefined
  })
}

/** Only for an origin outage. Never extend freshness or republish an expired entry. */
export function getStale<T>(key: string): { value: T; storedAt: number } | undefined {
  if (cacheDisabled()) return undefined
  const entry = memory.get(key) as CacheEnvelope<T> | undefined
  const now = Date.now()
  if (entry && isTimestamp(entry.retainUntil) && entry.expiresAt <= now && now < entry.retainUntil) {
    return { value: entry.value, storedAt: entry.storedAt }
  }
}

/** `fetchedAt` dates the value from when its fill began, so stale copies report and age from the upstream read. */
export async function setCached<T>(key: string, value: T, ttl = ttlMs(), retainMs = 0, fetchedAt = Date.now()): Promise<void> {
  const now = Date.now()
  const retainUntil = fetchedAt + retainMs
  const entry: CacheEnvelope<T> = {
    value,
    storedAt: fetchedAt,
    expiresAt: now + ttl,
    retainUntil: retainUntil > now + ttl ? retainUntil : undefined,
  }

  touchMemory(key, entry)
  pruneMemory()
  // Both durable writes are best-effort; run them together so a miss does not
  // pay for the Redis round trip and the disk write back to back.
  await Promise.all([writeShared(key, entry, Math.max(ttl, retainMs)), writeDisk(key, entry)])
}

export interface WithCacheOptions<T = unknown> {
  /** Read a broader snapshot in the same round trip without renewing its age. */
  fallback?: SnapshotFallback<T>
  /**
   * Settles once the caller may be answered: served, charged deeper, or sent
   * to the origin. The lookup runs while it is pending, since a lookup commits
   * nothing, and a rejection is propagated untouched before any of those.
   */
  admission?: Promise<unknown>
  /**
   * Takes over the durable write after a miss, so the caller is answered as
   * soon as hot memory holds the value. Without it the write is awaited.
   */
  defer?: (write: Promise<void>) => void
  /** Serve a stored entry without waiting on `admission`; only a miss is gated. */
  ungatedHits?: boolean
  /** Total lifetime including time available only through getStale, decided per value. */
  retainFor?: (value: unknown) => number | undefined
}

/**
 * `ttlFor` lets a caller shorten the TTL based on the produced value, e.g. a
 * degraded fallback result that should be re-checked soon.
 * `flightKey` scopes pending origin work when the loader performs per-caller
 * admission. Stored entries and their durable lookups still use the shared key.
 */
export async function withCache<T>(
  key: string,
  nocache: boolean,
  fn: () => Promise<T>,
  ttlFor?: (value: T) => number | undefined,
  flightKey?: string,
  options: WithCacheOptions<T> = {},
): Promise<{ value: T; status: CacheStatus }> {
  const { admission, defer, ungatedHits } = options
  if (nocache || cacheDisabled()) {
    if (admission) await admission
    return { value: await fn(), status: 'bypass' }
  }

  const hot = readMemory<T>(key)
  if (hot) {
    if (admission && !ungatedHits) await admission
    trackCache(true)
    return hot
  }

  const fillKey = JSON.stringify([key, flightKey ?? null])
  const pending = fills.get(fillKey)
  if (pending) {
    if (admission) await admission
    trackCache(false)
    return { value: await pending as T, status: 'miss' }
  }

  let hit = await getCached<T>(key, options.fallback)
  if (admission && !(ungatedHits && hit)) {
    await admission
    // Another caller's fill may have landed while the verdict was pending.
    hit ??= readMemory<T>(key)
  }
  trackCache(Boolean(hit))
  if (hit) return hit

  const value = await singleFlight(fills, fillKey, async (release) => {
    const fetchedAt = Date.now()
    const value = await fn()
    const ttl = ttlFor?.(value) ?? ttlMs()
    if (ttl === 0) return value
    const write = setCached(key, value, ttl, options.retainFor?.(value), fetchedAt)
    // setCached publishes hot memory synchronously. New callers must read its
    // expiry instead of joining this value while a slow durable write finishes.
    release()
    if (defer) defer(write)
    else await write
    return value
  })
  return { value, status: 'miss' }
}

export function cacheControlHeader(): string {
  return 'public, max-age=0, must-revalidate'
}

export function vercelCacheControlHeader(ttlSeconds?: number): string {
  if (ttlSeconds === undefined) {
    return `public, s-maxage=${defaultCacheTtlSeconds()}, stale-while-revalidate=86400`
  }
  return `public, s-maxage=${ttlSeconds}, stale-while-revalidate=${ttlSeconds * 4}`
}
