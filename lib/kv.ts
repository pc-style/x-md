/**
 * Small general-purpose key/value + set store for durable app state (API keys).
 *
 * Backed by the shared Upstash/Vercel KV Redis REST client (`redis.ts`) when
 * configured; falls back to an in-process store otherwise (fine for local dev,
 * lost on restart). Kept separate from `ratelimit.ts`, which only needs
 * INCR/EXPIRE counters.
 */
import { redisConfig, redisConfigured, redisPipeline, type RedisCommand, type RedisConfig } from './redis.js'

export interface Kv {
  get(key: string): Promise<string | null>
  mget(keys: string[]): Promise<(string | null)[]>
  set(key: string, value: string): Promise<void>
  /** Store `deadline` (epoch ms) unless a later one is already stored; it expires at itself. */
  setDeadline(key: string, deadline: number): Promise<void>
  del(key: string): Promise<void>
  sadd(key: string, member: string): Promise<void>
  srem(key: string, member: string): Promise<void>
  smembers(key: string): Promise<string[]>
}

function redisKv(config: RedisConfig): Kv {
  async function command<T>(args: RedisCommand): Promise<T> {
    const data = await redisPipeline<T>(config, [args], 3000)
    if (data[0]?.error) throw new Error(data[0].error)
    return data[0]?.result as T
  }
  return {
    async get(key) {
      return (await command<string | null>(['GET', key])) ?? null
    },
    async mget(keys) {
      if (keys.length === 0) return []
      return ((await command<(string | null)[]>(['MGET', ...keys])) ?? []).map((v) => v ?? null)
    },
    async set(key, value) {
      await command(['SET', key, value])
    },
    async setDeadline(key, deadline) {
      const ttl = Math.ceil(deadline - Date.now())
      if (ttl <= 0) return
      // Atomic maximum: a late write of an older deadline must not shorten a newer one.
      await command(['EVAL', "if tonumber(redis.call('GET', KEYS[1]) or '0') < tonumber(ARGV[1]) then redis.call('SET', KEYS[1], ARGV[1], 'PX', ARGV[2]) end return 0", 1, key, deadline, ttl])
    },
    async del(key) {
      await command(['DEL', key])
    },
    async sadd(key, member) {
      await command(['SADD', key, member])
    },
    async srem(key, member) {
      await command(['SREM', key, member])
    },
    async smembers(key) {
      return (await command<string[]>(['SMEMBERS', key])) ?? []
    },
  }
}

function memoryKv(): Kv {
  const strings = new Map<string, { value: string; expires: number }>()
  const sets = new Map<string, Set<string>>()
  function read(key: string) {
    const entry = strings.get(key)
    if (entry && entry.expires > Date.now()) return entry.value
    strings.delete(key)
    return null
  }
  return {
    async get(key) {
      return read(key)
    },
    async mget(keys) {
      return keys.map(read)
    },
    async set(key, value) {
      strings.set(key, { value, expires: Infinity })
    },
    async setDeadline(key, deadline) {
      if (Number(read(key) ?? 0) < deadline) strings.set(key, { value: String(deadline), expires: deadline })
    },
    async del(key) {
      strings.delete(key)
      sets.delete(key)
    },
    async sadd(key, member) {
      const set = sets.get(key) ?? new Set<string>()
      set.add(member)
      sets.set(key, set)
    },
    async srem(key, member) {
      sets.get(key)?.delete(member)
    },
    async smembers(key) {
      return [...(sets.get(key) ?? [])]
    },
  }
}

let cached: Kv | undefined

export function kv(): Kv {
  if (cached) return cached
  const config = redisConfig()
  cached = config ? redisKv(config) : memoryKv()
  return cached
}

/** Whether a shared (durable, cross-instance) store is configured. */
export function kvDurable(): boolean {
  return redisConfigured()
}

/** Test hook: drop the cached client so env changes take effect. */
export function resetKv(): void {
  cached = undefined
}
