import type { FetchSource } from './tweet-fetch.js'

const FALLBACK_CONVERSION_TTL_SECONDS = 60

export function defaultCacheTtlSeconds(): number {
  const seconds = Number.parseInt(process.env.CACHE_TTL_SECONDS ?? '3600', 10)
  return Number.isFinite(seconds) && seconds > 0 ? seconds : 3600
}

export function fallbackConversionTtlSeconds(source: FetchSource): number | undefined {
  return source === 'fxtwitter' ? undefined : Math.min(FALLBACK_CONVERSION_TTL_SECONDS, defaultCacheTtlSeconds())
}

export function fallbackConversionCdnHeader(source: FetchSource): string | undefined {
  const seconds = fallbackConversionTtlSeconds(source)
  return seconds === undefined ? undefined : `public, s-maxage=${seconds}`
}
