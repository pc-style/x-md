import {
  buildCacheKey,
  cacheControlHeader,
  type CacheStatus,
  vercelCacheControlHeader,
  withCache,
} from './cache.js'
import { fallbackConversionCdnHeader, fallbackConversionTtlSeconds } from './cache-policy.js'
import { waitUntil } from '@vercel/functions'
import { ConvertError } from './errors.js'
import { acceptedRepresentation } from './http.js'
import { fetchPosts, focalAuthorThread, type ContextMode, type FetchResult, type FetchSource, type RepliesMode } from './tweet-fetch.js'
import { renderThreadMarkdown, type UserinfoLevel } from './markdown.js'
import { postGaps } from './post-completeness.js'

export type OutputFormat = 'markdown' | 'obsidian' | 'json'

export { ConvertError }

export interface ConvertInput {
  origin?: string
  url?: string | null
  handle?: string | null
  id?: string | null
  format?: string | null
  thread?: string | null
  userinfo?: string | null
  nocache?: boolean | string | null
  full?: boolean | string | null
  context?: string | null
  replies?: string | null
}

export interface ConvertOptions {
  /** The handler's verdict; the cache lookup runs while it is pending, and a denial throws. */
  admission?: Promise<boolean>
  onProgress?: (progress: ConvertProgress) => void
}

export type ConvertProgress = { stage: 'validation' | 'fetch' } | { stage: 'render'; source: FetchSource; cache: CacheStatus }

export interface ConvertSuccess {
  body: string
  warnings: string[]
  degraded?: true
  canonicalUrl: string
  format: OutputFormat
  postCount: number
  source: FetchSource
  cache: CacheStatus
  posts: FxTweet[]
  compact: boolean
  /** When this service retrieved the upstream snapshot, not the upstream's own cache age. */
  fetchedAt?: string
}

import type { FxTweet } from './fxtwitter.js'
import { PARALLEL_HOSTS } from './domain-pages.js'

const ALLOWED_HOSTS = new Set([
  'x.com',
  'twitter.com',
  'www.twitter.com',
  'mobile.twitter.com',
  'x.pcstyle.dev',
  'mdfromx.com',
  ...PARALLEL_HOSTS,
])
const LOCAL_HOSTS = new Set(['localhost', '127.0.0.1'])
export const STATUS_PATH = /^\/([A-Za-z0-9_]{1,15})\/status\/(\d+)(?:\/(?:video|photo)\/[1-9]\d*)?\/?$/

export function parseStatusUrl(raw: string, origin?: string): { handle: string; id: string; canonicalUrl: string } {
  let parsed: URL
  try {
    parsed = new URL(raw.trim())
  } catch {
    throw new ConvertError(400, 'Invalid URL. Provide a public X/Twitter status URL.', 'invalid_url')
  }

  const host = parsed.hostname.replace(/^www\./, '')
  const isAllowed =
    (origin !== undefined && parsed.origin === origin) ||
    ALLOWED_HOSTS.has(host) ||
    LOCAL_HOSTS.has(host) ||
    host.endsWith('.vercel.app')

  if (!isAllowed) {
    throw new ConvertError(
      400,
      'Only x.com or twitter.com status URLs are supported.',
      'unsupported_host',
    )
  }

  const match = STATUS_PATH.exec(parsed.pathname)
  if (!match) {
    throw new ConvertError(
      400,
      'URL must be a status permalink like https://x.com/handle/status/1234567890.',
      'invalid_path',
    )
  }

  const handle = match[1]
  const id = match[2]
  return {
    handle,
    id,
    canonicalUrl: `https://x.com/${handle}/status/${id}`,
  }
}

export function resolveTarget(input: ConvertInput): { canonicalUrl: string; handle: string; id: string } {
  if (input.url) {
    return parseStatusUrl(input.url, input.origin)
  }

  if (input.handle && input.id) {
    // Validate the pair as given (one optional leading `@` aside): rewriting a
    // malformed id would select a different post.
    const handle = input.handle.replace(/^@/, '')
    const id = input.id
    if (!/^[A-Za-z0-9_]{1,15}$/.test(handle) || !/^[0-9]+$/.test(id)) {
      throw new ConvertError(400, 'Missing or invalid handle/status id.', 'invalid_params')
    }
    return {
      handle,
      id,
      canonicalUrl: `https://x.com/${handle}/status/${id}`,
    }
  }

  throw new ConvertError(400, 'Missing required `url` query parameter.', 'missing_url')
}

function parseFormat(raw: string | null | undefined): OutputFormat {
  if (!raw || raw === 'markdown') return 'markdown'
  if (raw === 'obsidian') return 'obsidian'
  if (raw === 'json') return 'json'
  throw new ConvertError(400, '`format` must be `markdown`, `obsidian`, or `json`.', 'invalid_format')
}

function parseThread(raw: string | null | undefined): { mode: 'off' | 'full'; limit: number } {
  if (raw === 'off') return { mode: 'off', limit: 1 }

  if (!raw || raw === 'full' || raw === 'conversation') return { mode: 'full', limit: 100 }

  if (/^([2-9]|[1-9][0-9]|100)$/.test(raw)) {
    return { mode: 'full', limit: Number(raw) }
  }

  throw new ConvertError(
    400,
    '`thread` must be `off`, `full`, `conversation`, or a number from 2 to 100.',
    'invalid_thread',
  )
}

function parseUserinfo(raw: string | null | undefined): UserinfoLevel {
  if (!raw || raw === 'off') return 'off'
  if (raw === 'author') return 'author'
  if (raw === 'all') return 'all'
  throw new ConvertError(400, '`userinfo` must be `off`, `author`, or `all`.', 'invalid_userinfo')
}

function parseBoolean(raw: string | boolean | null | undefined): boolean {
  if (raw === true) return true
  if (raw === false || raw == null) return false
  return raw === '1' || raw === 'true' || raw === 'yes'
}

function parseContext(raw: string | null | undefined): ContextMode {
  if (!raw || raw === 'full') return 'full'
  if (raw === 'thread') return 'thread'
  throw new ConvertError(400, '`context` must be `full` or `thread`.', 'invalid_context')
}

function parseReplies(raw: string | null | undefined): RepliesMode {
  if (!raw || raw === 'top') return 'top'
  if (raw === 'recent' || raw === 'off') return raw
  throw new ConvertError(400, '`replies` must be `top`, `recent`, or `off`.', 'invalid_replies')
}

function withSourceUrls(tweet: FxTweet, fallback?: string): FxTweet {
  const handle = tweet.author?.screen_name
  const url = tweet.url ?? (handle && tweet.id ? `https://x.com/${handle}/status/${tweet.id}` : fallback)
  return { ...tweet, url, quote: tweet.quote ? withSourceUrls(tweet.quote) : undefined }
}

function limitPostsByRole(posts: FxTweet[], requestedId: string, limit: number): FxTweet[] {
  if (posts.length <= limit) return posts
  const focalIndex = posts.findIndex((post) => post.id === requestedId)
  const candidates = posts.map((post, index) => ({ post, index, priority:
    post.id === requestedId ? 0 : post.context === 'parent' || post.context === 'thread' ? 1 : 2,
  }))
  candidates.sort((a, b) => {
    if (a.priority !== b.priority) return a.priority - b.priority
    // Closest parent first; continuations and ranked replies retain provider order.
    if (a.post.context === 'parent' && b.post.context === 'parent') {
      return Math.abs(focalIndex - a.index) - Math.abs(focalIndex - b.index)
    }
    return a.index - b.index
  })
  const selected = new Set(candidates.slice(0, limit).map(({ index }) => index))
  return posts.filter((_post, index) => selected.has(index))
}

type ConvertPayload = Omit<ConvertSuccess, 'cache'>
interface PostSnapshot extends FetchResult {
  fetchedAt: string
}

const renderedCache = new WeakMap<PostSnapshot, Map<string, ConvertPayload>>()

function renderSnapshot(
  snapshot: PostSnapshot,
  format: OutputFormat,
  thread: { mode: 'off' | 'full'; limit: number },
  userinfo: UserinfoLevel,
  canonicalUrl: string,
  id: string,
  compact: boolean,
  validateHidden = false,
): ConvertPayload {
  const viewKey = `${format}|${thread.mode}|${thread.limit}|${userinfo}|${canonicalUrl}|${compact ? 1 : 0}`
  let views = renderedCache.get(snapshot)
  const memoized = views?.get(viewKey)
  if (memoized) return memoized

  const warnings: string[] = []
  const { tweets, source, fetchedAt } = snapshot
  if (snapshot.repliesUnavailable) warnings.push('Replies were unavailable. Retry to include them.')

  let posts = tweets
  let gaps = snapshot.gaps
  if (thread.mode === 'full' && posts.length > thread.limit) {
    posts = limitPostsByRole(posts, id, thread.limit)
    gaps = [...new Set(posts.flatMap(postGaps))]
    if (validateHidden) {
      const visible = new Set(posts)
      renderThreadMarkdown(tweets.filter(post => !visible.has(post)), {
        format: 'markdown', userinfo: 'off', canonicalUrl, validateHidden: true,
      })
    }
    warnings.push(`Thread truncated to ${thread.limit} posts.`)
  }
  posts = posts.map((post) =>
    withSourceUrls(post, post.id === id || posts.length === 1 ? canonicalUrl : undefined),
  )

  if (source !== 'fxtwitter') {
    warnings.push(
      `Fetched via ${source} fallback — threads, full articles, and quotes may be limited.`,
    )
  }
  const incomplete = gaps?.length ? `Incomplete conversion — missing ${gaps.join(', ')}.` : undefined
  if (incomplete) warnings.push(incomplete)

  const effectiveCompact = compact && format !== 'obsidian'
  const body = renderThreadMarkdown(posts, {
    format: format === 'json' ? 'markdown' : format,
    userinfo,
    canonicalUrl,
    compact: effectiveCompact,
    validateHidden,
  })

  const payload: ConvertPayload = {
    body: incomplete ? `${body}\n\n> ${incomplete}` : body,
    fetchedAt,
    warnings,
    degraded: incomplete || snapshot.repliesUnavailable || source !== 'fxtwitter' ? true : undefined,
    canonicalUrl,
    format,
    postCount: posts.length,
    source,
    posts,
    compact: effectiveCompact,
  }
  if (!views) {
    views = new Map()
    renderedCache.set(snapshot, views)
  }
  if (views.size < 12) views.set(viewKey, payload)
  return payload
}

export async function convertTweet(input: ConvertInput, options: ConvertOptions = {}): Promise<ConvertSuccess> {
  // Derived before anything can throw, so a verdict that settles while the input
  // is still being rejected below is observed here and never left unhandled.
  const admitted = options.admission?.then((allowed) => {
    if (!allowed) throw new ConvertError(429, 'Too many requests from this address. Cached responses do not count against the allowance.', 'rate_limited')
  })
  admitted?.catch(() => undefined)
  const format = parseFormat(input.format)
  const thread = parseThread(input.thread)
  const userinfo = parseUserinfo(input.userinfo)
  const nocache = parseBoolean(input.nocache)
  const compact = !parseBoolean(input.full)
  const context = parseContext(input.context)
  const replies = parseReplies(input.replies)
  const { canonicalUrl, handle, id } = resolveTarget(input)
  options.onProgress?.({ stage: 'fetch' })

  const identity = {
    v: 8,
    resource: 'post-snapshot',
    id,
    handle: handle.toLowerCase(),
  }
  const cacheKey = buildCacheKey({ ...identity, thread: thread.mode, context, replies })
  const narrow = thread.mode === 'off' || context === 'thread' || replies === 'off'

  // Cache retrieval, not presentation: formats and display limits all render
  // the same upstream snapshot without fetching the conversation again. Store
  // its timestamp once so rendering another view cannot refresh its age. The
  // shared write goes to waitUntil, so a miss is answered once hot memory holds it.
  const { value, status } = await withCache<PostSnapshot>(cacheKey, nocache, async () => {
    const snapshot = {
      ...await fetchPosts(handle, id, thread.mode, context, replies),
      fetchedAt: new Date().toISOString(),
    }
    // Render before publishing so malformed posts remain retryable. The caller
    // reuses this view, including when another request joins the same fill.
    options.onProgress?.({ stage: 'render', source: snapshot.source, cache: snapshot.repliesUnavailable || nocache ? 'bypass' : 'miss' })
    renderSnapshot(snapshot, format, thread, userinfo, canonicalUrl, id, compact, true)
    return snapshot
  }, ({ source, repliesUnavailable }) => {
    if (repliesUnavailable) return 0
    const seconds = fallbackConversionTtlSeconds(source)
    return seconds === undefined ? undefined : seconds * 1000
  }, undefined, {
    admission: admitted,
    defer: waitUntil,
    fallback: narrow ? {
      key: buildCacheKey({ ...identity, thread: 'full', context: 'full', replies: 'top' }),
      derive(full) {
        if (full.source !== 'fxtwitter' || full.gaps?.length) return undefined
        const focal = full.tweets.find(post => post.id === id && post.context === 'post')
        if (!focal) return undefined
        if (thread.mode === 'off') return { ...full, tweets: [focal] }
        const posts = full.tweets.filter(post => post.context !== 'reply')
        return { ...full, tweets: context === 'thread' ? focalAuthorThread(posts, id, handle) : posts }
      },
    } : undefined,
  })

  const cache = value.repliesUnavailable ? 'bypass' : status
  options.onProgress?.({ stage: 'render', source: value.source, cache })
  return { ...renderSnapshot(value, format, thread, userinfo, canonicalUrl, id, compact), cache }
}

/** What a post can be rendered as, in tie-breaking order. */
export const POST_REPRESENTATIONS = ['json', 'markdown', 'html'] as const

export function acceptPrefersHtml(accept: string): boolean {
  return acceptedRepresentation(accept, POST_REPRESENTATIONS) === 'html'
}

function escapeHtml(value: string): string {
  return value
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
}

export function htmlMarkdownPage(markdown: string, canonicalUrl: string): string {
  return `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <title>${escapeHtml(canonicalUrl)} · x.md</title>
  <style>
    body { margin: 0; background: #08090a; color: #d0d6e0; font-family: "IBM Plex Mono", ui-monospace, monospace; }
    pre { margin: 0; padding: 1.5rem; white-space: pre-wrap; word-break: break-word; line-height: 1.65; font-size: 13px; }
  </style>
</head>
<body><pre>${escapeHtml(markdown)}</pre></body>
</html>`
}

export function markdownResponse(result: ConvertSuccess, asJson = false, asHtml = false): {
  status: number
  headers: Record<string, string>
  body: string
} {
  const sharedHeaders: Record<string, string> = {
    Vary: 'Accept',
    'X-Converter': 'x-md',
    'X-Source': result.source,
    ...(result.degraded && { 'X-Conversion-Degraded': 'true' }),
    'X-Post-Count': String(result.postCount),
    'X-Warnings': String(result.warnings.length),
    'X-Cache': result.cache.toUpperCase(),
  }

  if (result.cache !== 'bypass') {
    sharedHeaders['Cache-Control'] = cacheControlHeader()
    sharedHeaders['Vercel-CDN-Cache-Control'] = fallbackConversionCdnHeader(result.source) ?? vercelCacheControlHeader()
  } else {
    sharedHeaders['Cache-Control'] = 'no-store'
    sharedHeaders['Vercel-CDN-Cache-Control'] = 'no-store'
  }

  if (asJson) {
    return {
      status: 200,
      headers: { 'Content-Type': 'application/json; charset=utf-8', ...sharedHeaders },
      body: JSON.stringify({
        format: result.format,
        url: result.canonicalUrl,
        markdown: result.body,
        posts: result.posts,
        compact: result.compact,
        warnings: result.warnings,
        postCount: result.postCount,
        source: result.source,
        cache: result.cache,
        fetched_at: result.fetchedAt,
      }),
    }
  }

  if (asHtml) {
    return {
      status: 200,
      headers: { 'Content-Type': 'text/html; charset=utf-8', ...sharedHeaders },
      body: htmlMarkdownPage(result.body, result.canonicalUrl),
    }
  }

  return {
    status: 200,
    headers: {
      'Content-Type': 'text/markdown; charset=utf-8',
      ...sharedHeaders,
    },
    body: result.body,
  }
}
