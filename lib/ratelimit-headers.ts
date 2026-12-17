import { trackRateLimit } from './server-events.js'
/**
 * Rate-limit response headers, and the per-request bookkeeping that fills them in.
 *
 * Two forms go out together. `RateLimit-Policy` and `RateLimit` are the RFC 9651
 * structured fields specified by draft-ietf-httpapi-ratelimit-headers-11;
 * `RateLimit-Limit` / `-Remaining` / `-Reset` are the pre-standard triple that
 * the draft records as existing practice and that most clients still read.
 *
 * The quotas themselves are enforced deep in the request path (lib/browse.ts,
 * lib/xsearch.ts) long after the handler has decided what to send, so a handler
 * cannot learn its caller's position by watching them go by. `chargeRequestQuota`
 * therefore charges the front-door counter and *peeks* the deeper ones — no
 * charge, one extra round-trip — purely so the response can describe them.
 *
 * Enforcement never reads any of this back: every admission decision is a
 * `rateLimit()` call against the shared counter. A stale or absent header can
 * mislead a client's self-pacing, never x.md's own throttling.
 */
import type { HeaderWriter } from './http.js'
import {
  ACCOUNT_IP,
  ACCOUNT_KEY_NAME,
  API_IP,
  SEARCH_IP,
  SEARCH_KEY,
  accountIpKey,
  accountKeyKey,
  accountKeyPolicy,
  apiIpKey,
  IMPORT_IP,
  IMPORT_IP_DAY,
  IMPORT_KEY,
  importKeyPolicy,
  importIpDayKey,
  importIpKey,
  importKeyKey,
  searchIpKey,
  searchKeyKey,
  type QuotaPolicy,
} from './quotas.js'
import { peekRateLimits, rateLimit, refundRateLimit, windowClock } from './ratelimit.js'

/** A policy plus this caller's position in it: the `"name";r=<remaining>;t=<reset>` item of `RateLimit`. */
export interface QuotaState extends QuotaPolicy {
  /** `r`: units left in the current window. */
  remaining: number
  /** `t`: seconds until this policy's window resets. */
  resetSec: number
}

/** Which deeper allowances a route can spend on top of the front door. */
export type QuotaScope = 'read' | 'search' | 'import'

export interface QuotaCaller {
  ip: string
  /** Present only for a verified API key; anonymous callers are limited by IP. */
  key?: { id: string; limit: number; importLimit?: number }
}

export interface RequestQuota {
  /** False when the front-door allowance is spent; the handler answers 429. */
  allowed: boolean
  /** Seconds until the front-door window resets, for `Retry-After`. */
  retryAfter: number
  /** Every policy to advertise, front door first. */
  states: QuotaState[]
  /** A counter could not be read, so the reported state is the fail-open assumption. */
  degraded: boolean
  /** The front-door window charged, so a refund cannot land in the next one. Absent when nothing was counted. */
  bucket?: number
}

const nonNegative = (value: number): number => (Number.isFinite(value) ? Math.max(0, Math.floor(value)) : 0)

/** RFC 9651 sf-string: printable ASCII only, with `\` and `"` escaped. */
function sfString(value: string): string {
  return `"${value.replace(/[^\x20-\x7e]/g, '').replace(/(["\\])/g, '\\$1')}"`
}

/** `"name";q=<quota>;w=<window>` items, comma separated. */
export function policyField(policies: readonly QuotaPolicy[]): string {
  return policies.map((p) => `${sfString(p.name)};q=${nonNegative(p.quota)};w=${nonNegative(p.windowSec)}`).join(', ')
}

/** `"name";r=<remaining>;t=<reset>` items, comma separated. */
export function stateField(states: readonly QuotaState[]): string {
  return states.map((s) => `${sfString(s.name)};r=${nonNegative(s.remaining)};t=${nonNegative(s.resetSec)}`).join(', ')
}

/**
 * The policy a single-value client should pace against: the one closest to
 * exhaustion, tie-broken by the sooner reset. The compatibility triple can only
 * describe one policy, so it describes this one.
 */
export function tightestState(states: readonly QuotaState[]): QuotaState | undefined {
  return states.reduce<QuotaState | undefined>((best, state) => {
    if (!best) return state
    if (state.remaining !== best.remaining) return state.remaining < best.remaining ? state : best
    return state.resetSec < best.resetSec ? state : best
  }, undefined)
}

/** The full header set for a measured request. Empty when there is nothing to advertise. */
export function rateLimitHeaders(states: readonly QuotaState[]): Record<string, string> {
  const tightest = tightestState(states)
  if (!tightest) return {}
  return {
    'RateLimit-Policy': policyField(states),
    RateLimit: stateField(states),
    'RateLimit-Limit': String(nonNegative(tightest.quota)),
    'RateLimit-Remaining': String(nonNegative(tightest.remaining)),
    'RateLimit-Reset': String(nonNegative(tightest.resetSec)),
  }
}

/** Advertise the policies without claiming a state, for responses that were never charged. */
export function setRateLimitPolicy(res: HeaderWriter, policies: readonly QuotaPolicy[]): void {
  if (policies.length === 0) return
  res.setHeader('RateLimit-Policy', policyField(policies))
}

/** Policy, structured state, and the compatibility triple. */
export function setRateLimitHeaders(res: HeaderWriter, states: readonly QuotaState[]): void {
  for (const [name, value] of Object.entries(rateLimitHeaders(states))) res.setHeader(name, value)
}

/** RFC 9110 delta-seconds companion for 429 and 503. Never `0`: that reads as "retry now". */
export function setRetryAfter(res: HeaderWriter, seconds: number): void {
  res.setHeader('Retry-After', String(Math.max(1, nonNegative(seconds))))
}

/**
 * Keep a rejection out of every shared cache.
 *
 * `RateLimit` state is per client IP and no `Vary` value can express that, so a
 * CDN that stores one caller's `r=0` would replay it to callers who still have
 * quota — a throttle a client would honour for the life of the entry. Successful
 * responses stay cacheable (a cache hit never reaches a counter, so it is free,
 * and its replayed state is stale rather than harmful — the draft tells clients
 * to ignore RateLimit fields on any response with a positive `Age`). An
 * exhausted state gets no such benefit of the doubt.
 */
export function setUncacheable(res: HeaderWriter): void {
  res.setHeader('Cache-Control', 'no-store')
  res.setHeader('Vercel-CDN-Cache-Control', 'no-store')
}

function importPolicies(caller: QuotaCaller) {
  return caller.key ? [importKeyPolicy(caller.key.importLimit ?? IMPORT_KEY.quota)] : [IMPORT_IP, IMPORT_IP_DAY]
}

/** The policies that apply to `scope` for `caller`, front door first. */
export function quotaPolicies(scope: QuotaScope, caller: QuotaCaller): QuotaPolicy[] {
  const policies: QuotaPolicy[] = [API_IP]
  if (scope === 'import') policies.push(...importPolicies(caller))
  if (scope !== 'search' && scope !== 'import') return policies
  policies.push(caller.key ? SEARCH_KEY : SEARCH_IP)
  policies.push(caller.key ? accountKeyPolicy(caller.key.limit) : ACCOUNT_IP)
  return policies
}

/** The counter a peeked policy reads. Must match the key its charge site uses. */
function counterFor(policy: QuotaPolicy, caller: QuotaCaller): string {
  switch (policy.name) {
    case SEARCH_KEY.name:
      return searchKeyKey(caller.key?.id ?? 'unknown')
    case SEARCH_IP.name:
      return searchIpKey(caller.ip)
    case IMPORT_KEY.name:
      return importKeyKey(caller.key?.id ?? 'unknown')
    case IMPORT_IP.name:
      return importIpKey(caller.ip)
    case IMPORT_IP_DAY.name:
      return importIpDayKey(caller.ip)
    case ACCOUNT_KEY_NAME:
      return accountKeyKey(caller.key?.id ?? 'unknown')
    default:
      return accountIpKey(caller.ip)
  }
}

/**
 * Charge one front-door hit and read the deeper counters. A store outage
 * degrades to "allowed, full quota" — the same fail-open posture as the rest of
 * the request path — so the headers stay present and stay honest about the
 * throttling actually in effect, which during an outage is none.
 *
 * The charge and the peek touch different keys, so they go to the store
 * together: this runs in front of every API request, and a serialised second
 * round-trip would add its full latency to each one. A read-only route has no
 * deeper policies, and `peekRateLimits([])` answers without a round-trip at all.
 */
export async function chargeRequestQuota(scope: QuotaScope, caller: QuotaCaller): Promise<RequestQuota> {
  const [front = API_IP, ...deeper] = quotaPolicies(scope, caller)
  const [verdict, counts] = await Promise.all([
    rateLimit(apiIpKey(caller.ip), API_IP.quota, API_IP.windowSec),
    peekRateLimits(deeper.map((policy) => ({ key: counterFor(policy, caller), windowSec: policy.windowSec }))).catch((error: unknown) => {
      console.warn(`[ratelimit-headers] counter peek failed, reporting full quota: ${String(error).slice(0, 120)}`)
      return undefined
    }),
  ])
  const states: QuotaState[] = [{ ...front, remaining: verdict.remaining, resetSec: verdict.retryAfter }, ...deeperStates(deeper, counts)]
  return { allowed: verdict.allowed, retryAfter: verdict.retryAfter, states, degraded: verdict.degraded || counts === undefined, bucket: verdict.degraded ? undefined : verdict.bucket }
}

function deeperStates(deeper: readonly QuotaPolicy[], counts: readonly number[] | undefined): QuotaState[] {
  return deeper.map((policy, index) => ({
    ...policy,
    remaining: Math.max(0, policy.quota - (counts?.[index] ?? 0)),
    resetSec: windowClock(policy.windowSec).remainingSec,
  }))
}

/**
 * Re-read the deeper counters once the request has spent them. The peek in
 * `chargeRequestQuota` runs before the search layer charges, so without this an
 * uncached search reports the quota it had one request ago, and a client pacing
 * on `r` sends one request per window that is bound to be refused. A failed
 * read keeps the earlier report.
 */
export async function settleRequestQuota(quota: RequestQuota, scope: QuotaScope, caller: QuotaCaller): Promise<RequestQuota> {
  const [, ...deeper] = quotaPolicies(scope, caller)
  if (deeper.length === 0 || quota.states.length !== deeper.length + 1) return quota
  const counts = await peekRateLimits(deeper.map((policy) => ({ key: counterFor(policy, caller), windowSec: policy.windowSec }))).catch(() => undefined)
  if (!counts) return quota
  return { ...quota, states: [quota.states[0]!, ...deeperStates(deeper, counts)] }
}

/** Advertise a charged request's quota. Safe to call more than once; the last call wins. */
export function applyRequestQuota(res: HeaderWriter, quota: RequestQuota): void {
  setRateLimitHeaders(res, quota.states)
}

/**
 * Advertise the quota of a request a limit just rejected, with `policy` forced to
 * `r=0` and its reset aligned to `Retry-After` (the draft asks the two to agree,
 * and tells clients to prefer `Retry-After` when they disagree). The deeper
 * limits charge long after the peek, so this is the only place their exhaustion
 * is known; without it a 429 would report the quota it had one request ago.
 */
export function applyExhaustedQuota(res: HeaderWriter, quota: RequestQuota, policy: string | undefined, retryAfter: number): void {
  if (policy === API_IP.name) trackRateLimit('ip', policy)
  const reset = Math.max(1, nonNegative(retryAfter))
  setRateLimitHeaders(res, policy ? quota.states.map((s) => (s.name === policy ? { ...s, remaining: 0, resetSec: reset } : s)) : quota.states)
  setRetryAfter(res, reset)
  setUncacheable(res)
}

/** Preflight and other uncharged responses still say what the policies are. */
export function applyQuotaPolicyOnly(res: HeaderWriter, scope: QuotaScope, caller: QuotaCaller): void {
  setRateLimitPolicy(res, quotaPolicies(scope, caller))
}

/** The outcome of charging a bulk import against its deeper allowances. */
export type ImportCharge =
  | { allowed: true; refund: () => Promise<void> }
  | { allowed: false; policy: QuotaPolicy; retryAfter: number }

/**
 * Spend one import from the key's allowance or both anonymous windows. Search
 * charges its own cache misses. Each counter is charged atomically, so
 * concurrent requests cannot overspend one; a request refused by a later policy
 * gives back what the earlier ones took, so it spends nothing, and one refused by
 * the first never touches the rest. `refund` gives a successful charge back.
 */
export async function chargeImportAllowance(caller: QuotaCaller): Promise<ImportCharge> {
  const deeper = importPolicies(caller)
  const charged: Array<{ key: string; windowSec: number; bucket: number }> = []
  const refund = async () => {
    await Promise.all(charged.map((entry) => refundRateLimit(entry.key, entry.windowSec, entry.bucket)))
  }
  for (const policy of deeper) {
    const key = counterFor(policy, caller)
    // refundOnReject: a refused attempt must not keep its own increment, or a later busy refund leaves the window short.
    const verdict = await rateLimit(key, policy.quota, policy.windowSec, false, true)
    if (!verdict.allowed) {
      await refund()
      return { allowed: false, policy, retryAfter: verdict.retryAfter }
    }
    // A store outage failed open without counting anything, so there is nothing to give back.
    if (!verdict.degraded) charged.push({ key, windowSec: policy.windowSec, bucket: verdict.bucket })
  }
  return { allowed: true, refund }
}

/** "3 per hour", "5 per day", "60 per 15 minutes": a policy's allowance in words. */
export function describeAllowance(policy: QuotaPolicy): string {
  const window = policy.windowSec === 3600 ? 'hour' : policy.windowSec === 86_400 ? 'day' : `${policy.windowSec / 60} minutes`
  return `${policy.quota} per ${window}`
}
