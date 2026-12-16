import { providerFetch, trackRateLimit } from './server-events.js'
/**
 * Own-account X search: SearchTimeline via @the-convocation/twitter-scraper
 * using our logged-in sessions. Second tier after FxTwitter, before Firecrawl.
 *
 * Sessions come from `accounts.local.json` (local dev) or `X_SEARCH_SESSIONS_JSON`
 * (Vercel). Shared cooldowns keep cold instances from retrying failed sessions.
 */
import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'
import path from 'node:path'
import type { Profile, Scraper, Tweet } from '@the-convocation/twitter-scraper'

let twitterScraperModule: Promise<typeof import('@the-convocation/twitter-scraper')> | undefined
function twitterScraper(): Promise<typeof import('@the-convocation/twitter-scraper')> {
  if (!twitterScraperModule) twitterScraperModule = import('@the-convocation/twitter-scraper')
  return twitterScraperModule
}
import { ConvertError, SharedSearchCapacityError } from './errors.js'
import type { FxAuthor, FxListResponse, FxTweet } from './fxtwitter.js'
import { kv } from './kv.js'
import { poolSnapshot, resetPool, type PoolSnapshot } from './pool.js'
import { ACCOUNT_IP, ACCOUNT_KEY_NAME, ACCOUNT_PUBLIC_COUNTER, ACCOUNT_WINDOW_SEC, accountIpKey, accountKeyKey } from './quotas.js'
import { rateLimit, refundRateLimit, windowClock } from './ratelimit.js'

export interface XSession {
  id: string
  authToken: string
  ct0: string
}

interface SessionState {
  session: XSession
  scraper?: Scraper
  healthKey: string
  auth: number
  rate_limit: number
  transient: number
}

const cooldowns = { auth: 3600_000, rate_limit: 15 * 60_000, transient: 30_000 }
const REQUEST_TIMEOUT_MS = 12_000
/**
 * X's authenticated SearchTimeline endpoint allows ~50 requests per account per
 * 15-minute window. We hold back a safety headroom below that ceiling so we cool
 * down on our own terms instead of eating X's 429 and its 15-minute penalty
 * (repeatedly hitting the ceiling is what risks an account lock).
 */
const X_SEARCH_CAP_PER_WINDOW = 50
/** Fraction of X's cap we keep in reserve (0.2 = 20% headroom → 40 usable). */
const SEARCH_HEADROOM = 0.2
const BUDGET_PER_SESSION = Math.floor(X_SEARCH_CAP_PER_WINDOW * (1 - SEARCH_HEADROOM))

/** Who is making a search, for quota accounting. */
export type SearchCaller =
  | { kind: 'public'; ip?: string }
  | { kind: 'key'; id: string; limit: number }

function normalizeCaller(caller?: SearchCaller | string): SearchCaller | undefined {
  if (caller === undefined) return undefined
  return typeof caller === 'string' ? { kind: 'public', ip: caller } : caller
}

let states: SessionState[] | undefined
// Stagger cold instances and rotate warm ones instead of draining session 0 first.
let nextSession = Math.floor(Math.random() * 0x100000000)

function parseSessions(raw: string, origin: string): XSession[] {
  let parsed: unknown
  try {
    parsed = JSON.parse(raw)
  } catch {
    throw new Error(`${origin} is not valid JSON.`)
  }
  if (!Array.isArray(parsed)) throw new Error(`${origin} must be a JSON array.`)
  const valid = /^[A-Za-z0-9_-]+$/
  return parsed.flatMap((entry, index): XSession[] => {
    const s = entry as Partial<XSession>
    if (typeof s.authToken !== 'string' || typeof s.ct0 !== 'string' || !valid.test(s.authToken) || !valid.test(s.ct0)) {
      console.warn(`[xsearch] skipping malformed session at index ${index} in ${origin}`)
      return []
    }
    return [{ id: typeof s.id === 'string' && s.id ? s.id : `session-${index}`, authToken: s.authToken, ct0: s.ct0 }]
  })
}

export function loadXSessions(): XSession[] {
  const file = path.join(process.cwd(), 'accounts.local.json')
  try {
    return parseSessions(readFileSync(file, 'utf8'), 'accounts.local.json')
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
  }
  const env = process.env.X_SEARCH_SESSIONS_JSON
  return env ? parseSessions(env, 'X_SEARCH_SESSIONS_JSON') : []
}

function newState(session: XSession): SessionState {
  // A replacement credential must not inherit the old one's auth rejection.
  const fingerprint = createHash('sha256').update(`${session.authToken}:${session.ct0}`).digest('hex')
  return { session, healthKey: `xsearch:health:${fingerprint}`, auth: 0, rate_limit: 0, transient: 0 }
}

function sessionStates(): SessionState[] {
  states ??= loadXSessions().map(newState)
  return states
}

/** Test hook: replace the loaded sessions and reset health state. */
export function resetXSessions(sessions?: XSession[]): void {
  states = sessions?.map(newState)
  resetPool()
}

export function xsearchConfigured(): boolean {
  return sessionStates().length > 0
}

async function scraperFor(state: SessionState): Promise<Scraper> {
  if (state.scraper) return state.scraper
  const { Scraper, ErrorRateLimitStrategy } = await twitterScraper()
  const scraper = new Scraper({
    rateLimitStrategy: new ErrorRateLimitStrategy(),
    fetch: (input, init) => {
      const timeout = AbortSignal.timeout(REQUEST_TIMEOUT_MS)
      const signal = init?.signal ? AbortSignal.any([init.signal, timeout]) : timeout
      return providerFetch('xsearch', input, { ...init, signal })
    },
  })
  await scraper.setCookies([
    `auth_token=${state.session.authToken}; Domain=.x.com; Path=/; Secure; HttpOnly`,
    `ct0=${state.session.ct0}; Domain=.x.com; Path=/; Secure`,
  ])
  state.scraper = scraper
  return scraper
}

/** Match FxTwitter's classic X timestamp format: `Sun Sep 06 16:27:32 +0000 2026`. */
function xDate(date: Date | undefined): string | undefined {
  if (!date || Number.isNaN(date.getTime())) return undefined
  const [weekday, day, month, year, time] = date.toUTCString().replace(',', '').split(' ')
  return `${weekday} ${month} ${day} ${time} +0000 ${year}`
}

export function tweetToFx(tweet: Tweet): FxTweet {
  const handle = tweet.username
  const raw = tweet.__raw_UNSTABLE as ({
    in_reply_to_screen_name?: string
    display_text_range?: number[]
    entities?: { user_mentions?: Array<{ screen_name?: string; indices?: number[] }> }
  }) | undefined
  const photos = tweet.photos.map((photo) => ({ type: 'photo', url: photo.url, alt: photo.alt_text }))
  const videos = tweet.videos.map((video) => ({ type: 'video', url: video.url, thumbnail_url: video.preview }))
  const all = [...photos, ...videos]
  return {
    type: 'status',
    id: tweet.id,
    raw_text: { text: tweet.text, display_text_range: raw?.display_text_range,
      facets: raw?.entities?.user_mentions?.filter(mention => mention.screen_name).map(mention => ({ type: 'mention', original: `@${mention.screen_name}`, indices: mention.indices })) ?? [] },
    replying_to: tweet.inReplyToStatusId ? { screen_name: raw?.in_reply_to_screen_name ?? tweet.inReplyToStatus?.username, status: tweet.inReplyToStatusId } : undefined,
    url: tweet.permanentUrl ?? (handle && tweet.id ? `https://x.com/${handle}/status/${tweet.id}` : undefined),
    text: tweet.text,
    created_at: xDate(tweet.timeParsed),
    created_timestamp: tweet.timestamp,
    author: handle ? { avatar_url: tweet.avatar, name: tweet.name ?? handle, screen_name: handle, url: `https://x.com/${handle}`, id: tweet.userId } : undefined,
    replies: tweet.replies,
    retweets: tweet.retweets,
    likes: tweet.likes,
    views: tweet.views,
    bookmarks: tweet.bookmarkCount,
    replying_to_status: tweet.inReplyToStatusId ? [tweet.inReplyToStatusId] : undefined,
    quote: tweet.quotedStatus ? tweetToFx(tweet.quotedStatus) : undefined,
    possibly_sensitive: tweet.sensitiveContent,
    media: all.length ? { photos, videos, all } : undefined,
  }
}

type Failure = { kind: keyof typeof cooldowns | 'request' | 'rejected'; detail: string }

export async function syncSearchHealth(): Promise<void> {
  // Separate keys prevent a late transient failure shortening an auth cooldown.
  const kinds = Object.keys(cooldowns) as (keyof typeof cooldowns)[]
  const sessions = sessionStates()
  const keys = sessions.flatMap(state => kinds.map(kind => `${state.healthKey}:${kind}`))
  if (!keys.length) return
  try {
    const deadlines = await kv().mget(keys)
    let index = 0
    for (const state of sessions) for (const kind of kinds) {
      const deadline = Number(deadlines[index++])
      if (deadline > state[kind]) state[kind] = deadline
    }
  } catch {
    console.warn('[xsearch] shared health unavailable, using local cooldowns')
  }
}

function readyAt(state: SessionState): number {
  return Math.max(state.auth, state.rate_limit, state.transient)
}

async function classify(error: unknown): Promise<Failure> {
  const { AuthenticationError, ApiError } = await twitterScraper()
  if (error instanceof AuthenticationError) return { kind: 'auth', detail: error.message }
  if (error instanceof ApiError) {
    const status = error.response.status
    if (status === 429) return { kind: 'rate_limit', detail: `HTTP 429` }
    if (status === 401 || status === 403) return { kind: 'auth', detail: `HTTP ${status}` }
    // Only an oversized query is certainly the caller's. X also answers 400 or 422
    // when its GraphQL contract shifts under the scraper, which is an outage.
    if (status === 414) return { kind: 'request', detail: `HTTP ${status}` }
    if (status === 400 || status === 422) return { kind: 'rejected', detail: `HTTP ${status}` }
    return { kind: 'transient', detail: `HTTP ${status}` }
  }
  const message = String(error)
  if (/rate limit/i.test(message)) return { kind: 'rate_limit', detail: message.slice(0, 120) }
  return { kind: 'transient', detail: message.slice(0, 120) }
}

/**
 * Search X with the healthiest own account. Tries each available session at
 * most once; a rate limit or auth failure takes that session out of rotation.
 */
export function searchXStatuses(queryText: string, feed: string, cursor?: string, count = 20, caller?: SearchCaller | string): Promise<FxListResponse<FxTweet>> {
  return withSearchSession(async (scraper) => {
    const { SearchMode } = await twitterScraper()
    const mode = feed === 'top' ? SearchMode.Top : (feed === 'photos' || feed === 'media' ? SearchMode.Photos : (feed === 'videos' ? SearchMode.Videos : SearchMode.Latest))
    const page = await scraper.fetchSearchTweets(queryText, Math.min(count, 20), mode, cursor)
    return { results: page.tweets.map(tweetToFx), cursor: { bottom: page.next, top: page.previous } }
  }, normalizeCaller(caller))
}

export function profileToFx(profile: Profile): FxAuthor {
  return {
    id: profile.userId, name: profile.name, screen_name: profile.username,
    url: profile.username ? `https://x.com/${profile.username}` : profile.url,
    description: profile.biography, followers: profile.followersCount,
    following: profile.followingCount, statuses: profile.statusesCount ?? profile.tweetsCount,
    avatar_url: profile.avatar, banner_url: profile.banner, location: profile.location,
    protected: profile.isPrivate, verification: { verified: profile.isVerified || profile.isBlueVerified },
  }
}

export function searchXUsers(queryText: string, cursor?: string, count = 20, caller?: SearchCaller | string): Promise<FxListResponse<FxAuthor>> {
  return withSearchSession(async (scraper) => {
    const page = await scraper.fetchSearchProfiles(queryText, Math.min(count, 20), cursor)
    return { results: page.profiles.map(profileToFx), cursor: { bottom: page.next, top: page.previous } }
  }, normalizeCaller(caller))
}

/** Exclude rejected credentials from the pool until they can be rechecked. */
function activeAccountCount(): number {
  return sessionStates().filter((state) => state.auth <= Date.now()).length
}

/** Accounts ready right now (not disabled and not cooling down). */
export function healthyAccountCount(): number {
  const now = Date.now()
  return sessionStates().filter((state) => readyAt(state) <= now).length
}

/** Total account-backed search calls available across the pool per 15-minute window. */
export function poolCapacityPer15m(): number {
  return activeAccountCount() * BUDGET_PER_SESSION
}

/** Suggested default per-key allowance: about one-third of the total pool. */
export function defaultKeyLimitPer15m(): number {
  return Math.max(1, Math.floor(poolCapacityPer15m() / 3))
}

/** Live split of the pool between key reservations and the public (see `pool.ts`). */
export function searchPoolSnapshot(): Promise<PoolSnapshot> {
  const now = Date.now()
  const sessions = sessionStates()
  const ready = sessions.filter(state => readyAt(state) <= now).map(state => `xsearch:session:${state.session.id}`)
  return poolSnapshot(sessions.length * BUDGET_PER_SESSION, ACCOUNT_WINDOW_SEC, { ready, budget: BUDGET_PER_SESSION })
}

/**
 * Capacity the public may draw right now. If the snapshot cannot be computed
 * (store outage) we fall back to the full pool rather than blocking everyone;
 * the per-session budgets still protect the accounts.
 */
async function publicCapNow(): Promise<{ limit: number; retryAfter?: number } | undefined> {
  try {
    const { capacity, publicCap, publicUsed, previousPublicUsed } = await searchPoolSnapshot()
    if (!capacity) return undefined
    if (publicUsed >= publicCap) return { limit: publicCap }
    // After a busy window, keep up to the last fifth for later arrivals.
    // Release one slice per minute, including the last slice at minute 14.
    const burst = Math.max(ACCOUNT_IP.quota, Math.ceil(publicCap * 0.8))
    const held = Math.min(publicCap, previousPublicUsed) - burst
    if (held > 0) {
      const { elapsedSec } = windowClock(ACCOUNT_WINDOW_SEC)
      const minutes = ACCOUNT_WINDOW_SEC / 60 - 1
      const released = Math.floor(held * Math.floor(elapsedSec / 60) / minutes)
      const limit = publicCap - held + released
      // A cooldown can shrink the cap below the number already served.
      const needed = Math.max(publicUsed, limit) + 1 - (publicCap - held)
      if (released < held) return { limit, retryAfter: Math.ceil(needed * minutes / held) * 60 - elapsedSec }
    }
    return { limit: publicCap }
  } catch (error) {
    console.warn(`[xsearch] pool snapshot failed, using full capacity for public: ${String(error).slice(0, 120)}`)
    return { limit: poolCapacityPer15m() }
  }
}

/** Snapshot of the rate model for the admin dashboard. */
export function searchRateModel(): {
  xCapPerAccount: number
  headroom: number
  perAccountBudget: number
  windowSec: number
  publicIpBudget: number
  activeAccounts: number
  healthyAccounts: number
  poolPer15m: number
  defaultKeyLimit: number
} {
  return {
    xCapPerAccount: X_SEARCH_CAP_PER_WINDOW,
    headroom: SEARCH_HEADROOM,
    perAccountBudget: BUDGET_PER_SESSION,
    windowSec: ACCOUNT_WINDOW_SEC,
    publicIpBudget: ACCOUNT_IP.quota,
    activeAccounts: activeAccountCount(),
    healthyAccounts: healthyAccountCount(),
    poolPer15m: poolCapacityPer15m(),
    defaultKeyLimit: defaultKeyLimitPer15m(),
  }
}

async function withSearchSession<T>(search: (scraper: Scraper) => Promise<T>, caller?: SearchCaller): Promise<T> {
  await syncSearchHealth()
  const now = Date.now()
  const candidates = sessionStates()
    .filter((state) => readyAt(state) <= now)
  if (candidates.length > 1) candidates.push(...candidates.splice(0, nextSession++ % candidates.length))

  // Charge the caller once per search (numbered page walks call this once per page).
  // Checked before any account budget so rejected callers cannot consume account quota.
  const charges: [string, number][] = []
  if (caller?.kind === 'public') {
    // An unknown IP is still metered (as one shared "unknown" bucket) rather than left unaccounted.
    const ipKey = accountIpKey(caller.ip ?? '')
    const fair = await rateLimit(ipKey, ACCOUNT_IP.quota, ACCOUNT_IP.windowSec, true, true)
    if (!fair.allowed) {
      trackRateLimit('ip', ACCOUNT_IP.name)
      throw new ConvertError(429, 'Account-backed search allowance reached for this IP. Retry after the current window.', 'rate_limited', fair.retryAfter, ACCOUNT_IP.name)
    }
    charges.push([ipKey, fair.bucket])
    // With no session ready the pool has no capacity to share: that is an outage
    // (refunded below), not a full pool, so skip the shared cap entirely.
    if (candidates.length > 0) {
      // Shared public cap: whatever the pool has left after key usage and reservations.
      // Refund both counters on reject so retries do not burn capacity that keys release later in the window.
      // Read the split only after the per-IP charge, so key usage that lands meanwhile shrinks the cap.
      const cap = await publicCapNow()
      if (!cap) {
        await refundRateLimit(ipKey, ACCOUNT_WINDOW_SEC, fair.bucket)
        throw new ConvertError(503, 'X search is temporarily unavailable upstream. Retry shortly.', 'search_unavailable')
      }
      const shared = await rateLimit(ACCOUNT_PUBLIC_COUNTER, cap.limit, ACCOUNT_WINDOW_SEC, true, true)
      if (!shared.allowed) {
        trackRateLimit('global', ACCOUNT_IP.name, cap.retryAfter ? 'paced' : 'exhausted')
        await refundRateLimit(ipKey, ACCOUNT_WINDOW_SEC, fair.bucket)
        // Reported against the caller's own per-IP policy: the shared pool's level is fleet health, not a personal quota.
        throw new SharedSearchCapacityError(429, 'Public search capacity is temporarily unavailable. Retry after the indicated delay.', 'rate_limited', cap.retryAfter ?? shared.retryAfter, ACCOUNT_IP.name)
      }
      charges.push([ACCOUNT_PUBLIC_COUNTER, shared.bucket])
    }
  } else if (caller?.kind === 'key') {
    // Refund rejected attempts: they must not count as pool usage in the snapshot.
    const fair = await rateLimit(accountKeyKey(caller.id), caller.limit, ACCOUNT_WINDOW_SEC, true, true)
    if (!fair.allowed) {
      trackRateLimit('key', ACCOUNT_KEY_NAME)
      throw new ConvertError(429, 'API key search allowance reached. Retry after the current window.', 'rate_limited', fair.retryAfter, ACCOUNT_KEY_NAME)
    }
    charges.push([accountKeyKey(caller.id), fair.bucket])
  }

  let attempted = false
  for (const state of candidates) {
    if (readyAt(state) > Date.now()) continue
    const budget = await rateLimit(`xsearch:session:${state.session.id}`, BUDGET_PER_SESSION, ACCOUNT_WINDOW_SEC, true)
    if (!budget.allowed) {
      console.warn(`[xsearch] session ${state.session.id} budget spent (${BUDGET_PER_SESSION}/${ACCOUNT_WINDOW_SEC}s), resets in ${budget.retryAfter}s`)
      continue
    }
    attempted = true
    try {
      const scraper = await scraperFor(state)
      return await search(scraper)
    } catch (error) {
      const { kind, detail } = await classify(error)
      // A rejected query or cursor says nothing about the health of this session.
      if (kind === 'request') throw new ConvertError(400, 'The search provider rejected `q` or `cursor`. Check the query and restart without a cursor.', 'invalid_option')
      // Ambiguous: a bad cursor or an X-side change. Cooling sessions would let one
      // caller bench every account, so stop here and report the outage path.
      if (kind === 'rejected') {
        console.warn(`[xsearch] session ${state.session.id} rejected: ${detail}`)
        break
      }
      const ttl = cooldowns[kind]
      state[kind] = Date.now() + ttl
      if (kind === 'auth') state.scraper = undefined
      await kv().setDeadline(`${state.healthKey}:${kind}`, state[kind]).catch(() => {
        console.warn('[xsearch] could not share session cooldown')
      })
      console.warn(`[xsearch] session ${state.session.id} ${kind}: ${detail}`)
    }
  }
  // Refund only if every session was skipped. Failed attempts still spend capacity.
  if (!attempted) await Promise.all(charges.map(([key, bucket]) => refundRateLimit(key, ACCOUNT_WINDOW_SEC, bucket)))
  throw new ConvertError(503, 'X search is temporarily unavailable upstream. Retry shortly.', 'search_unavailable')
}
