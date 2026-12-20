import { providerFetch, reportProviderResponse, trackUpstream, UPSTREAM_CANCELLED } from './server-events.js'
import { ConvertError, ParentContextThrottleError, SearchAdmissionError, noteProviderNotFound } from './errors.js'
import { matchesStatus } from './post-completeness.js'
import { admitPoolRequest, finishPoolRequest, isAccountBase, reportPoolFailure } from './pool-guard.js'
import { waitUntil } from '@vercel/functions'

/**
 * Upstream pool. `FXTWITTER_BASE_URL` is one base URL or a comma-separated
 * list (own FxEmbed deployments, the public instance last). Requests rotate
 * across the pool; a base that answers 429 sits out for its `Retry-After`,
 * so a walk keeps going on the others. Each base is capped independently by
 * FX_PER_BASE_INFLIGHT (lib/import.ts reads the pool size for its own cap).
 */
const configuredFxBases = (process.env.FXTWITTER_BASE_URL ?? '')
  .split(',').map((base) => base.trim().replace(/\/+$/, '')).filter(Boolean)
export const FX_BASES: readonly string[] = configuredFxBases.length > 0 ? configuredFxBases : ['https://api.fxtwitter.com']
// Keep the standby out of normal rotation, search queries and bulk import capacity.
const standby = process.env.FXTWITTER_BROWSE_FALLBACK?.trim().replace(/\/+$/, '')
const browseFallback = standby && !FX_BASES.includes(standby) ? standby : undefined
const coolUntil = new Map<string, number>()
/** Separate cooldown for optional parallel reply enrichment so a reply 429 never poisons mandatory parent/thread reads. */
const repliesCoolUntil = new Map<string, number>()
let rotation = 0

/** The next base that is not cooling down; the least-recently-cooled one when all are. */
export function pickFxBase(cooldownMap = coolUntil): string {
  const now = Date.now()
  const readyAt = (base: string) => Math.max(coolUntil.get(base) ?? 0, cooldownMap.get(base) ?? 0)
  for (let i = 0; i < FX_BASES.length; i += 1) {
    const base = FX_BASES[(rotation + i) % FX_BASES.length]
    if (readyAt(base) <= now) {
      rotation = (rotation + i + 1) % FX_BASES.length
      return base
    }
  }
  return [...FX_BASES].sort((a, b) => readyAt(a) - readyAt(b))[0]
}

/** The next base that is neither cooling down nor in `avoid`; nothing when every other base is cooling. */
function pickFxBaseAvoiding(avoid: readonly string[], fallback?: string): string | undefined {
  const now = Date.now()
  for (let i = 0; i < FX_BASES.length; i += 1) {
    const base = FX_BASES[(rotation + i) % FX_BASES.length]
    if (!avoid.includes(base) && (coolUntil.get(base) ?? 0) <= now) {
      rotation = (rotation + i + 1) % FX_BASES.length
      return base
    }
  }
  if (fallback && !avoid.includes(fallback) && (coolUntil.get(fallback) ?? 0) <= now) return fallback
  return undefined
}

function hasReadyBase(avoid: readonly string[], fallback?: string): boolean {
  const now = Date.now()
  return [...FX_BASES, ...(fallback ? [fallback] : [])].some((base) => !avoid.includes(base) && (coolUntil.get(base) ?? 0) <= now)
}

/** Test hook. */
export function resetFxPool(): void {
  coolUntil.clear()
  repliesCoolUntil.clear()
  rotation = 0
}
const UA = 'x-md/1.0'

export interface FxAuthor {
  id?: string
  name?: string
  screen_name?: string
  url?: string
  description?: string
  location?: string
  followers?: number
  following?: number
  likes?: number
  media_count?: number
  statuses?: number
  joined?: string
  avatar_url?: string
  banner_url?: string
  protected?: boolean
  website?: { url?: string; display_url?: string }
  verification?: { verified?: boolean; type?: string }
}

export interface FxMediaItem {
  type?: string
  url?: string
  thumbnail_url?: string
  width?: number
  height?: number
  duration?: number
  /** Normalized duration. FxTwitter sends seconds; syndication sends milliseconds. */
  duration_ms?: number
  format?: string
  bitrate?: number
  alt?: string
  altText?: string
  variants?: Array<{
    url: string
    content_type?: string
    bitrate?: number
  }>
  formats?: Array<{
    url: string
    container?: string
    codec?: string
    bitrate?: number
  }>
}

export interface FxMosaic {
  type?: string
  photos?: FxMediaItem[]
  formats?: { jpeg?: string; webp?: string }
}

export interface FxMedia {
  photos?: FxMediaItem[]
  videos?: FxMediaItem[]
  animated?: FxMediaItem[]
  mosaic?: FxMosaic
  all?: FxMediaItem[]
}

export interface FxPollChoice {
  label?: string
  count?: number
  percentage?: number
}

export interface FxPoll {
  choices?: FxPollChoice[]
  total_votes?: number
  time_left_en?: string
  ends_at?: string
}

export interface FxArticleBlock {
  type?: string
  text?: string
  depth?: number
  entityRanges?: Array<{ offset: number; length: number; key: number | string }>
  inlineStyleRanges?: Array<{ offset: number; length: number; style: string }>
  data?: { urls?: Array<{ fromIndex: number; toIndex: number; text: string }> }
}

export interface FxArticleEntity {
  type?: string
  data?: { url?: string; mediaItems?: Array<{ mediaId: string }> }
}

export interface FxArticle {
  title?: string
  preview_text?: string
  content?: {
    blocks?: FxArticleBlock[]
    entityMap?: Array<{ key: string; value: FxArticleEntity }>
  }
  media_entities?: Array<{ media_id?: string; media_info?: { original_img_url?: string } }>
  cover_media?: {
    media_info?: { original_img_url?: string }
  }
}

/** FxTwitter may return a single parent object or legacy string[] handles. */
export type FxReplyingTo =
  | string[]
  | {
      screen_name?: string
      status?: string
      url?: string
      profile_url?: string
    }
  | null

export interface FxTweet {
  type?: 'status'
  raw_text?: { text?: string; display_text_range?: number[]; facets?: Array<{ type: string; original: string; indices?: number[] }> }
  url?: string
  id?: string
  text?: string
  created_at?: string
  created_timestamp?: number
  author?: FxAuthor
  replies?: number
  retweets?: number
  reposts?: number
  likes?: number
  views?: number | null
  bookmarks?: number
  quotes?: number
  lang?: string | null
  source?: string
  replying_to?: FxReplyingTo
  replying_to_status?: string[] | null
  possibly_sensitive?: boolean
  media?: FxMedia
  quote?: FxTweet
  reposted_by?: FxAuthor | null
  article?: FxArticle
  poll?: FxPoll
  community_note?: unknown
  /** How this post relates to the status requested by the caller. */
  context?: 'parent' | 'post' | 'thread' | 'reply'
}

interface FxApiResponse {
  code?: number
  message?: string
  tweet?: FxTweet
  status?: FxTweet
  thread?: FxTweet[]
}

interface FxConversationResponse {
  results?: FxTweet[]
  tweets?: FxTweet[]
  conversation?: FxTweet[]
  replies?: FxTweet[] | null
}

export interface FxCursor {
  top?: string
  bottom?: string
}

export interface FxListResponse<T> {
  results: T[]
  cursor?: FxCursor
  /** Upstream requests it took to get this page (short-page retries, see fetchFxProfileStatuses). */
  attempts?: number
  /**
   * Search only: FxTwitter answered `{code:404, results:[]}`, meaning X gave it no
   * timeline. That is either a query X could not run or FxTwitter's own session
   * failure (FxEmbed#2303), so the empty page is not proof of either.
   */
  noTimeline?: boolean
}

function normalizeMediaItem(item: FxMediaItem): FxMediaItem {
  const formatVariants = item.formats?.filter((format) => format.url).map((format) => ({
    url: format.url,
    content_type: format.container?.includes('/')
      ? format.container
      : format.container === 'mp4'
      ? 'video/mp4'
      : format.container === 'webm'
        ? 'video/webm'
        : format.container === 'm3u8'
          ? 'application/vnd.apple.mpegurl'
          : undefined,
    bitrate: format.bitrate,
  }))
  return {
    ...item,
    alt: item.alt ?? item.altText,
    duration_ms: item.duration_ms ?? (item.duration != null ? item.duration * 1000 : undefined),
    variants: item.variants ?? formatVariants,
  }
}

function normalizeMedia(media?: FxMedia): FxMedia | undefined {
  if (!media || Object.keys(media).length === 0) return undefined
  const map = (items?: FxMediaItem[]) => items?.map(normalizeMediaItem)
  return {
    ...media,
    photos: map(media.photos),
    videos: map(media.videos),
    animated: map(media.animated),
    all: map(media.all),
    mosaic: media.mosaic ? { ...media.mosaic, photos: map(media.mosaic.photos) } : undefined,
  }
}

function normalizeTweet(raw: FxTweet): FxTweet {
  return {
    ...raw,
    retweets: raw.retweets ?? raw.reposts,
    media: normalizeMedia(raw.media),
    quote: raw.quote ? normalizeTweet(raw.quote) : undefined,
  }
}

function pickTweet(data: FxApiResponse): FxTweet | undefined {
  const raw = data.status ?? data.tweet
  return raw ? normalizeTweet(raw) : undefined
}

/** `Retry-After` is delay-seconds or an HTTP-date (RFC 9110 §10.2.3); both become whole seconds. */
export function retryAfterSeconds(header: string | null): number | undefined {
  const raw = header?.trim()
  if (!raw) return undefined
  if (/^\d+$/.test(raw)) return Number.parseInt(raw, 10) || undefined
  const at = Date.parse(raw)
  if (!Number.isFinite(at)) return undefined
  return Math.max(1, Math.ceil((at - Date.now()) / 1000))
}

class FxResponseError extends ConvertError {
  readonly upstreamStatus: number

  constructor(upstreamStatus: number, message: string, code: string, retryAfter?: number) {
    super(502, message, code, retryAfter)
    this.upstreamStatus = upstreamStatus
  }
}

const FX_FETCH_TIMEOUT_MS = 12_000

function fxFetchJson<T>(
  path: string,
  signal?: AbortSignal,
  base = pickFxBase(),
  cooldownMap: Map<string, number> = coolUntil,
  timeoutMs = FX_FETCH_TIMEOUT_MS,
  bulk = false,
): Promise<T> {
  const guarded = isAccountBase(base)
  const result = readFxJson<T>(path, signal, base, cooldownMap, timeoutMs, bulk, guarded)
  // Register before admission resolves so a disconnect cannot strand a ticket.
  if (guarded && process.env.XMD_WORKER === '1') waitUntil(result.catch(() => {}))
  return result
}

async function readFxJson<T>(
  path: string, signal: AbortSignal | undefined, base: string,
  cooldownMap: Map<string, number>, timeoutMs: number, bulk: boolean, guarded: boolean,
): Promise<T> {
  let response: Response
  const search = path.startsWith('2/search?')
  const remaining = Math.ceil((Math.max(coolUntil.get(base) ?? 0, cooldownMap.get(base) ?? 0) - Date.now()) / 1000)
  if (remaining > 0 && search) throw new SearchAdmissionError(remaining)
  if (remaining > 0) throw new ConvertError(503, 'The data source is cooling down. Retry after the indicated delay.', 'upstream_rate_limited', remaining)
  signal?.throwIfAborted()
  const ticket = guarded && await admitPoolRequest('fx', bulk, ms => abortableDelay(ms, signal))
  if (guarded && !ticket) {
    signal?.throwIfAborted()
    if (search) throw new SearchAdmissionError(60)
    throw new ConvertError(503, 'The data source is temporarily unavailable.', 'upstream_unavailable', 60)
  }
  const timeout = AbortSignal.timeout(timeoutMs)
  try {
    signal?.throwIfAborted()
    response = await providerFetch('fxtwitter', `${base}/${path}`, {
      headers: { Accept: 'application/json', 'User-Agent': UA },
      signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
    })
  } catch (error) {
    if (ticket) waitUntil(finishPoolRequest(ticket))
    if (signal?.aborted) throw signal.reason ?? error
    // A shortened caller timeout caps one conversion's slice without proving the
    // base is broken, so only the full upstream timeout cools down the pool.
    const tightenedTimeout = timeoutMs < FX_FETCH_TIMEOUT_MS && timeout.aborted
    if (guarded && !tightenedTimeout && !search) waitUntil(reportPoolFailure('fx', 'unavailable'))
    // A base that cannot be reached or times out sits out like one answering 5xx,
    // so the rest of the pool stops sending it traffic.
    if (!tightenedTimeout && (FX_BASES.length > 1 || base === browseFallback)) {
      cooldownMap.set(base, Math.max(cooldownMap.get(base) ?? 0, Date.now() + FX_UPSTREAM_ERROR_COOLDOWN_MS))
    }
    throw new ConvertError(502, 'Failed to reach FxTwitter API.', 'fxtwitter_network')
  }

  // This describes the credential used by the Worker, never a suspended
  // profile being looked up. A normal profile 404 must not trip the pool.
  if (ticket && response.headers.get('x-xmd-pool-suspended') === '1') {
    await finishPoolRequest(ticket, true)
    throw new ConvertError(503, 'The data source is temporarily unavailable.', 'upstream_unavailable', 60)
  }
  if (ticket) waitUntil(finishPoolRequest(ticket))
  if (response.status === 429) {
    const retryAfter = retryAfterSeconds(response.headers.get('retry-after')) ?? 5
    // Search has its own shared breaker in browse.ts.
    if (guarded && search) throw new ConvertError(503, 'Search is rate limited.', 'upstream_rate_limited', retryAfter)
    if (guarded) await reportPoolFailure('fx', 'throttled', retryAfter)
    const now = Date.now()
    const deadline = Math.max(cooldownMap.get(base) ?? 0, now + retryAfter * 1000)
    cooldownMap.set(base, deadline)
    // With more than one base the caller can retry at once on another one.
    throw new ConvertError(503, 'FxTwitter is rate limiting x.md right now.', 'upstream_rate_limited', FX_BASES.length > 1 || base === browseFallback ? 0 : Math.ceil((deadline - now) / 1000))
  }
  // A self-hosted instance whose accounts are exhausted answers 5xx rather than
  // 429; in a pool that base sits out briefly and the page moves to the next one.
  // Search has its own breaker. A search-only outage must not disable profile reads.
  const searchOnly = search && !response.headers.has('retry-after')
  if (guarded && response.status >= 500 && !searchOnly) await reportPoolFailure('fx', 'unavailable', retryAfterSeconds(response.headers.get('retry-after')))
  if (response.status >= 500 && (FX_BASES.length > 1 || base === browseFallback) && !searchOnly) {
    cooldownMap.set(base, Math.max(cooldownMap.get(base) ?? 0, Date.now() + Math.max(FX_UPSTREAM_ERROR_COOLDOWN_MS, (retryAfterSeconds(response.headers.get('retry-after')) ?? 0) * 1000)))
    throw new ConvertError(503, 'The data source is temporarily unavailable.', 'upstream_rate_limited', 0)
  }

  if (response.status >= 500) throw new ConvertError(503, 'The data source is temporarily unavailable.', 'upstream_unavailable', retryAfterSeconds(response.headers.get('retry-after')) ?? 30)
  let data: FxApiResponse
  try { data = await response.json() as FxApiResponse } catch {
    if (signal?.aborted) throw signal.reason
    throw new FxResponseError(response.status, 'The data source returned an invalid response.', 'partial_upstream_failure', 10)
  }
  if (!data || typeof data !== 'object' || Array.isArray(data)) {
    throw new FxResponseError(response.status, 'The data source returned an invalid response.', 'partial_upstream_failure', 10)
  }

  if (data.message === 'PRIVATE_TWEET') {
    throw new ConvertError(404, 'Post is private and cannot be fetched.', 'private_tweet')
  }

  if (data.code === 404 || data.message === 'NOT_FOUND') {
    // "User not found" is also returned during provider outages. It does not
    // establish that X deleted, suspended, or protected the account, unless the
    // base says X itself gave the reason: `suspended`, or `not_found` from our
    // FxEmbed fork, which sets it only when X answered cleanly with no user.
    if (/^2\/profile\/[^/?]+(?:\/(?:followers|following))?(?:\?|$)/.test(path)) {
      const reason = (data as { reason?: unknown }).reason
      if (reason === 'not_found' || reason === 'suspended') throw new FxAccountMissingError()
      throw new FxProfileMissError(base)
    }
    throw new ConvertError(404, 'Post not found or unavailable.', 'not_found')
  }

  if (!response.ok || (data.code && data.code >= 400)) {
    throw new FxResponseError(
      response.ok ? data.code ?? response.status : response.status,
      `FxTwitter API error: ${data.message ?? response.status}.`,
      'fxtwitter_error',
    )
  }

  // A valid empty list is not an outage; a missing expected payload is.
  if (path.startsWith('2/status/') && !data.status && !data.tweet) reportProviderResponse(response, 'empty_response')
  else if (/^2\/profile\/[^/?]+$/.test(path) && !(data as { user?: unknown }).user) reportProviderResponse(response, 'empty_response')
  else if ((path.startsWith('2/search?') || /^2\/profile\/[^/]+\/(statuses|followers|following)/.test(path)) && !Array.isArray((data as { results?: unknown }).results)) {
    reportProviderResponse(response, 'parse_failure')
    throw new ConvertError(502, 'The data source omitted the requested list.', 'partial_upstream_failure', 10)
  }

  return data as T
}

function encodeQuery(params: Record<string, string | number | undefined>): string {
  const query = new URLSearchParams()
  for (const [key, value] of Object.entries(params)) {
    if (value !== undefined && value !== '') query.set(key, String(value))
  }
  return query.toString()
}

/** A profile NOT_FOUND from one base, which alone says nothing about the account. */
class FxProfileMissError extends ConvertError {
  readonly base: string

  constructor(base: string) {
    super(503, 'X profile could not be resolved upstream. Retry shortly.', 'upstream_unavailable', 30)
    this.base = base
  }
}

/** The profile endpoint's spurious NOT_FOUND, which says nothing about the account. */
export function isFxProfileMiss(error: unknown): boolean {
  return error instanceof ConvertError && error.code === 'upstream_unavailable' && error.message.startsWith('X profile')
}

/**
 * A failure that is about the base that answered, not the request: a miss, a
 * pooled base's 429 or 5xx (sent with no wait, see fxFetchJson), or a base that
 * could not be reached. Another base may well serve the same request.
 */
export function isFxBaseFailure(error: unknown): boolean {
  return isFxProfileMiss(error) || (error instanceof ConvertError && (error.code === 'fxtwitter_network' || (error.code === 'upstream_rate_limited' && error.retryAfter === 0)))
}

/**
 * The account does not exist when two different bases both say so. A lone
 * NOT_FOUND also shows up in provider outages, but separate deployments on
 * separate accounts agreeing is what a missing or suspended account looks like.
 */
export function confirmedProfileMiss(errors: readonly unknown[]): ConvertError | undefined {
  const bases = new Set(errors.flatMap((error) => error instanceof FxProfileMissError ? [error.base] : []))
  return bases.size > 1 ? new FxAccountMissingError('inferred') : undefined
}

/** A 404 for an account X confirmed missing, or that two bases agree is missing. */
export class FxAccountMissingError extends ConvertError {
  readonly evidence: 'explicit' | 'inferred'

  constructor(evidence: 'explicit' | 'inferred' = 'explicit') {
    super(404, 'The X account is missing or unavailable. It may be suspended, renamed, protected, or never have existed.', 'not_found')
    this.evidence = evidence
  }
}

/** Once every request has failed, a confirmed miss is the error to report over another base's failure. */
export function isFxAccountMissing(error: unknown): boolean {
  return error instanceof FxAccountMissingError
}

/** Bases one profile lookup may ask before it reports the failure. */
const FX_PROFILE_TRIES = 3

/**
 * Each failure that is about the base moves to a base not yet asked, so one bad
 * deployment never surfaces as a 503. A lone base gets one more try after a
 * short pause, which recovers its intermittent NOT_FOUND. `retry: false` makes
 * one request and leaves all of this to the caller (lib/import.ts sends its own copies).
 * `asked` is shared by those copies, so each one starts on a base none has asked yet.
 */
export async function fetchFxProfile(handle: string, signal?: AbortSignal, retry = true, asked: string[] = []): Promise<FxAuthor> {
  const tried: string[] = []
  const errors: unknown[] = []
  let base = pickFxBaseAvoiding(asked) ?? pickFxBase()
  asked.push(base)
  for (;;) {
    tried.push(base)
    try {
      const data = await fxFetchJson<{ user?: FxAuthor }>(`2/profile/${encodeURIComponent(handle)}`, signal, base, coolUntil, undefined, !retry)
      if (!data.user) throw new ConvertError(503, 'X profile could not be resolved upstream. Retry shortly.', 'upstream_unavailable', 30)
      return data.user
    } catch (error) {
      errors.push(error)
      if (isFxAccountMissing(error)) throw error
      const missing = confirmedProfileMiss(errors)
      if (!retry || tried.length >= FX_PROFILE_TRIES || !isBrowseFailure(error)) throw missing ?? error
      const other = missing ? availableStandby(tried) : pickFxBaseAvoiding(tried, browseFallback)
      if (other) base = other
      else if (missing) throw missing
      else if (tried.length === 1 && isFxProfileMiss(error)) await abortableDelay(250, signal)
      else throw error
    }
  }
}

export interface FxProfileStatusesOptions {
  /** Interactive profile reads may use the standby. Bulk walks stay on the main pool. */
  browse?: boolean
  /** Include the account's replies (X's "Tweets & replies" timeline). Default false. */
  withReplies?: boolean
  /**
   * Re-request a page that came back suspiciously short. X's timeline backend is
   * bimodal: the same cursor answers with a full page (~30) or with 0–1 items, and
   * the short answer is a transient miss, not the end of the timeline. Default 0.
   */
  retries?: number
  /**
   * Copies of the request in flight at once (default 1). A short answer is a
   * per-request coin flip, and it is also the slow one (≥ 2.3 s against a
   * ~1.6 s median for a full page, measured 2026-10-13), so a second copy sent
   * up front usually lands a full page before the first could even come back
   * short. The first copy makes exactly the attempts an unhedged fetch would,
   * one after another; the others retry alongside it until it ends. A cursor
   * X keeps failing for a few seconds outlasts attempts spent side by side, so
   * sharing one budget between copies would lose pages a plain fetch keeps. The
   * first full page wins; without one the first copy's outcome stands. A copy
   * that loses is left to finish rather than aborted, since an abort reads as
   * an upstream timeout in the provider metrics.
   */
  hedge?: number
  /** Runs each upstream request; lets the caller cap requests in flight across pages. */
  gate?: <T>(request: () => Promise<T>) => Promise<T>
  /** Cancels the request and any retry wait. */
  signal?: AbortSignal
}

/** A page this short is treated as an upstream miss when retries are allowed. */
export const FX_SHORT_PAGE = 8
/** Upstream 429s a page may wait out before the import gives up on it. */
const FX_THROTTLE_WAITS = 3
/** How long a pooled base sits out after answering 5xx. */
const FX_UPSTREAM_ERROR_COOLDOWN_MS = 60_000

function abortableDelay(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) return reject(signal.reason)
    const timer = setTimeout(() => { signal?.removeEventListener('abort', onAbort); resolve() }, ms)
    const onAbort = () => { clearTimeout(timer); reject(signal?.reason) }
    signal?.addEventListener('abort', onAbort, { once: true })
  })
}

export async function fetchFxProfileStatuses(
  handle: string,
  cursor?: string,
  count = 20,
  options: FxProfileStatusesOptions = {},
): Promise<FxListResponse<FxTweet>> {
  const query = encodeQuery({ cursor, count, with_replies: options.withReplies ? 'true' : 'false' })
  const path = `2/profile/${encodeURIComponent(handle)}/statuses?${query}`
  const attempts = 1 + Math.max(0, options.retries ?? 0)
  const fallback = options.browse ? browseFallback : undefined
  const gate = options.gate ?? ((request) => request())
  const signal = options.signal
  signal?.throwIfAborted()
  type Outcome = { kind: 'full'; page: FxListResponse<FxTweet> } | { kind: 'short'; best: FxListResponse<FxTweet> } | { kind: 'missed' } | { kind: 'error'; error: unknown } | { kind: 'stopped' }
  let requests = 0
  // A full page arrived or the caller gave up: no copy sends another request.
  let won = false
  let firstEnded = false
  // One copy: the plain fetch's loop. A copy after the first stops once the
  // first has ended, and steps aside rather than wait out a cooling base, as
  // it would only add to the load that base is shedding.
  const copy = async (extra: boolean): Promise<Outcome> => {
    let best: FxListResponse<FxTweet> = { results: [] }
    const missed: string[] = []
    let throttled = 0
    for (let attempt = 0; attempt < attempts; attempt += 1) {
      if (won || (extra && (firstEnded || !FX_BASES.some((base) => (coolUntil.get(base) ?? 0) <= Date.now())))) return { kind: 'stopped' }
      let data: Partial<FxListResponse<FxTweet>> | undefined
      let base: string | undefined
      try {
        data = await gate(async () => {
          if (won) return undefined
          base = pickFxBaseAvoiding(missed, fallback) ?? pickFxBaseAvoiding([], fallback) ?? pickFxBase()
          requests += 1
          return fxFetchJson<Partial<FxListResponse<FxTweet>>>(path, signal, base, coolUntil, undefined, !options.browse)
        })
      } catch (error) {
        // FxTwitter intermittently answers NOT_FOUND for a valid timeline cursor.
        // This does not mean the profile or any post vanished: retry the same page.
        if (fallback && base && isBrowseFailure(error) && attempt + 1 < attempts && !missed.includes(fallback) && base !== fallback) {
          missed.push(base)
          continue
        }
        if (error instanceof ConvertError && error.code === 'not_found') {
          if (base) missed.push(base)
          // A first page tries each ready base once; a cooling base would only answer "cooling down".
          if (attempt + 1 < attempts && (cursor || hasReadyBase(missed, fallback))) continue
          // Bulk walks must still see a missing page so the import reports truncation.
          if (options.browse && best.results.length) return { kind: 'short', best }
          if (!cursor) return { kind: 'error', error: new ConvertError(503, 'X profile timeline could not be resolved upstream. Retry shortly.', 'upstream_unavailable', 30) }
          return { kind: 'missed' }
        }
        // A throttled page is worth a short wait when the caller asked for retries;
        // the loop still ends with the error so a hard limit surfaces as 503.
        if (!extra && error instanceof ConvertError && error.code === 'upstream_rate_limited' && options.retries && (error.retryAfter ?? 0) <= 10 && throttled < FX_THROTTLE_WAITS) {
          throttled += 1
          attempt -= 1
          try {
            if (error.retryAfter) await abortableDelay(error.retryAfter * 1000, signal)
          } catch (aborted) {
            return { kind: 'error', error: aborted }
          }
          continue
        }
        return { kind: 'error', error }
      }
      if (!data) return { kind: 'stopped' }
      let page: FxListResponse<FxTweet>
      try {
        page = { results: (data.results ?? []).map(normalizeTweet), cursor: data.cursor, attempts: requests }
      } catch (error) {
        return { kind: 'error', error }
      }
      if (page.results.length >= FX_SHORT_PAGE) return { kind: 'full', page }
      if (page.results.length >= best.results.length) best = page
    }
    return { kind: 'short', best }
  }
  return new Promise<FxListResponse<FxTweet>>((resolve, reject) => {
    let settled = false
    const settle = (finish: () => void) => {
      if (settled) return
      settled = true
      won = true
      signal?.removeEventListener('abort', onAbort)
      finish()
    }
    const onAbort = () => settle(() => reject(signal?.reason))
    signal?.addEventListener('abort', onAbort, { once: true })
    const first = copy(false).then((outcome) => {
      firstEnded = true
      return outcome
    })
    const copies = [first, ...Array.from({ length: Math.max(1, options.hedge ?? 1) - 1 }, () => copy(true))]
    for (const run of copies) void run.then((outcome) => { if (outcome.kind === 'full') settle(() => resolve({ ...outcome.page, attempts: requests })) })
    // No copy brought a full page: the first copy decides, as the plain fetch
    // would have, between its error, a NOT_FOUND and the best short page.
    void Promise.all(copies).then((outcomes) => {
      const [outcome] = outcomes
      if (outcome.kind === 'error') return settle(() => reject(outcome.error))
      if (outcome.kind === 'missed') return settle(() => reject(new ConvertError(502, 'X timeline page could not be resolved upstream.', 'partial_upstream_failure', 10)))
      let best: FxListResponse<FxTweet> = { results: [] }
      for (const other of outcomes) if (other.kind === 'short' && other.best.results.length >= best.results.length) best = other.best
      settle(() => resolve({ ...best, attempts: requests }))
    })
  })
}

export async function searchFxStatuses(
  queryText: string,
  feed: string,
  cursor?: string,
  count = 20,
): Promise<FxListResponse<FxTweet>> {
  const query = encodeQuery({ q: queryText, feed, cursor, count })
  const started = performance.now()
  let data: Partial<FxListResponse<FxTweet>>
  try {
    data = await fxFetchJson<Partial<FxListResponse<FxTweet>>>(`2/search?${query}`)
  } catch (error) {
    if (error instanceof SearchAdmissionError) throw error
    // FxTwitter answers `{code:404, results:[]}` when X's SearchTimeline gives it no
    // timeline at all. That can be its own session failure (FxEmbed#2303), but a
    // caller can provoke it too, so it comes back as an empty page and the caller
    // decides whether it was an outage. Only a 5xx is an outage on its own.
    if (error instanceof ConvertError && error.code === 'not_found') {
      trackUpstream('fxtwitter', 'empty_response', 404, started)
      return { results: [], noTimeline: true }
    }
    if (error instanceof ConvertError && error.status >= 500) {
      throw new ConvertError(503, 'X search is temporarily unavailable upstream. Retry shortly.', 'search_unavailable', error.retryAfter)
    }
    throw error
  }
  return { results: (data.results ?? []).map(normalizeTweet), cursor: data.cursor }
}

/**
 * How long a connections page may take before a second copy of the request
 * goes to the next base in the pool. A follower list is exactly one such page
 * and FxTwitter's list pages have a long tail (0.6 s to 4 s for the same page,
 * measured 2026-10-13), so that tail is the list's latency. The first good
 * answer wins. A lone base is never asked twice: the hedge exists to route
 * around a slow instance, not to double load.
 */
export const FX_CONNECTIONS_HEDGE_MS = 800
/** Hedge delay for status/thread reads across pooled bases: fast bases answer in ~450 ms, slow ones route around. */
export const FX_STATUS_HEDGE_MS = 490

function availableStandby(asked: readonly string[]): string | undefined {
  if (browseFallback && !asked.includes(browseFallback) && (coolUntil.get(browseFallback) ?? 0) <= Date.now()) return browseFallback
  return undefined
}

function isBrowseFailure(error: unknown): boolean {
  return isFxBaseFailure(error) || (!!browseFallback && error instanceof ConvertError &&
    (error.code === 'upstream_unavailable' || error.code === 'upstream_rate_limited'))
}

/**
 * Run `attempt` on the next base and, if it has not answered after `delayMs`,
 * run it again on another base that is not cooling down. The first fulfilment
 * wins and cancels any slower in-flight copies with UPSTREAM_CANCELLED (so they
 * are not logged as timeouts and do not keep serverless functions open).
 * A failure before the hedge fires sends the hedge at once when it is about the
 * base (see isFxBaseFailure) and is reported at once otherwise; once both are in
 * flight the first failure is reported only if the other fails too, unless both
 * bases agree the account does not exist. When no other base is available the
 * hedge does not fire: a second copy on the same base would be a duplicate, not
 * a route around it.
 */
async function hedged<T>(
  attempt: (base: string, signal: AbortSignal) => Promise<T>,
  delayMs: number,
  postError?: (first: string, primaryError: unknown, backupError?: unknown) => unknown,
  callerSignal?: AbortSignal,
): Promise<T> {
  callerSignal?.throwIfAborted()
  const first = (postError ? pickFxBaseAvoiding([], browseFallback) : undefined) ?? pickFxBase()
  if (FX_BASES.length < 2 && !browseFallback) {
    return attempt(first, callerSignal ?? new AbortController().signal)
  }
  return new Promise<T>((resolve, reject) => {
    const failures = new Map<string, unknown>()
    const controllers = new Map<string, AbortController>()
    let started = 0
    let timer: ReturnType<typeof setTimeout> | undefined
    let settled = false
    const asked = [first]
    const cancelOthers = (winnerBase?: string) => {
      for (const [b, ctrl] of controllers) {
        if (b !== winnerBase && !ctrl.signal.aborted) ctrl.abort(UPSTREAM_CANCELLED)
      }
    }
    const cleanup = () => {
      if (timer) {
        clearTimeout(timer)
        timer = undefined
      }
      callerSignal?.removeEventListener('abort', onCallerAbort)
    }
    const onCallerAbort = () => {
      if (settled) return
      settled = true
      cleanup()
      cancelOthers()
      reject(callerSignal?.reason)
    }
    callerSignal?.addEventListener('abort', onCallerAbort, { once: true })
    const canFailover = postError ? isFxPostReadFailure : isBrowseFailure
    const hedge = () => {
      timer = undefined
      if (settled || asked.length >= (postError ? 2 : FX_PROFILE_TRIES)) return
      // A slow primary can race another primary. Only failures justify standby traffic.
      const standbyForFailure = failures.size ? browseFallback : undefined
      const other = !postError && confirmedProfileMiss([...failures.values()])
        ? availableStandby(asked)
        : pickFxBaseAvoiding(asked, standbyForFailure)
      if (other) {
        asked.push(other)
        run(other)
      }
    }
    const run = (base: string) => {
      started += 1
      const ctrl = new AbortController()
      controllers.set(base, ctrl)
      const attemptSignal = callerSignal ? AbortSignal.any([callerSignal, ctrl.signal]) : ctrl.signal
      attempt(base, attemptSignal).then(
        (value) => {
          if (settled) return
          settled = true
          cleanup()
          cancelOthers(base)
          resolve(value)
        },
        (error: unknown) => {
          if (settled) return
          if (callerSignal?.aborted) {
            onCallerAbort()
            return
          }
          if (isFxAccountMissing(error) || (error instanceof ConvertError && error.code === 'private_tweet')) {
            settled = true
            cleanup()
            cancelOthers(base)
            reject(error)
            return
          }
          failures.set(base, error)
          if (timer) {
            clearTimeout(timer)
            // The first base failed in a way another base may not: ask it now.
            if (canFailover(error)) hedge()
            else timer = undefined
          } else if (failures.size === started && canFailover(error)) {
            // Every base asked so far failed on its own account: try one more.
            hedge()
          }
          if (failures.size === started) {
            settled = true
            cleanup()
            if (postError) reject(postError(first, failures.get(first), failures.get(asked[1])))
            else reject(confirmedProfileMiss([...failures.values()]) ?? failures.values().next().value)
          }
        },
      )
    }
    run(first)
    timer = setTimeout(hedge, delayMs)
  })
}

// The first field reaches zero at the end. The second keeps changing even
// when every subsequent page is empty, so cursor equality cannot stop the walk.
const CONNECTION_END = /^0\|\d+$/

export async function fetchFxConnections(
  handle: string,
  relation: 'followers' | 'following',
  cursor?: string,
  count = 20,
): Promise<FxListResponse<FxAuthor>> {
  if (cursor && CONNECTION_END.test(cursor)) return { results: [] }
  const query = encodeQuery({ cursor, count })
  const path = `2/profile/${encodeURIComponent(handle)}/${relation}?${query}`
  const data = await hedged((base, signal) => fxFetchJson<Partial<FxListResponse<FxAuthor>>>(path, signal, base), FX_CONNECTIONS_HEDGE_MS)
  if (data.cursor?.bottom && CONNECTION_END.test(data.cursor.bottom)) delete data.cursor.bottom
  return { results: data.results ?? [], cursor: data.cursor }
}

class FxPostPayloadMissingError extends ConvertError {
  constructor() {
    super(404, 'Post not found.', 'not_found')
  }
}

function isFxPostReadFailure(error: unknown): boolean {
  if (error instanceof FxResponseError) {
    const status = error.upstreamStatus
    return status === 404 || status === 408 || status === 429 || status >= 500 ||
      (status >= 200 && status < 300 && error.code === 'partial_upstream_failure')
  }
  return error instanceof ConvertError && (
    error.code === 'fxtwitter_network' ||
    error.code === 'upstream_unavailable' ||
    error.code === 'upstream_rate_limited' ||
    error.code === 'not_found'
  )
}

export interface FxPostReadOptions {
  /** Cancels the read and prevents a backup retry once the caller's deadline has passed. */
  signal?: AbortSignal
  /** Per-attempt ceiling in milliseconds (defaults to 12 s). */
  timeoutMs?: number
  /** Total ceiling across primary + optional backup attempt; halved only when a backup base is available. */
  budgetMs?: number
}

async function readFxPost<T>(
  path: string,
  getPost: (data: FxApiResponse) => T | undefined,
  knownParent = false,
  options: FxPostReadOptions = {},
): Promise<T> {
  options.signal?.throwIfAborted()
  const now = Date.now()
  const readyCount = [...FX_BASES, ...(browseFallback ? [browseFallback] : [])]
    .filter((base) => (coolUntil.get(base) ?? 0) <= now).length
  const hasSecond = readyCount >= 2
  const attemptTimeoutMs = options.budgetMs === undefined
    ? options.timeoutMs
    : Math.min(
      options.timeoutMs ?? FX_FETCH_TIMEOUT_MS,
      Math.max(1, hasSecond ? Math.ceil(options.budgetMs / 2) : options.budgetMs),
    )
  const read = async (base: string, signal: AbortSignal) => {
    const post = getPost(await fxFetchJson<FxApiResponse>(path, signal, base, coolUntil, attemptTimeoutMs))
    if (post === undefined) throw new FxPostPayloadMissingError()
    return post
  }
  return hedged(read, FX_STATUS_HEDGE_MS, (first, error, backupError) => {
    if (backupError === undefined) {
      if (knownParent && error instanceof ConvertError && error.code === 'not_found' &&
        (browseFallback || FX_BASES.some((base) => base !== first))) {
        return new ConvertError(503, 'Another FxTwitter base could not confirm that the parent is missing. Retry shortly.', 'upstream_unavailable', 30)
      }
      return error
    }
    if (!isFxPostReadFailure(error)) return error
    if (path.startsWith('2/thread/') && error instanceof FxPostPayloadMissingError &&
      isFxPostReadFailure(backupError)) {
      noteProviderNotFound(error, [backupError])
      return error
    }
    // A miss must not hide an earlier outage.
    if (backupError instanceof ConvertError && backupError.code === 'not_found' &&
      error instanceof ConvertError && error.code !== 'not_found') return error
    return backupError
  }, options.signal)
}

export async function fetchFxStatus(id: string, knownParent = false, options: FxPostReadOptions = {}): Promise<FxTweet> {
  return readFxPost(`2/status/${encodeURIComponent(id)}`, pickTweet, knownParent, options)
}

/** The known parent could not be fetched; retry rather than drop the context. */
function parentContextError(error: unknown): ParentContextThrottleError {
  if (error instanceof ConvertError && error.code === 'upstream_rate_limited') return new ParentContextThrottleError(error)
  const retryAfter = error instanceof ConvertError && error.retryAfter ? error.retryAfter : 30
  return new ParentContextThrottleError(new ConvertError(502, 'The parent post could not be fetched, so the thread context would be incomplete. Retry shortly.', 'upstream_error', retryAfter))
}

export function getParentStatusId(tweet: FxTweet): string | undefined {
  const replyingTo = tweet.replying_to
  if (replyingTo && !Array.isArray(replyingTo)) {
    const status = replyingTo.status
    if (status) return String(status)
  }

  const fromStatus = tweet.replying_to_status?.[0]
  if (fromStatus) return String(fromStatus)

  return undefined
}

/** Walk parent replies from root through the given status id (inclusive). */
export async function fetchFxConversationChain(
  id: string,
  focal?: FxTweet,
  options: FxPostReadOptions = {},
): Promise<FxTweet[]> {
  const seeded = matchesStatus(focal, id)
  const walked: FxTweet[] = seeded ? [focal] : []
  const seen = new Set<string>(seeded ? [id] : [])
  let currentId: string | undefined = seeded ? getParentStatusId(focal) : id

  while (currentId && walked.length < 100) {
    if (seen.has(currentId)) break
    seen.add(currentId)

    const hasContext = walked.length > 0
    try {
      options.signal?.throwIfAborted()
      const tweet = await fetchFxStatus(currentId, walked.length > 0, options)
      walked.push(tweet)
      if (!matchesStatus(tweet, currentId)) {
        throw new ConvertError(502, 'Provider did not return the requested parent post.', 'fxtwitter_mismatched_post')
      }
      currentId = getParentStatusId(tweet)
    } catch (error) {
      if (error instanceof ConvertError && error.code === 'private_tweet') throw error
      // Only a missing parent ends the chain. A throttled, failing or unreachable
      // provider says nothing about the parent: surface a retryable failure
      // instead of returning a complete-looking, truncated thread.
      if (error instanceof ConvertError && error.code === 'not_found') break
      if (!hasContext) throw error
      throw parentContextError(error)
    }
  }

  walked.reverse()
  return walked
}

export async function fetchFxThread(id: string, options: FxPostReadOptions = {}): Promise<FxTweet[]> {
  try {
    return await readFxPost(`2/thread/${encodeURIComponent(id)}`, (data) => {
      if (Array.isArray(data.thread) && data.thread.length > 0) return data.thread.map(normalizeTweet)
      // The thread endpoint also returns the focal status when no thread is available.
      const tweet = pickTweet(data)
      return tweet?.id === id ? [tweet] : undefined
    }, false, options)
  } catch (error) {
    if (!(error instanceof FxPostPayloadMissingError)) throw error
    return [await fetchFxStatus(id, false, options).catch(statusError => {
      noteProviderNotFound(statusError, [error])
      throw statusError
    })]
  }
}

export type FxReplyRanking = 'likes' | 'recency'

/** Fetch ranked replies from FxTwitter's v2 conversation endpoint. */
export async function fetchFxConversationReplies(
  id: string,
  rankingMode: FxReplyRanking = 'likes',
  limit = 10,
  signal?: AbortSignal,
  /** Browse can try another primary; conversions only retry on the standby while budget remains. */
  retry: boolean | { standbyWithin: () => number } = false,
  /** Optional parallel enrichment isolates its 429 cooldown so it cannot poison mandatory thread/parent reads. */
  isolateCooldown = false,
): Promise<FxTweet[]> {
  const query = encodeQuery({ ranking_mode: rankingMode })
  const path = `2/conversation/${encodeURIComponent(id)}?${query}`
  const cooldownMap = isolateCooldown ? repliesCoolUntil : coolUntil
  const asked: string[] = []
  let base = pickFxBase(cooldownMap)
  let data: FxConversationResponse
  for (;;) {
    asked.push(base)
    try {
      data = await fxFetchJson<FxConversationResponse>(path, signal, base, cooldownMap)
      break
    } catch (error) {
      // A deployment can report every conversation missing during a session outage.
      if (!retry || signal?.aborted || !(isBrowseFailure(error) || (error instanceof ConvertError && error.code === 'not_found'))) throw error
      if (retry !== true && (!browseFallback || retry.standbyWithin() <= 0)) throw error
      const other = retry === true && asked.length === 1
        ? pickFxBaseAvoiding(asked, browseFallback)
        : availableStandby(asked)
      if (!other) throw error
      base = other
    }
  }
  const results = (data.replies ?? data.results ?? data.tweets ?? data.conversation ?? [])
    .map(normalizeTweet)
    .filter((tweet) => getParentStatusId(tweet) === id)
  const timestamp = (tweet: FxTweet) => tweet.created_timestamp != null
    ? tweet.created_timestamp
    : Date.parse(tweet.created_at ?? '') || 0
  results.sort((a, b) => {
    const primary = rankingMode === 'likes'
      ? (b.likes ?? 0) - (a.likes ?? 0)
      : timestamp(b) - timestamp(a)
    return primary || timestamp(b) - timestamp(a) || String(a.id ?? '').localeCompare(String(b.id ?? ''))
  })
  return results.slice(0, limit)
}

/**
 * Full thread: FxTwitter thread endpoint (author threads + reply chains), with a
 * parent-walk fallback when the endpoint returns only the requested status.
 */
export async function fetchFxFullThread(id: string, options: FxPostReadOptions = {}): Promise<FxTweet[]> {
  const fromThread = await fetchFxThread(id, options)
  if (fromThread.length > 1) {
    return fromThread
  }

  const tweet = fromThread[0] ?? (await fetchFxStatus(id, false, options))
  if (!getParentStatusId(tweet)) {
    return [tweet]
  }

  const chain = await fetchFxConversationChain(id, tweet, options)
  return chain.length > 0 ? chain : [tweet]
}
