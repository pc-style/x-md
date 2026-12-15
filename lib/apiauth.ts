/**
 * Resolve who is calling a browse endpoint, shared by the Vercel function and
 * the Vite dev middleware so both behave identically.
 *
 * Only `Authorization: Bearer` is accepted. Vercel's CDN never caches requests
 * that carry an Authorization header, so keyed responses (and the status header
 * describing them) can never be served from cache to another caller.
 */
import { waitUntil } from '@vercel/functions'
import { importAllowance, resolveApiKey, touchApiKey, type ApiKeyRecord } from './apikeys.js'
import { IMPORT_KEY } from './quotas.js'
import type { QuotaCaller } from './ratelimit-headers.js'
import { apiKeyRequired, presentedApiKey } from './http.js'
import { clientIp } from './ratelimit.js'
import type { SearchCaller } from './xsearch.js'

export type ApiKeyStatus = 'valid' | 'anonymous' | 'invalid' | 'unverified'

export interface ResolvedCaller {
  caller: SearchCaller
  status: ApiKeyStatus
  record?: ApiKeyRecord
  ip: string
}

/**
 * Identify the caller. A key that cannot be verified because the store is down
 * degrades to a public caller (`unverified`) instead of failing the request,
 * matching the fail-open posture of the rest of the request path.
 */
export async function resolveCaller(headers: Record<string, string | string[] | undefined>): Promise<ResolvedCaller> {
  const ip = clientIp(headers)
  const presented = presentedApiKey(headers)
  if (!presented) return { caller: { kind: 'public', ip }, status: 'anonymous', ip }
  let resolved: Awaited<ReturnType<typeof resolveApiKey>>
  try {
    resolved = await resolveApiKey(presented)
  } catch (error) {
    console.warn(`[apiauth] key store unavailable, treating caller as public: ${String(error).slice(0, 120)}`)
    return { caller: { kind: 'public', ip }, status: 'unverified', ip }
  }
  if (resolved === 'invalid' || resolved === null) return { caller: { kind: 'public', ip }, status: 'invalid', ip }
  // Deferred via waitUntil so the activity stamp lands without adding a serial
  // Redis round trip to every keyed request's critical path.
  waitUntil(touchApiKey(resolved))
  return { caller: { kind: 'key', id: resolved.id, limit: resolved.limitPer15m }, status: 'valid', record: resolved, ip }
}

/** Response headers describing the key outcome. Keyed responses are also marked private. */
export function callerHeaders(resolved: ResolvedCaller): Record<string, string> {
  const headers: Record<string, string> = { 'X-Api-Key-Status': resolved.status }
  if (resolved.status === 'valid') {
    headers['Cache-Control'] = 'private, no-store'
    // Vercel's CDN reads its own header before Cache-Control, so a keyed answer must override it too.
    headers['Vercel-CDN-Cache-Control'] = 'no-store'
  }
  return headers
}

/** The problem detail to answer with when private mode rejects `resolved`, or nothing when the caller may proceed. */
export function keyRequirementFailure(resolved: ResolvedCaller): string | undefined {
  if (!apiKeyRequired() || resolved.status === 'valid') return undefined
  if (resolved.status === 'unverified') return 'The key store is unavailable and this deployment requires an API key. Retry shortly.'
  return 'This deployment requires an API key: send `Authorization: Bearer <key>`.'
}

/** Who a request is metered against: a verified key with its own allowances, or the client IP. */
export function quotaCaller(resolved: ResolvedCaller): QuotaCaller {
  if (resolved.caller.kind !== 'key') return { ip: resolved.ip }
  const importLimit = resolved.record ? importAllowance(resolved.record, IMPORT_KEY.quota) : IMPORT_KEY.quota
  return { ip: resolved.ip, key: { id: resolved.caller.id, limit: resolved.caller.limit, importLimit } }
}
