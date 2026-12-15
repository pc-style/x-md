import type { FetchResult } from './tweet-fetch.js'
import type { CacheStatus } from './cache.js'

type Conversion = Pick<FetchResult, 'source' | 'repliesUnavailable'>
const REPLIES_UNAVAILABLE_TTL_SECONDS = 30
const FALLBACK_CONVERSION_TTL_SECONDS = 60

export function defaultCacheTtlSeconds(): number {
  const seconds = Number.parseInt(process.env.CACHE_TTL_SECONDS ?? '3600', 10)
  return Number.isFinite(seconds) && seconds > 0 ? seconds : 3600
}

export function fallbackConversionTtlSeconds({ source, repliesUnavailable }: Conversion): number | undefined {
  if (repliesUnavailable) return Math.min(REPLIES_UNAVAILABLE_TTL_SECONDS, defaultCacheTtlSeconds())
  return source === 'fxtwitter' ? undefined : Math.min(FALLBACK_CONVERSION_TTL_SECONDS, defaultCacheTtlSeconds())
}

export function fallbackConversionCdnHeader(result: Conversion & { cache: CacheStatus }): string | undefined {
  // A late request for another format must not restart the reply retry window.
  if (result.repliesUnavailable && result.cache === 'hit') return 'no-store'
  const seconds = fallbackConversionTtlSeconds(result)
  return seconds === undefined ? undefined : `public, s-maxage=${seconds}`
}
