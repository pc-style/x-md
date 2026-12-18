import { AsyncLocalStorage } from 'node:async_hooks'
import { randomUUID } from 'node:crypto'
import type { ServerResponse } from 'node:http'
import type { VercelRequest, VercelResponse } from '@vercel/node'
import { waitUntil } from '@vercel/functions'
import { wantsJson } from './http.js'
import type { CacheStatus } from './cache.js'
import type { ConversionSurface } from './conversion-surface.js'
import type { NotFoundResolution } from './errors.js'
import type { FxTweet, FxMediaItem } from './fxtwitter.js'
import type { FetchSource } from './tweet-fetch.js'

type Properties = Record<string, string | number | boolean | null | { type: string; value: string }[]>
type Provider = 'fxtwitter' | 'syndication' | 'contextdev' | 'firecrawl' | 'xsearch'
interface MarkdownConversion {
  stage: 'request' | 'validation' | 'fetch' | 'render' | 'complete'
  source?: FetchSource
  cache?: CacheStatus
  degraded?: true
  surface?: ConversionSurface
  rejectReason?: 'invalid_key' | 'key_required' | 'key_store_unavailable'
  notFoundResolution?: NotFoundResolution
}

interface Context {
  route: string
  endpoint: string
  resultCount: number
  completion: Properties
  media?: Properties
  markdownConversion?: MarkdownConversion
  /** Events wait here until the response finishes, then leave in one batch call. */
  queue: ServerEvent[]
  flushed: boolean
  pending: Promise<void>[]
  failures: Map<Provider, string>
}
export interface ServerEvent {
  event: string
  properties: Properties
  timestamp: string
  distinct_id?: string
}
const context = new AsyncLocalStorage<Context>()

export async function sendServerEvents(batch: ServerEvent[]): Promise<void> {
  await deliverServerEvents(batch)
}

/**
 * The one capture transport, with the production gate. No caller data. A request's
 * events, completion included, leave in one call to PostHog's batch endpoint when
 * it finishes, so a busy request costs one round trip instead of one per event.
 * `endpoint_called` alone is sent on arrival, so a crashed request still counts.
 */
export async function deliverServerEvents(batch: ServerEvent[]): Promise<boolean> {
  const token = process.env.POSTHOG_PROJECT_TOKEN || process.env.NEXT_PUBLIC_POSTHOG_PROJECT_TOKEN
  const host = process.env.POSTHOG_HOST || process.env.NEXT_PUBLIC_POSTHOG_HOST
  if (process.env.VERCEL_ENV !== 'production' || !token || !host?.startsWith('https://') || !batch.length) return false
  try {
    const response = await fetch(`${host.replace(/\/$/, '')}/batch/`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, signal: AbortSignal.timeout(3000),
      body: JSON.stringify({ api_key: token, batch: batch.map(({ event, properties, timestamp, distinct_id = 'server' }) => ({
        event, uuid: randomUUID(), distinct_id, timestamp,
        properties: {
          ...properties, environment: 'production', $lib: 'x-md-server', runtime: process.env.XMD_WORKER === '1' ? 'worker' : 'vercel',
          $process_person_profile: false, $geoip_disable: true, $ip: null,
        },
      })) }),
    })
    if (!response.ok) console.warn('[analytics] PostHog rejected an event')
    return response.ok
  } catch {
    console.warn('[analytics] PostHog event delivery failed')
    return false
  }
}

export function serverEvent(event: string, properties: Properties, distinct_id?: string): ServerEvent {
  return { event, properties, timestamp: new Date().toISOString(), ...(distinct_id ? { distinct_id } : {}) }
}

/** Sample routine telemetry before enqueueing. Conversions and MCP calls bypass this gate. */
export const SAMPLE_RATE = 0.01

export type RequestErrorType = 'not_found' | 'rate_limited' | 'parse_error' | 'upstream_error' | 'validation_error'

const PROVIDER_CODE = /fxtwitter|syndication|firecrawl|contextdev|xsearch/

/** Coarse failure class from the catalog code first, the HTTP status second. */
export function errorTypeFor(code: string | undefined, status: number): RequestErrorType {
  if (code === 'rate_limited' || status === 429) return 'rate_limited'
  if (status === 404 || code === 'not_found' || code === 'route_not_found' || code === 'private_tweet') return 'not_found'
  if (code === 'invalid_body') return 'parse_error'
  if (status >= 500 || code === 'upstream_error' || code === 'search_unavailable' || code === 'all_providers_failed' || (code && PROVIDER_CODE.test(code))) return 'upstream_error'
  return 'validation_error'
}

const notedErrors = new WeakMap<object, { type: RequestErrorType; code: string | null }>()

/** Called by sendProblem so request_failed can classify by catalog code, not just status. */
export function noteRequestError(res: object, code: string | undefined, status: number): void {
  // Codes are source-defined identifiers like `firecrawl_error`; anything else is dropped.
  notedErrors.set(res, { type: errorTypeFor(code, status), code: code && /^[a-z0-9_]{1,48}$/.test(code) ? code : null })
}

export function notedErrorType(res: object, status: number): RequestErrorType {
  return notedErrors.get(res)?.type ?? errorTypeFor(undefined, status)
}

/** The raised error code, which names the failing provider where `error_type` only gives the class. */
export function notedErrorCode(res: object): string | null {
  return notedErrors.get(res)?.code ?? null
}

function capture(event: string, properties: Properties, state = context.getStore(), sampleRate = 1): void {
  if (!state || (sampleRate < 1 && Math.random() >= sampleRate)) return
  const queued = serverEvent(event, { ...properties, sample_rate: sampleRate })
  // Work that outlives the response still reports, just in its own call.
  if (state.flushed) state.pending.push(sendServerEvents([queued]))
  else state.queue.push(queued)
}

export function trackMarkdownConversion(surface?: ConversionSurface): MarkdownConversion {
  const conversion: MarkdownConversion = { stage: 'request', surface }
  const state = context.getStore()
  if (state) state.markdownConversion = conversion
  return conversion
}

// workerd can emit close inside end() before finish. Give finish the rest of
// this turn, without interpreting headersSent alone as successful delivery.
export function onResponseEnd(res: ServerResponse, finish: () => void, abort: () => void): void {
  let finished = false
  const onFinish = () => {
    finished = true
    res.off('close', close)
    finish()
  }
  const disconnect = () => {
    if (finished) return
    res.off('finish', onFinish)
    abort()
  }
  const close = () => {
    if (process.env.XMD_WORKER === '1') setTimeout(disconnect, 0)
    else disconnect()
  }
  res.once('finish', onFinish)
  res.once('close', close)
}

function conversionFailure(stage: MarkdownConversion['stage'], status: number | null, code: string | null) {
  if (status === null || code === 'internal_error') return 'internal'
  switch (code) {
    case 'invalid_key':
    case 'unauthorized': return 'auth_rejected'
    case 'rate_limited': return 'rate_limited'
    case 'not_found':
    case 'private_tweet':
    case 'syndication_error':
    case 'syndication_empty':
      if (stage === 'fetch' && status === 404) return 'upstream_not_found'
      break
    case 'upstream_rate_limited':
    case 'upstream_error':
    case 'partial_upstream_failure':
    case 'upstream_unavailable':
    case 'search_unavailable': return 'upstream_unavailable'
  }
  if (stage === 'fetch' && status === 404) return 'upstream_not_found'
  if (stage === 'fetch' && status >= 500) return 'upstream_unavailable'
  return status >= 400 && status < 500 ? 'client_error' : 'internal'
}

export function markdownConversionEvent(conversion: MarkdownConversion, status: number | null, viaCloudflare: boolean, edgeHit = false, problemCode: string | null = null): ServerEvent {
  const { stage, source, cache, degraded, surface, rejectReason, notFoundResolution } = conversion
  const outcome = status !== 200 || stage !== 'complete' ? 'error' : degraded ? 'degraded' : 'full'
  return serverEvent('markdown_conversion_completed', {
    route: 'convert',
    outcome,
    stage, source: source ?? null, cache: cache ?? null, status,
    surface: surface ?? null,
    failure_class: outcome === 'error' ? conversionFailure(stage, status, problemCode) : outcome === 'degraded' ? 'incomplete' : null,
    reject_reason: rejectReason ?? null,
    not_found_resolution: status === 404 ? notFoundResolution ?? null : null,
    origin_backend: edgeHit || process.env.XMD_WORKER === '1' ? 'cloudflare' : 'vercel',
    edge_hint: viaCloudflare ? 'cloudflare' : null,
    edge_hit: edgeHit,
  })
}

function captureMarkdownConversion(state: Context, req: VercelRequest, res: VercelResponse, status: number | null): void {
  if (state.markdownConversion) state.queue.push(markdownConversionEvent(state.markdownConversion, status, Boolean(req.headers['cf-ray']), false, notedErrorCode(res)))
}

/**
 * Where trackRequest hands its finish-time events: into this request's batch when
 * withServerEvents wraps it, so the request costs one call, or straight out otherwise.
 * Read at call time, while the request's context is still current.
 */
export function requestBatch(): (events: ServerEvent[]) => Promise<void> {
  const state = context.getStore()
  return events => {
    if (!state || state.flushed) return sendServerEvents(events)
    const completed = events.find(event => event.event === 'request_completed')
    if (completed) Object.assign(completed.properties, state.completion)
    state.queue.push(...events)
    return Promise.resolve()
  }
}

function flush(state: Context): Promise<unknown> {
  state.flushed = true
  state.pending.push(sendServerEvents(state.queue.splice(0)))
  return Promise.all(state.pending)
}

export function trackCache(hit: boolean): void {
  const state = context.getStore()
  if (!state) return
  capture(hit ? 'cache_hit' : 'cache_miss', {
    route: state.route, endpoint: state.endpoint, cache_key_type: state.route === 'convert' ? 'status' : state.route,
  }, state, SAMPLE_RATE)
}

/**
 * `policy` is the advertised quota name the caller was told about, so a rejection
 * can be attributed to the gate that fired. Several gates share a `limit_type`:
 * without the name, a front-door burst and an exhausted account allowance are
 * indistinguishable, which is exactly the difference between "client is bursting"
 * and "the allowance is too small".
 */
export function trackRateLimit(limit_type: 'ip' | 'key' | 'global', policy: string, pool_state?: 'paced' | 'exhausted'): void {
  const state = context.getStore()
  if (state) Object.assign(state.completion, { limit_type, policy })
  if (state && pool_state) state.completion.pool_state = pool_state
}

export function trackFallback(primary_provider: Provider, fallback_provider: Provider, reason: 'primary_timeout' | 'primary_error' | 'primary_empty' | 'primary_unavailable'): void {
  const state = context.getStore()
  if (state) {
    const failure = state.failures.get(primary_provider)
    const classified = reason === 'primary_error' && failure === 'timeout' ? 'primary_timeout' : reason === 'primary_error' && failure === 'empty_response' ? 'primary_empty' : reason
    capture('fallback_used', { route: state.route, primary_provider, fallback_provider, reason: classified }, state, SAMPLE_RATE)
  }
}

export function trackUpstream(provider: Provider, error_type: 'timeout' | 'http_error' | 'quota_exhausted' | 'parse_failure' | 'empty_response' | 'network_error', upstream_status: number | null, started: number): void {
  const state = context.getStore()
  if (!state) return
  state.failures.set(provider, error_type)
  const rate = error_type === 'http_error' || error_type === 'empty_response' ? 0.1 : 1
  capture('upstream_error', { provider, route: state.route, error_type, upstream_status, duration_ms: Math.max(0, Math.round(performance.now() - started)) }, state, rate)
}

const responseReports = new WeakMap<Response, (kind: Parameters<typeof trackUpstream>[1]) => void>()
/** Optional work cancelled by the caller is not an upstream outage. */
export const UPSTREAM_CANCELLED = new DOMException('Upstream request no longer needed', 'AbortError')

export function reportProviderResponse(response: Response, kind: Parameters<typeof trackUpstream>[1]): void {
  responseReports.get(response)?.(kind)
}

/** Tracks transport and JSON failures once per provider HTTP call, including swallowed failures. */
export async function providerFetch(provider: Provider, input: Parameters<typeof fetch>[0], init?: RequestInit): Promise<Response> {
  const started = performance.now()
  let response: Response
  try {
    response = await fetch(input, init)
  } catch (error) {
    if (init?.signal?.reason !== UPSTREAM_CANCELLED) {
      trackUpstream(provider, error instanceof Error && ['TimeoutError', 'AbortError'].includes(error.name) ? 'timeout' : 'network_error', null, started)
    }
    throw error
  }
  let reported = false
  const report = (kind: Parameters<typeof trackUpstream>[1]) => {
    if (!reported) trackUpstream(provider, kind, response.status, started)
    reported = true
  }
  responseReports.set(response, report)
  // A 404 is a missing resource, not a provider failure; callers that treat a
  // not-found as an outage (FxTwitter search) report it themselves.
  // 402 is the provider's billing wall (Firecrawl out of credits), not an outage.
  if (!response.ok && response.status !== 404) report(response.status === 402 ? 'quota_exhausted' : 'http_error')
  const json = response.json.bind(response)
  response.json = async () => {
    let data: unknown
    try { data = await json() } catch (error) {
      if (init?.signal?.reason !== UPSTREAM_CANCELLED) report('parse_failure')
      throw error
    }
    if (data == null || (typeof data === 'object' && !Array.isArray(data) && Object.keys(data).length === 0)) report('empty_response')
    else if (typeof data !== 'object') report('parse_failure')
    else if (typeof data === 'object') {
      const body = data as { success?: boolean; code?: number; message?: string; errors?: unknown[] }
      const notFound = body.code === 404 || body.message === 'NOT_FOUND' || body.message === 'PRIVATE_TWEET'
      if (!notFound && (body.success === false || (body.code ?? 0) >= 400 || body.errors?.length)) report('http_error')
    }
    return data
  }
  return response
}

/** Only count returned attachments; media.all duplicates the typed lists on some providers. */
export function trackResult(result: { posts?: FxTweet[]; users?: unknown[]; staleAt?: string }): void {
  const state = context.getStore()
  if (!state) return
  if (result.staleAt) state.completion.stale_recovery = true
  state.resultCount = result.posts?.length ?? result.users?.length ?? 0
  let images = 0
  let videos = 0
  let variantCount = 0
  let direct = false
  const visit = (post: FxTweet) => {
    const media = post.media
    const seen = new Set<string | FxMediaItem>()
    const add = (item: FxMediaItem, video: boolean) => {
      const key = item.url ?? item
      if (seen.has(key)) return
      seen.add(key)
      if (!video) { images++; return }
      videos++
      const urls = new Set([...(item.variants ?? []), ...(item.formats ?? [])].map(v => v.url).filter(Boolean))
      variantCount += urls.size
      direct ||= [item.url, ...urls].some(url => {
        try { const parsed = new URL(url ?? ''); return parsed.protocol === 'https:' && (parsed.hostname === 'video.twimg.com' || parsed.hostname.endsWith('.video.twimg.com')) } catch { return false }
      })
    }
    for (const item of media?.photos ?? []) add(item, false)
    for (const item of [...(media?.videos ?? []), ...(media?.animated ?? [])]) add(item, true)
    for (const item of media?.all ?? []) add(item, ['video', 'gif', 'animated_gif'].includes(item.type ?? ''))
    if (post.quote) visit(post.quote)
  }
  for (const post of result.posts ?? []) visit(post)
  if (images || videos) state.media = { media_type: images && videos ? 'mixed' : videos ? 'video' : 'image', variant_count: variantCount, has_direct_url: direct }
}

/** run(), rather than enterWith(), keeps concurrent requests and library calls isolated. */
export function withServerEvents(handlerKind: 'convert' | 'browse' | 'import' | 'oembed', handler: (req: VercelRequest, res: VercelResponse) => unknown) {
  return (req: VercelRequest, res: VercelResponse) => {
    const param = (name: string) => typeof req.query[name] === 'string' ? req.query[name] as string : ''
    const resource = ['profile', 'search', 'followers', 'following'].includes(param('resource')) ? param('resource') : ''
    const aggregate = handlerKind === 'browse' && (req.url ?? '').split('?')[0] === '/api/browse' && param('via') !== 'route'
    const endpoint = handlerKind === 'convert' ? (param('handle') && param('id') ? 'status_convert' : 'generic_convert')
      : handlerKind === 'oembed' ? 'oembed' : handlerKind === 'import' ? 'profile_import' : aggregate || !resource ? 'api_browse' : `${resource}_browse`
    const state: Context = { route: handlerKind === 'browse' && resource ? resource : handlerKind, endpoint, resultCount: 0, completion: { endpoint }, queue: [], flushed: false, pending: [], failures: new Map() }
    // Imports have no Markdown representation: json unless ndjson was asked for.
    const format = handlerKind === 'import' ? (param('format') === 'ndjson' ? 'ndjson' : 'json') : handlerKind === 'oembed' || wantsJson(param('format'), String(req.headers.accept ?? '')) ? 'json' : param('format') === 'obsidian' && handlerKind === 'convert' ? 'obsidian' : 'markdown'
    return context.run(state, () => {
      if (Math.random() < SAMPLE_RATE) {
        // Sent on arrival, not batched: a function that crashes or times out still counts.
        state.pending.push(sendServerEvents([serverEvent('endpoint_called', {
          endpoint, format, full: param('full') === 'true',
          thread: /^(off|full|conversation|[0-9]{1,3})$/.test(param('thread')) ? param('thread') : 'full',
          replies: ['top', 'recent', 'off'].includes(param('replies')) ? param('replies') : 'top',
          nocache: ['true', '1', ...(handlerKind === 'convert' ? ['yes'] : [])].includes(param('nocache')) || ['1', 'true'].includes(process.env.CACHE_DISABLED ?? ''),
          has_handle: Boolean(param('handle')), sample_rate: SAMPLE_RATE,
        })]))
      }
      if (handlerKind === 'oembed') {
        const ua = String(req.headers['user-agent'] ?? '')
        const bot = ['Discordbot', 'Slackbot', 'TelegramBot'].find(name => ua.toLowerCase().includes(name.toLowerCase())) ?? null
        capture('oEmbed_requested', { requester_bot: bot, format: param('format') === 'xml' ? 'xml' : 'json' })
      }
      waitUntil(new Promise<void>(resolve => {
        const close = () => {
          captureMarkdownConversion(state, req, res, null)
          void flush(state).then(() => resolve())
        }
        const finish = () => {
          captureMarkdownConversion(state, req, res, res.statusCode)
          if (aggregate && resource) capture('batch_browse_called', { resource, format, result_count: state.resultCount, has_cursor: Boolean(param('cursor')) }, state)
          if (state.route === 'search') {
            const feed = param('feed').toLowerCase()
            Object.assign(state.completion, { feed_type: feed === 'media' ? 'photos' : ['latest', 'top', 'photos', 'videos', 'users'].includes(feed) ? feed : 'latest', has_query: Boolean(param('q').trim()) })
          }
          if (handlerKind === 'browse' || handlerKind === 'convert') {
            const type = String(res.getHeader('Content-Type')).split(';')[0]
            state.completion.format = type === 'text/html' ? 'html' : type === 'application/json' ? 'json' : format
            state.completion.result_count = state.resultCount
            if (res.statusCode < 400 && req.method !== 'HEAD') Object.assign(state.completion, state.media)
          }
          // After the other finish listeners, so trackRequest's events join this batch.
          queueMicrotask(() => void flush(state).then(() => resolve()))
        }
        onResponseEnd(res, finish, close)
      }))
      return handler(req, res)
    })
  }
}
