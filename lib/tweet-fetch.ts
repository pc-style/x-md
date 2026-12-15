import { trackFallback, UPSTREAM_CANCELLED } from './server-events.js'
import { ConvertError, ParentContextThrottleError } from './errors.js'
import { fetchContextDevStatus } from './contextdev.js'
import { fetchFirecrawlStatus } from './firecrawl.js'
import {
  fetchFxConversationChain,
  fetchFxConversationReplies,
  fetchFxFullThread,
  fetchFxStatus,
  fetchFxThread,
  getParentStatusId,
  type FxReplyRanking,
  type FxTweet,
} from './fxtwitter.js'
import { expectedQuoteId, fillPostGaps, matchesStatus, normalizePostText, postGaps, type PostCandidate, type PostGap } from './post-completeness.js'
import { fetchSyndicationStatus } from './syndication.js'

export type FetchSource = 'fxtwitter' | 'syndication' | 'contextdev' | 'firecrawl'

export interface FetchResult {
  tweets: FxTweet[]
  source: FetchSource
  gaps?: PostGap[]
  repliesUnavailable?: boolean
}

export type ContextMode = 'full' | 'thread'
export type RepliesMode = 'top' | 'recent' | 'off'

function annotateAndDedupe(thread: FxTweet[], requestedId: string, replies: FxTweet[]): FxTweet[] {
  const requestedIndex = thread.findIndex((tweet) => tweet.id === requestedId)
  const seen = new Set<string>()
  const output: FxTweet[] = []
  const add = (tweet: FxTweet, context: FxTweet['context']) => {
    if (tweet.id && seen.has(tweet.id)) return
    if (tweet.id) seen.add(tweet.id)
    output.push({ ...tweet, context })
  }

  thread.forEach((tweet, index) => {
    const context = tweet.id === requestedId
      ? 'post'
      : requestedIndex >= 0 && index < requestedIndex ? 'parent' : 'thread'
    add(tweet, context)
  })
  replies.forEach((tweet) => add(tweet, 'reply'))
  return output
}

export function focalAuthorThread(thread: FxTweet[], requestedId: string, requestedHandle: string): FxTweet[] {
  const focal = thread.find((tweet) => tweet.id === requestedId)
  const authorId = focal?.author?.id
  const handle = focal?.author?.screen_name?.toLowerCase() ?? requestedHandle.toLowerCase()
  return thread.filter((tweet) => {
    if (tweet.id === requestedId) return true
    if (authorId) return tweet.author?.id === authorId
    return Boolean(handle && tweet.author?.screen_name?.toLowerCase() === handle)
  })
}

function isHardNotFound(error: unknown): boolean {
  return error instanceof ConvertError && error.code === 'private_tweet'
}

function withGaps(tweets: FxTweet[], source: FetchSource): FetchResult {
  const gaps = [...new Set(tweets.flatMap(postGaps))]
  return gaps.length ? { tweets, source, gaps } : { tweets, source }
}

async function fetchStatusWithFallback(handle: string, id: string, initial?: FxTweet, alternateThread = true): Promise<FetchResult> {
  const controller = new AbortController()
  let syndication: Promise<FxTweet> | undefined
  const startSyndication = () => {
    syndication ??= fetchSyndicationStatus(handle, id, controller.signal)
    // The hedge can fail before the primary settles. Keep that rejection
    // handled, while retaining it for the usual ordered fallback below.
    void syndication.catch(() => {})
    return syndication
  }
  // Prepare the free fallback on a slow primary, but never accept it before
  // the primary fails or has a gap: it can contain less data or hide a private-post error.
  const hedge = setTimeout(startSyndication, 250)
  const attempts: Array<[FetchSource, () => Promise<FxTweet | undefined>]> = [
    ['fxtwitter', () => fetchFxStatus(id)],
    ['syndication', startSyndication],
  ]

  if (process.env.CONTEXT_DEV_API_KEY) {
    attempts.push(['contextdev', () => fetchContextDevStatus(handle, id)])
  }

  if (process.env.FIRECRAWL_API_KEY) {
    attempts.push(['firecrawl', () => fetchFirecrawlStatus(handle, id)])
  }

  let best = initial
  let source: FetchSource = 'fxtwitter'
  let lastError: unknown
  let lastSource: FetchSource = 'fxtwitter'
  const checkedQuotes = new Set([id])
  const enrichQuote = async (post: PostCandidate): Promise<PostCandidate> => {
    const quoteId = expectedQuoteId(post)
    if (!quoteId) return post
    let quote = matchesStatus(post.quote, quoteId) ? post.quote : undefined
    if ((!quote || postGaps(quote).length) && !checkedQuotes.has(quoteId) && checkedQuotes.size < 4) {
      checkedQuotes.add(quoteId)
      const direct = await Promise.resolve(fetchFxStatus(quoteId)).catch(() => undefined)
      if (matchesStatus(direct, quoteId)) {
        const candidate = normalizePostText(direct)
        quote = quote ? fillPostGaps(quote, candidate) : candidate
      }
    }
    if (quote && postGaps(quote).length) quote = await enrichQuote(quote)
    return quote !== post.quote ? { ...post, quoted_status_id_str: quoteId, quote } : post
  }

  try {
    if (best) best = await enrichQuote(best)
    for (const [index, [provider, attempt]] of attempts.entries()) {
      if (best && !postGaps(best).length) break
      try {
        const post = await attempt()
        if (!matchesStatus(post, id)) {
          throw new ConvertError(502, 'Provider did not return the requested post.', `${provider}_mismatched_post`)
        }
        const candidate = normalizePostText(post)
        const improved = best ? fillPostGaps(best, candidate) : candidate
        if (improved !== best && index > 0) {
          trackFallback(lastSource, provider, !lastError || (lastError instanceof ConvertError && lastError.code?.endsWith('_empty')) ? 'primary_empty' : 'primary_error')
        }
        if (!best) source = provider
        best = await enrichQuote(improved)
      } catch (error) {
        // An out-of-credits skip says nothing about the post; keep the real failure.
        if (error instanceof ConvertError && error.code === 'firecrawl_unavailable') continue
        lastError = error
        if (isHardNotFound(error)) throw error
      }
      lastSource = provider
      if (provider === 'syndication' && alternateThread &&
        (best ? postGaps(best).length : lastError instanceof ConvertError && lastError.code?.endsWith('_mismatched_post'))) {
        const thread = await Promise.resolve(fetchFxThread(id)).catch(() => undefined)
        const focal = thread?.map(normalizePostText).find(post => matchesStatus(post, id))
        if (focal) {
          const improved = best ? fillPostGaps(best, focal) : focal
          const enriched = await enrichQuote(improved)
          if (!best || (enriched !== best && !postGaps(enriched).length)) source = 'fxtwitter'
          best = enriched
        }
      }
    }
  } finally {
    clearTimeout(hedge)
    controller.abort(UPSTREAM_CANCELLED)
  }

  if (best) return withGaps([best], source)
  throw lastError instanceof ConvertError
    ? lastError
    : new ConvertError(502, 'All fetch providers failed.', 'all_providers_failed')
}

export async function fetchPosts(
  handle: string,
  id: string,
  threadMode: 'off' | 'full',
  contextMode: ContextMode = 'full',
  repliesMode: RepliesMode = 'top',
): Promise<FetchResult> {
  if (threadMode === 'off') {
    const result = await fetchStatusWithFallback(handle, id)
    return { ...result, tweets: annotateAndDedupe(result.tweets, id, []) }
  }

  const wantReplies = repliesMode !== 'off' && contextMode !== 'thread'
  const repliesController = new AbortController()
  const ranking: FxReplyRanking = repliesMode === 'recent' ? 'recency' : 'likes'
  // Thread assembly and optional ranked replies are independent upstream calls.
  // Replies isolate their cooldown so an early reply 429 can never poison
  // mandatory parent/thread reads, and any thread error aborts the reply fetch
  // with UPSTREAM_CANCELLED so it neither lingers nor logs as a timeout.
  const threadPromise = fetchFxFullThread(id)
  const repliesPromise = wantReplies
    ? fetchFxConversationReplies(id, ranking, 10, repliesController.signal, false, true)
        .catch(() => undefined)
    : Promise.resolve<FxTweet[]>([])

  let threadSucceeded = false
  try {
    const assembledThread = (await threadPromise).filter(post => post.id !== id || matchesStatus(post, id)).map(normalizePostText)
    const focal = assembledThread.find(post => matchesStatus(post, id))
    if (!focal) throw new ConvertError(502, 'Thread did not contain the requested post.', 'fxtwitter_mismatched_post')
    const result = postGaps(focal).length ? await fetchStatusWithFallback(handle, id, focal, false) : undefined
    const enrichedThread = result ? assembledThread.map(post => post === focal ? result.tweets[0] : post) : assembledThread
    const thread = contextMode === 'thread'
      ? focalAuthorThread(enrichedThread, id, handle)
      : enrichedThread
    threadSucceeded = true
    // Use the provider's timeout: a fast focal post doesn't imply replies are stalled.
    const replies = await repliesPromise
    return {
      ...withGaps(annotateAndDedupe(thread, id, (replies ?? []).map(normalizePostText)), 'fxtwitter'),
      ...(replies === undefined && { repliesUnavailable: true }),
    }
  } catch (error) {
    if (isHardNotFound(error) || error instanceof ParentContextThrottleError) throw error
  } finally {
    if (!threadSucceeded) repliesController.abort(UPSTREAM_CANCELLED)
  }

  const result = await fetchStatusWithFallback(handle, id, undefined, false)
  // FxTwitter served the post but not its thread, and no fallback warning says
  // the context is limited: walk the known parents, which fails retryably
  // rather than returning a complete-looking single post.
  const focal = result.tweets[0]
  if (result.source === 'fxtwitter' && focal && getParentStatusId(focal)) {
    const chain = (await fetchFxConversationChain(id, focal)).map(normalizePostText)
    const thread = contextMode === 'thread' ? focalAuthorThread(chain, id, handle) : chain
    return withGaps(annotateAndDedupe(thread, id, []), 'fxtwitter')
  }
  return { ...result, tweets: annotateAndDedupe(result.tweets, id, []) }
}
