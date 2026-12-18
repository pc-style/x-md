import type { CacheStatus } from './cache.js'
import { cacheControlHeader, vercelCacheControlHeader } from './cache.js'
import { ConvertError, SearchAdmissionError, SharedSearchCapacityError } from './errors.js'
import { kv } from './kv.js'
import { SEARCH_IP, SEARCH_KEY, searchIpKey, searchKeyKey } from './quotas.js'
import { rateLimit } from './ratelimit.js'
import type { SearchCaller } from './xsearch.js'
import type { FxAuthor, FxListResponse, FxTweet } from './fxtwitter.js'

const DEFAULT_LIMIT = 20
/** Every list is assembled from as many upstream pages as needed (~20–70 items each). */
const MAX_LIMIT = 100
const PROFILE_MAX_LIMIT = 100
const PROFILE_MAX_UPSTREAM_PAGES = 8
/** Upstream pages one search or connections request may spend. */
const LIST_MAX_UPSTREAM_PAGES = 6
/** Own-account search feeds answer one upstream page per request to protect the shared pool. */
const ACCOUNT_SEARCH_LIMIT = 20
const MAX_PAGE = 10
/** Degraded search results are re-checked quickly so recovery of the live source shows up. */
const DEGRADED_TTL_MS = 60_000
const SEARCH_RETENTION_MS = 3600_000
/**
 * How long a served result is reused by the app cache and the CDN. Latest posts
 * and search move fast; follower lists change slowly and cost the most pages.
 */
const BROWSE_TTL_MS: Record<BrowseResource, number> = {
  profile: 30 * 60_000,
  search: 10 * 60_000,
  followers: 6 * 3600_000,
  following: 6 * 3600_000,
  replies: 10 * 60_000,
}
const DEGRADED_NOTE = 'Live X search is unavailable right now. These are web-indexed snippets of x.com posts, not a live timeline: ordering and coverage differ, snippet text may be truncated, and no metrics are available.'

const pendingBrowseLookups = new Map<string, Promise<unknown>>()

/** Only overlap is shared: a later page still obtains its own fresh snapshot. */
async function shareBrowseLookup<T>(key: string, nocache: boolean, read: () => Promise<T>): Promise<T> {
  if (nocache || ['1', 'true'].includes(process.env.CACHE_DISABLED ?? '')) return read()
  const existing = pendingBrowseLookups.get(key)
  if (existing) return existing as Promise<T>
  if (pendingBrowseLookups.size >= 500) return read()
  const operation = read()
  pendingBrowseLookups.set(key, operation)
  try {
    return await operation
  } finally {
    if (pendingBrowseLookups.get(key) === operation) pendingBrowseLookups.delete(key)
  }
}

export type BrowseResource = 'profile' | 'search' | 'followers' | 'following' | 'replies'
export type BrowseSource = 'fxtwitter' | 'xsearch' | 'firecrawl'

/** After FxTwitter search fails, skip it for this long so requests go straight to the next tier. */
const FX_SEARCH_BREAKER_FIRST_MS = 60_000
/**
 * Ceiling on the cooldown. FxTwitter search can be down for days at a time (its
 * own X sessions fail, and it answers `{code:404, results:[]}` to everything),
 * and a one-minute breaker re-probes it thousands of times a day: every probe
 * spends an upstream round trip inside a caller's search before the fallback
 * runs, and reports an upstream error. Doubling the cooldown per consecutive
 * failure walks a durable outage up to two probes an hour while a blip still
 * clears in a minute.
 */
const FX_SEARCH_BREAKER_MAX_MS = 30 * 60_000
/** Strikes past this add nothing: the cooldown is already at its ceiling. */
const FX_SEARCH_MAX_STRIKES = 12
/** Shared so one instance's probe cools down the fleet, not just itself. */
const FX_SEARCH_BREAKER_KEY = 'search:fxtwitter:breaker'
/** How long a read of the shared state is trusted before consulting the store again. */
const FX_SEARCH_BREAKER_TTL_MS = 5_000

interface SearchBreaker {
  /** Epoch ms until which FxTwitter search is skipped. */
  until: number
  /** Consecutive failed probes, which set the length of the next cooldown. */
  strikes: number
}

const BREAKER_CLEAR: SearchBreaker = { until: 0, strikes: 0 }
let fxSearchBreaker: { value: SearchBreaker; at: number } | undefined

/**
 * The shared breaker state, cached per instance. An open breaker is answered
 * from memory until it expires; a store outage reads as clear, so the worst a
 * broken store can do is put us back on the old probe-every-time behaviour.
 */
async function readSearchBreaker(): Promise<SearchBreaker> {
  const now = Date.now()
  if (fxSearchBreaker && (now - fxSearchBreaker.at < FX_SEARCH_BREAKER_TTL_MS || now < fxSearchBreaker.value.until)) {
    return fxSearchBreaker.value
  }
  let value = BREAKER_CLEAR
  try {
    const raw = await kv().get(FX_SEARCH_BREAKER_KEY)
    const parsed = raw ? (JSON.parse(raw) as Partial<SearchBreaker>) : undefined
    if (typeof parsed?.until === 'number' && typeof parsed.strikes === 'number') {
      // Strikes from an outage that ended long ago must not put the next blip
      // straight on the ceiling, and the store has no expiry of its own.
      value = now > parsed.until + FX_SEARCH_BREAKER_MAX_MS ? BREAKER_CLEAR : { until: parsed.until, strikes: parsed.strikes }
    }
  } catch {
    // Probing is the safe failure mode: it is what an unshared breaker does.
  }
  fxSearchBreaker = { value, at: now }
  return value
}

async function tripSearchBreaker(): Promise<void> {
  const { strikes } = await readSearchBreaker()
  const next = Math.min(strikes + 1, FX_SEARCH_MAX_STRIKES)
  const value: SearchBreaker = { until: Date.now() + Math.min(FX_SEARCH_BREAKER_FIRST_MS * 2 ** (next - 1), FX_SEARCH_BREAKER_MAX_MS), strikes: next }
  fxSearchBreaker = { value, at: Date.now() }
  await kv().set(FX_SEARCH_BREAKER_KEY, JSON.stringify(value)).catch(() => undefined)
}

/** A served search means the outage is over; the next one starts from the short cooldown. */
async function clearSearchBreaker(): Promise<void> {
  if (fxSearchBreaker?.value.strikes === 0) return
  fxSearchBreaker = { value: BREAKER_CLEAR, at: Date.now() }
  await kv().del(FX_SEARCH_BREAKER_KEY).catch(() => undefined)
}

/** Test hook. `keepShared` drops only the cache, as a cold instance inheriting the stored state would. */
export async function resetSearchBreaker(keepShared = false): Promise<void> {
  fxSearchBreaker = undefined
  if (!keepShared) await kv().del(FX_SEARCH_BREAKER_KEY).catch(() => undefined)
}

/**
 * Search cursors are tagged with the provider that issued them (`xsearch:abc`).
 * Untagged cursors predate tagging and belong to FxTwitter.
 */
function splitCursor(cursor: string | undefined): { source: BrowseSource; raw?: string; offset: number } | undefined {
  if (!cursor) return undefined
  const match = cursor.match(/^(fxtwitter|xsearch):(.*)$/s)
  const { raw, offset } = splitOffset(match ? match[2] : cursor)
  return { source: match ? (match[1] as BrowseSource) : 'fxtwitter', raw, offset }
}

function tagCursor(source: BrowseSource, position: ListPosition | undefined): string | undefined {
  const raw = joinOffset(position)
  return raw === undefined ? undefined : `${source}:${raw}`
}

/**
 * A list position: an upstream cursor plus how many items of that page were
 * already served. Blocks are cut exactly at `limit`; when the cut falls inside
 * an upstream page the continuation re-reads that page and skips `offset`
 * items, so nothing is lost or repeated.
 */
export interface ListPosition {
  cursor?: string
  offset: number
}

function splitOffset(value: string | undefined): { raw?: string; offset: number } {
  const match = value?.match(/^(.*)@(\d+)$/s)
  if (!match) return { raw: value || undefined, offset: 0 }
  return { raw: match[1] || undefined, offset: Number.parseInt(match[2], 10) }
}

function joinOffset(position: ListPosition | undefined): string | undefined {
  if (!position) return undefined
  if (position.offset > 0) return `${position.cursor ?? ''}@${position.offset}`
  return position.cursor
}

/**
 * One block of exactly `limit` items from a cursor-paged upstream list, starting
 * at `start`. Page mode walks `page` such blocks and returns the last one.
 */
async function collectList<T>(
  page: number,
  start: ListPosition | undefined,
  limit: number,
  fetchPage: (cursor?: string) => Promise<FxListResponse<T>>,
  maxUpstreamPages = LIST_MAX_UPSTREAM_PAGES,
  reportStalls = false,
): Promise<{ results: T[]; next?: ListPosition; warnings?: string[] }> {
  const blocks = start ? 1 : page
  let position: ListPosition | undefined = start ?? { offset: 0 }
  let results: T[] = []
  let budget = maxUpstreamPages + (blocks - 1) * 2
  // A block can end inside a large upstream page. Keep that page for the next
  // block in this request instead of fetching the same cursor again.
  let loaded: { cursor: string | undefined; value: FxListResponse<T> } | undefined
  for (let index = 0; index < blocks; index += 1) {
    results = []
    let next: ListPosition | undefined
    while (position && results.length < limit) {
      if (!loaded || loaded.cursor !== position.cursor) {
        if (budget <= 0) break
        budget -= 1
        loaded = { cursor: position.cursor, value: await fetchPage(position.cursor) }
      }
      const upstream = loaded.value
      if (reportStalls && upstream.results.length === 0 && upstream.cursor?.bottom) {
        return { results, next: position, warnings: ['empty_page'] }
      }
      const items = upstream.results.slice(position.offset)
      const take = Math.min(items.length, limit - results.length)
      results.push(...items.slice(0, take))
      const consumed = position.offset + take
      if (consumed < upstream.results.length) {
        next = { cursor: position.cursor, offset: consumed }
        break
      }
      if (reportStalls && upstream.cursor?.bottom === position.cursor && position.cursor !== undefined) {
        return { results, warnings: ['repeated_cursor'] }
      }
      next = upstream.cursor?.bottom && upstream.cursor.bottom !== position.cursor ? { cursor: upstream.cursor.bottom, offset: 0 } : undefined
      position = next
    }
    position = next
    if (index < blocks - 1 && !position) return { results: [] }
  }
  return { results, next: position }
}

export interface BrowseInput {
  id?: string | null
  resource?: string | null
  handle?: string | null
  q?: string | null
  feed?: string | null
  cursor?: string | null
  page?: string | number | null
  limit?: string | number | null
  full?: string | boolean | null
  format?: string | null
  nocache?: string | boolean | null
  /** Profile only: include the account's replies (default false). */
  require_live?: string | boolean | null
  include_posts?: string | boolean | null
  with_replies?: string | boolean | null
  /** Profile only: include reposts (default false). */
  with_reposts?: string | boolean | null
  /** Profile: start below this date instead of the newest post. Search: newest post to match. ISO date or unix timestamp. */
  until?: string | null
  /** Search only: oldest post to match. */
  since?: string | null
  /** Client IP for per-IP limiting of live lookups (anonymous callers). */
  ip?: string | null
  /** Resolved caller identity. Defaults to a public caller keyed by `ip`. */
  caller?: SearchCaller
}

export interface BrowseResult {
  resource: BrowseResource
  profile?: FxAuthor
  posts?: FxTweet[]
  users?: FxAuthor[]
  query?: string
  feed?: string
  handle?: string
  page: number
  limit: number
  nextCursor?: string
  /** An upstream page did not make progress; retry the same cursor, never infer full coverage. */
  warnings?: string[]
  /** Profile only: which timeline entries were kept. */
  with_replies?: boolean
  with_reposts?: boolean
  source: BrowseSource
  /** Set when a fallback source served the result instead of live X data. */
  degraded?: boolean
  /** Original fetch time for an expired search served during an outage. */
  staleAt?: string
  markdown: string
  cache: CacheStatus
}

function positiveInt(value: string | number | null | undefined, fallback: number): number {
  const parsed = Number.parseInt(String(value ?? ''), 10)
  return Number.isFinite(parsed) && parsed > 0 ? parsed : fallback
}

function truthy(value: string | boolean | null | undefined): boolean {
  return value === true || value === 'true' || value === '1'
}

function bareHandle(value: string | null | undefined): string {
  return (value ?? '').replace(/^@/, '')
}

function validHandle(value: string | null | undefined): string {
  const handle = bareHandle(value)
  if (!/^[A-Za-z0-9_]{1,15}$/.test(handle)) {
    throw new ConvertError(400, 'A valid X handle is required.', 'invalid_handle')
  }
  return handle
}

export function isOriginalPost(post: FxTweet): boolean {
  return !post.replying_to && !post.replying_to_status?.length && !post.reposted_by
}

/**
 * One profile page of exactly `limit` kept posts, assembled from as many
 * upstream pages as it takes. Keep the timeline and offset together: a mixed
 * timeline cursor must never resume against the originals-only timeline.
 */
async function collectProfilePosts(
  handle: string,
  page: number,
  cursor: string | undefined,
  seek: string | undefined,
  limit: number,
  withReplies: boolean,
  withReposts: boolean,
  nocache: boolean,
): Promise<FxListResponse<FxTweet>> {
  const { ownPost, isRepost, isReply, postTime } = await import('./import.js')
  const { fetchFxProfileStatuses } = await import('./fxtwitter.js')
  const keep = (post: FxTweet): boolean => {
    if (!ownPost(post, handle)) return false
    if (isRepost(post)) return withReposts
    if (isReply(post)) return withReplies
    return true
  }
  const mixedPrefix = 'profile:mixed:'
  let mixed = withReplies || !!cursor?.startsWith(mixedPrefix)
  const raw = cursor?.startsWith(mixedPrefix) ? cursor.slice(mixedPrefix.length) : cursor?.startsWith('profile:') ? cursor.slice(8) : cursor
  const position = raw ? splitOffset(raw) : seek ? { raw: seek, offset: 0 } : undefined
  const load = (next?: string) => shareBrowseLookup(JSON.stringify(['profile-statuses', handle, next ?? '', mixed]), nocache,
    () => fetchFxProfileStatuses(handle, next, 100, { browse: true, withReplies: mixed, retries: 2 }))
  const list = await collectList(page, position ? { cursor: position.raw, offset: position.offset } : undefined, limit,
    async next => {
      const result = await load(next).catch(error => {
        // A date seek works on either timeline. A continuation belongs to its original timeline.
        if (mixed || cursor || next !== seek || !(error instanceof ConvertError)) throw error
        if (error.code !== 'upstream_unavailable' && !(seek && error.code === 'partial_upstream_failure')) throw error
        mixed = true
        return load(next)
      })
      const results = result.results.filter(keep)
      // A recent reply can pull its older parent to the top of the mixed page.
      // Reposts have no repost timestamp, so retain upstream order for those feeds.
      if (mixed && !withReplies && !withReposts) results.sort((a, b) => postTime(b) - postTime(a))
      return { ...result, results }
    }, PROFILE_MAX_UPSTREAM_PAGES)
  const next = joinOffset(list.next)
  const prefix = mixed && !withReplies ? mixedPrefix : 'profile:'
  return { results: [...new Map(list.results.map(post => [post.id, post])).values()], cursor: next ? { bottom: prefix + next } : undefined }
}

function postLine(post: FxTweet, full: boolean): string {
  const handle = post.author?.screen_name
  const who = handle ? `[@${handle}](https://x.com/${handle})` : post.author?.name ?? 'unknown'
  const url = post.url ?? (post.id ? `https://x.com/${handle ?? 'i'}/status/${post.id}` : `https://x.com/${handle ?? ''}`)
  const text = (post.text ?? '').replace(/\s+/g, ' ').trim()
  const metrics = full ? ` — ${post.likes ?? 0} likes, ${post.retweets ?? 0} reposts, ${post.replies ?? 0} replies` : ''
  const date = full && post.created_at ? ` (${post.created_at})` : ''
  return `- ${who}: ${text}${date}${metrics} [Source](${url})`
}

function userLine(user: FxAuthor, full: boolean): string {
  const handle = user.screen_name ?? 'unknown'
  const details = full ? ` — ${user.followers ?? 0} followers${user.description ? ` — ${user.description.replace(/\s+/g, ' ')}` : ''}` : ''
  return `- [${user.name ?? `@${handle}`} (@${handle})](https://x.com/${handle})${details}`
}

function continuation(input: BrowseInput, result: Omit<BrowseResult, 'markdown' | 'cache'>): string | undefined {
  if (!result.nextCursor) return undefined
  const controls = new URLSearchParams()
  if (result.limit !== DEFAULT_LIMIT) controls.set('limit', String(result.limit))
  if (truthy(input.full)) controls.set('full', 'true')
  if (input.format) controls.set('format', input.format)
  if (result.with_replies) controls.set('with_replies', 'true')
  if (result.with_reposts) controls.set('with_reposts', 'true')
  if (['profile', 'search'].includes(result.resource) && input.until) controls.set('until', input.until)
  if (result.resource === 'search' && input.since) controls.set('since', input.since)
  let path: string
  if (result.resource === 'search') {
    controls.set('q', result.query ?? '')
    if (result.feed) controls.set('feed', result.feed)
    path = '/search'
  } else {
    path = `/${result.handle}${result.resource === 'profile' ? '' : `/${result.resource}`}`
  }
  const cursorParams = new URLSearchParams(controls)
  cursorParams.set('cursor', result.nextCursor)
  const pageParams = new URLSearchParams(controls)
  pageParams.set('page', String(result.page + 1))
  return `[Continue →](${path}?${cursorParams.toString()}) · [Next page (${result.page + 1}) →](${path}?${pageParams.toString()})`
}

function renderMarkdown(input: BrowseInput, result: Omit<BrowseResult, 'markdown' | 'cache'>, full: boolean): string {
  if (result.resource === 'replies') {
    return [`# Replies to ${input.id}`, '', ...(result.posts ?? []).map(post => postLine(post, full))].join('\n').trim() + '\n'
  }
  const lines: string[] = []
  if (result.resource === 'profile' && result.profile) {
    const p = result.profile
    const handle = p.screen_name ?? result.handle ?? 'unknown'
    lines.push(`# [${p.name ?? `@${handle}`} (@${handle})](https://x.com/${handle})`, '')
    if (p.description) lines.push(p.description, '')
    if (full) lines.push(`Followers: ${p.followers ?? 0} · Following: ${p.following ?? 0} · Posts: ${p.statuses ?? 0}`, '')
    lines.push('## Latest posts', ...(result.posts ?? []).map((post) => postLine(post, full)))
  } else if (result.resource === 'search') {
    lines.push(`# X search: ${result.query}`, '')
    if (result.staleAt) lines.push(`> Live search is unavailable. Showing cached results from ${result.staleAt}.`, '')
    if (result.degraded) lines.push(`> ${DEGRADED_NOTE}`, '')
    lines.push(...(result.users ?? []).map((user) => userLine(user, full)))
    lines.push(...(result.posts ?? []).map((post) => postLine(post, result.degraded ? false : full)))
  } else {
    lines.push(`# @${result.handle} ${result.resource}`, '', ...(result.users ?? []).map((user) => userLine(user, full)))
  }
  if (result.warnings?.length) lines.push('', `> Incomplete pagination (${result.warnings.join(', ')}). Retry the same cursor later; this is not complete coverage.`)
  const next = continuation(input, result)
  if (next) lines.push('', next)
  return `${lines.join('\n').trim()}\n`
}

/**
 * What the cache stores: the fetched result without its rendering. `full`,
 * `format`, and the handle's spelling only change how a result is presented,
 * so they are applied per request and every view shares one cache entry.
 */
type BrowsePayload = Omit<BrowseResult, 'markdown' | 'cache'>

function searchFeed(value: string | null | undefined): string {
  const requested = value?.toLowerCase() ?? 'latest'
  return requested === 'media' ? 'photos' : ['latest', 'top', 'photos', 'videos', 'users'].includes(requested) ? requested : 'latest'
}

function includesPosts(input: BrowseInput): boolean {
  return !['false', '0', false].includes(input.include_posts ?? true)
}

async function browseUncached(input: BrowseInput, resource: BrowseResource, page: number, limit: number, hasRetainedPage: () => boolean): Promise<BrowsePayload> {
  const { parseDateInput, cursorAt } = await import('./fx-cursor.js')
  const { fetchFxConnections, fetchFxConversationReplies, fetchFxProfile, FxAccountMissingError, searchFxStatuses } = await import('./fxtwitter.js')
  const { searchXStatuses, searchXUsers, xsearchConfigured } = await import('./xsearch.js')
  const { trackRateLimit, trackFallback } = await import('./server-events.js')
  if (resource === 'search') {
    const typed = input.q?.trim()
    if (!typed) throw new ConvertError(400, 'Search query q is required.', 'missing_query')
    // Date bounds ride inside the query as X operators, which every provider honours.
    const sinceDate = input.since ? parseDateInput(input.since) : undefined
    const untilDate = input.until ? parseDateInput(input.until) : undefined
    if (input.since && !sinceDate) throw new ConvertError(400, '`since` must be an ISO date, ISO datetime, or unix timestamp.', 'invalid_option')
    if (input.until && !untilDate) throw new ConvertError(400, '`until` must be an ISO date, ISO datetime, or unix timestamp.', 'invalid_option')
    if (sinceDate && untilDate && sinceDate >= untilDate) throw new ConvertError(400, '`since` must be earlier than `until`.', 'invalid_option')
    const query = [typed, sinceDate ? `since_time:${Math.floor(sinceDate.getTime() / 1000)}` : '', untilDate ? `until_time:${Math.floor(untilDate.getTime() / 1000)}` : ''].filter(Boolean).join(' ')
    const feed = searchFeed(input.feed)
    // Front-door burst gate for every live search provider (FxTwitter, own accounts,
    // Firecrawl): anonymous callers per IP, key callers per key with a looser burst.
    const caller: SearchCaller = input.caller ?? { kind: 'public', ip: input.ip ?? undefined }
    const tagged = splitCursor(input.cursor ?? undefined)
    // Only the feeds FxTwitter can serve consult its breaker, and a continuation
    // bound to another provider needs no unrelated provider's shared-store
    // lookup. The read commits nothing, so it goes out alongside the burst
    // gate's round trip below; the gate still decides first.
    const fxFeed = ['latest', 'top'].includes(feed)
    const breaker = fxFeed && (!tagged || tagged.source === 'fxtwitter') ? readSearchBreaker() : undefined
    if (caller.kind === 'key') {
      const verdict = await rateLimit(searchKeyKey(caller.id), SEARCH_KEY.quota, SEARCH_KEY.windowSec)
      if (!verdict.allowed) {
        trackRateLimit('key', SEARCH_KEY.name)
        throw new ConvertError(429, 'Too many live search lookups for this API key in a short burst. Slow down and retry shortly.', 'rate_limited', verdict.retryAfter, SEARCH_KEY.name)
      }
    } else if (caller.ip) {
      const verdict = await rateLimit(searchIpKey(caller.ip), SEARCH_IP.quota, SEARCH_IP.windowSec)
      if (!verdict.allowed) {
        trackRateLimit('ip', SEARCH_IP.name)
        throw new ConvertError(429, 'Too many live search lookups from this IP. Slow down and retry shortly.', 'rate_limited', verdict.retryAfter, SEARCH_IP.name)
      }
    }
    if (feed === 'users') {
      if (!xsearchConfigured() || (tagged && tagged.source !== 'xsearch')) {
        throw new ConvertError(503, 'X user search is temporarily unavailable. Retry shortly.', 'search_unavailable')
      }
      // Own-account searches spend a scarce per-account budget: one upstream page per request.
      const accountLimit = Math.min(limit, ACCOUNT_SEARCH_LIMIT)
      const list = await collectList(page, tagged ? { cursor: tagged.raw, offset: tagged.offset } : undefined, accountLimit, (cursor) => searchXUsers(query, cursor, accountLimit, caller), 1, true)
      // An incomplete page defers to a complete one still retained for outages.
      if (list.warnings?.length && hasRetainedPage()) throw new ConvertError(503, 'X user search is temporarily unavailable. Retry shortly.', 'search_unavailable')
      return { resource, users: list.results, query: typed, feed, page, limit: accountLimit, nextCursor: tagCursor('xsearch', list.next), warnings: list.warnings, source: 'xsearch' }
    }

    const accountLimit = Math.min(limit, ACCOUNT_SEARCH_LIMIT)
    const fxDown = breaker ? Date.now() < (await breaker).until : false
    const live: Array<{ source: BrowseSource; limit: number; pages: number; search: (cursor?: string) => Promise<FxListResponse<FxTweet>> }> = []
    if (fxFeed && !fxDown) live.push({ source: 'fxtwitter', limit, pages: LIST_MAX_UPSTREAM_PAGES, search: (cursor) => searchFxStatuses(query, feed, cursor, limit) })
    // Own-account searches spend a scarce per-account budget: one upstream page per request.
    if (xsearchConfigured()) live.push({ source: 'xsearch', limit: accountLimit, pages: 1, search: (cursor) => searchXStatuses(query, feed, cursor, accountLimit, caller) })
    // A continuation belongs to the provider that issued its cursor.
    const providers = tagged ? live.filter((provider) => provider.source === tagged.source) : live

    let outage: ConvertError | undefined
    // An FxTwitter page with no timeline is an outage only if another source finds
    // posts for the same query. Otherwise anyone could open the shared breaker with
    // a query that matches nothing, moving every caller onto the scarcer tiers.
    let fxNoTimeline: ConvertError | undefined
    // An incomplete page defers to a complete one still retained for outages.
    let stalled: ConvertError | undefined
    for (const provider of providers) {
      const isFallback = outage || (provider.source === 'xsearch' && !tagged && fxDown)
      try {
        const list = await collectList(page, tagged ? { cursor: tagged.raw, offset: tagged.offset } : undefined, provider.limit, async (cursor) => {
          const result = await provider.search(cursor)
          if (result.noTimeline) throw (fxNoTimeline = new ConvertError(503, 'X search is temporarily unavailable upstream. Retry shortly.', 'search_unavailable'))
          return result
        }, provider.pages, true)
        if (provider.source === 'fxtwitter') await clearSearchBreaker()
        // Another source finding nothing either confirms the empty answer.
        if (fxNoTimeline && list.results.length > 0) await tripSearchBreaker()
        if (list.warnings?.length && hasRetainedPage()) throw (stalled = new ConvertError(503, 'X search is temporarily unavailable upstream. Retry shortly.', 'search_unavailable'))
        // Report only once the fallback has served the request.
        if (isFallback && !(fxNoTimeline && list.results.length === 0)) trackFallback('fxtwitter', provider.source, outage ? 'primary_error' : 'primary_unavailable')
        return { resource, posts: list.results, query: typed, feed, page, limit: provider.limit, nextCursor: tagCursor(provider.source, list.next), warnings: list.warnings, source: provider.source }
      } catch (error) {
        if (error === stalled || !(error instanceof ConvertError && error.code === 'search_unavailable')) throw error
        if (provider.source === 'fxtwitter' && error !== fxNoTimeline && !(error instanceof SearchAdmissionError)) await tripSearchBreaker()
        outage = error
      }
    }

    // Never overwrite a retained live page with snippets or an empty page during an outage.
    if (hasRetainedPage()) throw outage ?? new ConvertError(503, 'X search is temporarily unavailable upstream. Retry shortly.', 'search_unavailable')
    const webIndexEligible = !truthy(input.require_live) && ['latest', 'top'].includes(feed) && page === 1 && !tagged
    const firecrawl = webIndexEligible ? await import('./firecrawl.js') : undefined
    if (firecrawl?.firecrawlSearchConfigured()) {
      try {
        const posts = await firecrawl.searchFirecrawlStatuses(query, feed, limit)
        if (fxNoTimeline && posts.length === 0) return { resource, posts, query: typed, feed, page, limit, source: 'fxtwitter' }
        if (fxNoTimeline) await tripSearchBreaker()
        trackFallback(xsearchConfigured() ? 'xsearch' : 'fxtwitter', 'firecrawl', outage ? 'primary_error' : 'primary_unavailable')
        return { resource, posts, query: typed, feed, page, limit, source: 'firecrawl', degraded: true }
      } catch (error) {
        // Out of credits: answer as if the web index were not configured.
        if (!(error instanceof ConvertError && error.code === 'firecrawl_unavailable')) throw error
      }
    }
    // Without a retained page or another source, accept the ambiguous empty answer.
    // If another live source failed too, report the outage instead.
    if (fxNoTimeline && outage === fxNoTimeline) return { resource, posts: [], query: typed, feed, page, limit, source: 'fxtwitter' }
    throw outage ?? new ConvertError(503, 'X search is temporarily unavailable upstream. Retry shortly.', 'search_unavailable')
  }

  if (resource === 'replies') {
    if (!input.id || !/^\d{1,25}$/.test(input.id)) throw new ConvertError(400, '`id` must be a numeric post id.', 'invalid_option')
    if (input.cursor || page !== 1) throw new ConvertError(400, 'Replies are a bounded sample and do not support pagination.', 'invalid_option')
    const posts = await fetchFxConversationReplies(input.id, 'recency', limit, undefined, true)
    return { resource, posts, page, limit, source: 'fxtwitter' as const }
  }
  const handle = validHandle(input.handle)
  if (resource === 'profile') {
    const withReplies = truthy(input.with_replies)
    const withReposts = truthy(input.with_reposts)
    const until = input.until ? parseDateInput(input.until) : undefined
    if (input.until && !until) throw new ConvertError(400, '`until` must be an ISO date, ISO datetime, or unix timestamp.', 'invalid_option')
    const profileLookup = shareBrowseLookup(JSON.stringify(['profile', handle]), truthy(input.nocache), () => fetchFxProfile(handle))
    const listLookup = !includesPosts(input)
      ? Promise.resolve({ results: [] } as FxListResponse<FxTweet>)
      : collectProfilePosts(handle, page, input.cursor ?? undefined, until ? cursorAt(until) : undefined, limit, withReplies, withReposts, truthy(input.nocache))
    // Even two deployments can miss the same profile while serving its posts.
    // An explicit suspension or deletion still wins over stale timeline data.
    void listLookup.catch(() => {})
    const profile = await profileLookup.catch(async error => {
      if (!(error instanceof FxAccountMissingError && error.evidence === 'inferred') &&
          !(error instanceof ConvertError && ['upstream_unavailable', 'upstream_rate_limited', 'fxtwitter_network'].includes(error.code ?? ''))) throw error
      const timeline = await listLookup.catch(() => undefined)
      const author = timeline?.results.find(post => post.author?.screen_name?.toLowerCase() === handle.toLowerCase())?.author
      if (!author) throw error
      return author
    })
    // Protected timelines can return either a provider 500 or old public posts.
    if (profile.protected && includesPosts(input)) throw new FxAccountMissingError()
    const list = await listLookup
    return { resource, profile, posts: list.results, handle, page, limit, nextCursor: list.cursor?.bottom, with_replies: withReplies, with_reposts: withReposts, source: 'fxtwitter' as const }
  }

  const start = input.cursor ? (({ raw, offset }) => ({ cursor: raw, offset }))(splitOffset(input.cursor)) : undefined
  const list = await collectList(page, start, limit, cursor => shareBrowseLookup(
    JSON.stringify(['connections', handle, resource, cursor ?? '', limit]), truthy(input.nocache),
    () => fetchFxConnections(handle, resource, cursor, limit)))
  return { resource, users: list.results, handle, page, limit, nextCursor: joinOffset(list.next), source: 'fxtwitter' as const }
}

export interface BrowseOptions {
  /**
   * Whether the caller may spend quota and upstream capacity, decided by the
   * handler's front-door charge. The cache is consulted while this is pending,
   * since a lookup commits nothing; nothing is served, charged, or fetched
   * until it resolves, and a denial throws so the handler's own 429 is the
   * only answer the caller sees.
   */
  admission?: Promise<boolean>
  /**
   * Serve a cached result without waiting on `admission`, for a caller that
   * refunds hits and so must not have one refused by a spent allowance.
   */
  serveHits?: boolean
}

export async function browse(input: BrowseInput, options: BrowseOptions = {}): Promise<BrowseResult> {
  // Derived before anything can throw, so a verdict that fails while the input
  // is still being rejected below is observed here and never left unhandled.
  const admitted = options.admission?.then((allowed) => {
    if (!allowed) throw new ConvertError(429, 'Too many requests from this address. Cached responses do not count against the allowance.', 'rate_limited')
  })
  admitted?.catch(() => undefined)
  const [{ buildCacheKey, withCache, getStale }, { waitUntil }] = await Promise.all([import('./cache.js'), import('@vercel/functions')])
  const resource = input.resource as BrowseResource
  if (!['profile', 'search', 'followers', 'following', 'replies'].includes(resource)) {
    throw new ConvertError(400, 'Unsupported browse resource.', 'invalid_resource')
  }
  if (input.format && input.format !== 'markdown' && input.format !== 'json') {
    throw new ConvertError(
      400,
      'Browse `format` must be `markdown` or `json`.',
      'invalid_format',
    )
  }
  for (const name of ['include_posts', 'require_live', 'with_replies', 'with_reposts', 'full', 'nocache'] as const) {
    const value = input[name]
    if (value != null && ![true, false, 'true', 'false', '1', '0'].includes(value)) throw new ConvertError(400, `\`${name}\` must be true, false, 1, or 0.`, 'invalid_option')
  }
  for (const name of ['limit', 'page'] as const) {
    const value = input[name]
    if (value != null && !/^[1-9]\d{0,8}$/.test(String(value))) throw new ConvertError(400, `\`${name}\` must be a positive whole number.`, 'invalid_option')
  }
  const page = Math.min(positiveInt(input.page, 1), MAX_PAGE)
  const limit = Math.min(positiveInt(input.limit, DEFAULT_LIMIT), resource === 'profile' ? PROFILE_MAX_LIMIT : MAX_LIMIT)
  // Only what changes the fetched result. Presentation is applied after the
  // cache, and each resource ignores the others' parameters, so neither may
  // split one result across entries. X handles are case-insensitive.
  const search = resource === 'search'
  const connections = resource === 'followers' || resource === 'following'
  // Connection pages don't issue versioned envelopes. Traces can mask their
  // contents as REDACTED, but the providers receive the full token and fail.
  if (connections && input.cursor && /^(?:v\d+\.|REDACTED(?:@\d+)?$)/i.test(input.cursor)) {
    throw new ConvertError(400, 'Unsupported `cursor`. Pass the original nextCursor from the previous response, or omit cursor to restart from the first page.', 'invalid_option')
  }
  // Some clients copy the encoded continuation into a query builder. Only
  // unwrap the known numeric connection format, never arbitrary opaque tokens.
  if (connections && input.cursor && /^(?:\d+(?:\||%7c)\d+(?:(?:@|%40)\d+)?|%40\d+)$/i.test(input.cursor)) {
    input = { ...input, cursor: decodeURIComponent(input.cursor) }
  }
  const parts = {
    v: resource === 'profile' || connections ? 10 : 8,
    resource,
    id: resource === 'replies' ? input.id ?? '' : '',
    handle: search || resource === 'replies' ? '' : bareHandle(input.handle).toLowerCase(),
    q: search ? input.q?.trim() ?? '' : '',
    feed: search ? searchFeed(input.feed) : '',
    require_live: search && truthy(input.require_live) ? 1 : 0,
    since: search ? input.since ?? '' : '',
    until: search || resource === 'profile' ? input.until ?? '' : '',
    include_posts: resource === 'profile' && includesPosts(input) ? 1 : 0,
    replies: resource === 'profile' && truthy(input.with_replies) ? 1 : 0,
    reposts: resource === 'profile' && truthy(input.with_reposts) ? 1 : 0,
    cursor: input.cursor ?? '',
    page,
    limit,
  }
  const key = buildCacheKey(parts)
  // Search admission is caller-specific. Share settled cached content as before,
  // but never share a pending quota failure between different callers.
  const caller = input.caller ?? { kind: 'public', ip: input.ip ?? undefined }
  const flightKey = resource === 'search'
    ? JSON.stringify([caller.kind, caller.kind === 'key' ? caller.id : caller.ip ?? ''])
    : undefined
  const allowStale = search && !truthy(input.require_live) && !truthy(input.nocache)
  const liveKey = allowStale ? buildCacheKey({ ...parts, require_live: 1 }) : undefined
  const servable = (value: BrowsePayload) => !value.degraded && !value.warnings?.length && !!(value.posts?.length || value.users?.length)
  const retainedPage = () => {
    if (!liveKey) return undefined
    const ordinary = getStale<BrowsePayload>(key)
    const live = getStale<BrowsePayload>(liveKey)
    const newest = live && (!ordinary || live.storedAt > ordinary.storedAt) ? live : ordinary
    return newest && servable(newest.value) ? newest : undefined
  }
  const cached = await withCache(
    key,
    truthy(input.nocache),
    () => browseUncached(input, resource, page, limit, () => !!retainedPage()),
    (value) => (value.degraded || value.warnings?.length ? DEGRADED_TTL_MS : BROWSE_TTL_MS[resource]),
    flightKey,
    // The in-process copy is stored at once; the shared write is best-effort
    // and nothing in this response depends on it, so the caller does not wait
    // out its round trip. waitUntil keeps the function alive until it lands.
    {
      admission: admitted, defer: waitUntil, ungatedHits: options.serveHits,
      // Ordinary searches may reuse live-only results, never the other way around.
      fallback: liveKey ? { key: liveKey, derive: value => servable(value) ? value : undefined } : undefined,
      retainFor: search ? (value) => (servable(value as BrowsePayload) ? SEARCH_RETENTION_MS : undefined) : undefined,
    },
  ).catch((error: unknown) => {
    const outage = error instanceof SharedSearchCapacityError || (error instanceof ConvertError && error.code === 'search_unavailable')
    if (!allowStale || !outage) throw error
    const stale = retainedPage()
    if (!stale) throw error
    return { value: { ...stale.value, staleAt: new Date(stale.storedAt).toISOString() }, status: 'hit' as const }
  })
  // The entry may have been filled by another spelling of the handle; echo this caller's.
  const base = cached.value.handle === undefined ? cached.value : { ...cached.value, handle: validHandle(input.handle) }
  return { ...base, markdown: renderMarkdown(input, base, truthy(input.full)), cache: cached.status }
}

export function browseResponse(result: BrowseResult, asJson: boolean): { status: number; headers: Record<string, string>; body: string } {
  const headers: Record<string, string> = {
    'Content-Type': asJson ? 'application/json; charset=utf-8' : 'text/markdown; charset=utf-8',
    Vary: 'Accept',
    'X-Source': result.source,
    'X-Cache': result.cache.toUpperCase(),
    'X-Browse-Resource': result.resource,
    'X-Result-Count': String(result.posts?.length ?? result.users?.length ?? 0),
  }
  if (result.degraded) headers['X-Search-Degraded'] = 'true'
  if (result.staleAt) {
    headers['X-Search-Stale-At'] = result.staleAt
    headers['Cache-Control'] = 'no-store'
    headers['Vercel-CDN-Cache-Control'] = 'no-store'
  } else if (result.cache !== 'bypass') {
    headers['Cache-Control'] = cacheControlHeader()
    const ttl = (result.degraded || result.warnings?.length ? DEGRADED_TTL_MS : BROWSE_TTL_MS[result.resource]) / 1000
    // Only the application can label stale search results and honor require_live.
    headers['Vercel-CDN-Cache-Control'] = result.resource === 'search' ? `public, s-maxage=${ttl}` : vercelCacheControlHeader(ttl)
  }
  return { status: 200, headers, body: asJson ? JSON.stringify(result) : result.markdown }
}
