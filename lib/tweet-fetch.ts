import { trackFallback, UPSTREAM_CANCELLED } from './server-events.js'
import { ConvertError, ParentContextThrottleError, noteProviderNotFound } from './errors.js'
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
import { expectedQuoteId, fillPostGaps, matchesStatus, normalizePostText, postGaps, statusId, type PostCandidate, type PostGap } from './post-completeness.js'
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

/** Overall ceiling for one status conversion across thread, fallback, and reply fetches. */
export const CONVERSION_DEADLINE_MS = 15_000
/** Maximum time optional ranked replies may add once the main thread is in hand. */
export const CONVERSION_REPLIES_TIMEOUT_MS = 2_500
/** Per-request ceiling for FxTwitter post/thread reads inside a conversion, leaving room for backup retry and fallbacks. */
export const FX_POST_ATTEMPT_TIMEOUT_MS = 5_000

export interface FetchPostsOptions {
  deadlineMs?: number
  repliesTimeoutMs?: number
  fxAttemptTimeoutMs?: number
  signal?: AbortSignal
}

const DEADLINE_EXCEEDED = new DOMException('Conversion deadline exceeded', 'TimeoutError')

interface Deadline {
  readonly signal: AbortSignal
  remainingMs(): number
  dispose(): void
}

function createDeadline(deadlineMs: number, parentSignal?: AbortSignal): Deadline {
  const controller = new AbortController()
  const expiresAt = Date.now() + deadlineMs
  const timer = setTimeout(() => controller.abort(DEADLINE_EXCEEDED), deadlineMs)
  const onParentAbort = () => controller.abort(parentSignal?.reason ?? DEADLINE_EXCEEDED)
  if (parentSignal) {
    if (parentSignal.aborted) onParentAbort()
    else parentSignal.addEventListener('abort', onParentAbort, { once: true })
  }
  return {
    signal: controller.signal,
    remainingMs: () => Math.max(0, expiresAt - Date.now()),
    dispose: () => {
      clearTimeout(timer)
      parentSignal?.removeEventListener('abort', onParentAbort)
    },
  }
}

function raceWithSignal<T>(promise: Promise<T>, signal: AbortSignal): Promise<T> {
  if (signal.aborted) {
    void promise.catch(() => {})
    return Promise.reject(signal.reason)
  }
  return new Promise<T>((resolve, reject) => {
    const onAbort = () => reject(signal.reason)
    signal.addEventListener('abort', onAbort, { once: true })
    promise.then(
      (value) => {
        signal.removeEventListener('abort', onAbort)
        resolve(value)
      },
      (error) => {
        signal.removeEventListener('abort', onAbort)
        reject(error)
      },
    )
  })
}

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

async function fetchStatusWithFallback(
  handle: string,
  id: string,
  deadline: Deadline,
  fxAttemptTimeoutMs: number,
  initial?: FxTweet,
  alternateThread = true,
): Promise<FetchResult> {
  const syndicationController = new AbortController()
  let syndication: Promise<FxTweet> | undefined
  let hedgedSyndication: FxTweet | undefined
  const startSyndication = () => {
    if (!syndication) {
      const signal = AbortSignal.any([deadline.signal, syndicationController.signal])
      syndication = fetchSyndicationStatus(handle, id, signal)
      // The hedge can fail before the primary settles. Keep that rejection
      // handled, while retaining it for the usual ordered fallback below.
      void syndication.then(
        (tweet) => { hedgedSyndication = tweet },
        () => {},
      )
    }
    return syndication
  }
  // Prepare the free fallback on a slow primary, but never accept it before
  // the primary fails or has a gap: it can contain less data or hide a private-post error.
  const hedge = setTimeout(() => {
    if (!deadline.signal.aborted) startSyndication()
  }, 250)

  const attempts: Array<{
    provider: FetchSource
    run: (signal: AbortSignal, stepMs?: number) => Promise<FxTweet | undefined>
  }> = [
    {
      provider: 'fxtwitter',
      run: (signal, stepMs) => fetchFxStatus(id, false, {
        signal,
        timeoutMs: fxAttemptTimeoutMs,
        ...(stepMs !== undefined ? { budgetMs: stepMs } : {}),
      }),
    },
    {
      provider: 'syndication',
      run: (signal) => raceWithSignal(startSyndication(), signal),
    },
  ]

  if (process.env.CONTEXT_DEV_API_KEY) {
    attempts.push({
      provider: 'contextdev',
      run: (signal) => fetchContextDevStatus(handle, id, signal),
    })
  }

  if (process.env.FIRECRAWL_API_KEY) {
    attempts.push({
      provider: 'firecrawl',
      run: (signal) => fetchFirecrawlStatus(handle, id, signal),
    })
  }

  let best = initial
  let repost: FxTweet | undefined
  let source: FetchSource = 'fxtwitter'
  let lastError: unknown
  let lastSource: FetchSource = 'fxtwitter'
  const failures: unknown[] = []
  const checkedQuotes = new Set([id])
  const enrichQuote = async (post: PostCandidate, remainingAfter: number): Promise<PostCandidate> => {
    const quoteId = expectedQuoteId(post)
    if (!quoteId || deadline.signal.aborted || deadline.remainingMs() <= 0) return post
    let quote = matchesStatus(post.quote, quoteId) ? post.quote : undefined
    if ((!quote || postGaps(quote).length) && !checkedQuotes.has(quoteId) && checkedQuotes.size < 4) {
      checkedQuotes.add(quoteId)
      const quoteController = new AbortController()
      let quoteTimer: ReturnType<typeof setTimeout> | undefined
      let quoteMs: number | undefined
      if (remainingAfter > 0) {
        quoteMs = Math.max(1, Math.floor(deadline.remainingMs() / (remainingAfter + 1)))
        quoteTimer = setTimeout(() => quoteController.abort(DEADLINE_EXCEEDED), quoteMs)
      }
      const quoteSignal = quoteTimer ? AbortSignal.any([deadline.signal, quoteController.signal]) : deadline.signal
      let direct: FxTweet | undefined
      try {
        direct = await raceWithSignal(
          Promise.resolve(fetchFxStatus(quoteId, false, {
            signal: quoteSignal,
            timeoutMs: fxAttemptTimeoutMs,
            ...(quoteMs !== undefined ? { budgetMs: quoteMs } : {}),
          })),
          quoteSignal,
        ).catch(() => undefined)
      } finally {
        if (quoteTimer) clearTimeout(quoteTimer)
      }
      if (matchesStatus(direct, quoteId)) {
        const candidate = normalizePostText(direct)
        quote = quote ? fillPostGaps(quote, candidate) : candidate
      }
    }
    if (quote && postGaps(quote).length) quote = await enrichQuote(quote, remainingAfter)
    return quote !== post.quote ? { ...post, quoted_status_id_str: quoteId, quote } : post
  }

  try {
    if (best) best = await enrichQuote(best, attempts.length)
    for (let index = 0; index < attempts.length; index += 1) {
      if (best && !postGaps(best).length) break
      const { provider, run } = attempts[index]
      const hasHedged = provider === 'syndication' && hedgedSyndication !== undefined
      if (!hasHedged && (deadline.signal.aborted || deadline.remainingMs() <= 0)) {
        failures.push(DEADLINE_EXCEEDED)
        break
      }

      // Divide the remaining deadline across the remaining providers so one
      // stalled provider (including an FxTwitter retry after a timed-out thread
      // read) cannot starve later fallbacks.
      const remainingProviders = attempts.length - index
      const stepController = new AbortController()
      let stepTimer: ReturnType<typeof setTimeout> | undefined
      let stepMs: number | undefined
      if (!hasHedged && remainingProviders > 1) {
        stepMs = Math.max(1, Math.floor(deadline.remainingMs() / remainingProviders))
        stepTimer = setTimeout(() => stepController.abort(DEADLINE_EXCEEDED), stepMs)
      }
      const stepSignal = stepTimer ? AbortSignal.any([deadline.signal, stepController.signal]) : deadline.signal

      try {
        const post = hasHedged ? hedgedSyndication : await raceWithSignal(run(stepSignal, stepMs), stepSignal)
        // Repost URLs resolve to the original. Require an explicit repost on the
        // direct status read and independent confirmation for that same request.
        if (!best && provider === 'fxtwitter' && post?.reposted_by?.id && post.id && post.id !== id && statusId(post.url) === post.id) {
          repost = post
        }
        if (provider === 'syndication' && repost?.id && matchesStatus(post, repost.id)) {
          best = normalizePostText(repost)
          checkedQuotes.add(repost.id)
        }
        if (!matchesStatus(post, best?.id ?? id)) {
          throw new ConvertError(502, 'Provider did not return the requested post.', `${provider}_mismatched_post`)
        }
        const candidate = normalizePostText(post)
        const improved = best ? fillPostGaps(best, candidate) : candidate
        if (improved !== best && index > 0) {
          trackFallback(lastSource, provider, !lastError || (lastError instanceof ConvertError && lastError.code?.endsWith('_empty')) ? 'primary_empty' : 'primary_error')
        }
        if (!best) source = provider
        best = await enrichQuote(improved, attempts.length - index - 1)
      } catch (error) {
        failures.push(error)
        // An out-of-credits skip says nothing about the post; keep the real failure.
        if (error instanceof ConvertError && error.code === 'firecrawl_unavailable') continue
        lastError = error
        if (isHardNotFound(error)) throw error
        if (provider === 'syndication' && stepController.signal.aborted) {
          syndicationController.abort(DEADLINE_EXCEEDED)
        }
      } finally {
        if (stepTimer) clearTimeout(stepTimer)
      }
      lastSource = provider
      if (provider === 'syndication' && alternateThread && !deadline.signal.aborted && deadline.remainingMs() > 0 &&
        (best ? postGaps(best).length : lastError instanceof ConvertError && lastError.code?.endsWith('_mismatched_post'))) {
        const remainingAfter = attempts.length - index - 1
        const threadController = new AbortController()
        let threadTimer: ReturnType<typeof setTimeout> | undefined
        let threadMs: number | undefined
        if (remainingAfter > 0) {
          threadMs = Math.max(1, Math.floor(deadline.remainingMs() / (remainingAfter + 1)))
          threadTimer = setTimeout(() => threadController.abort(DEADLINE_EXCEEDED), threadMs)
        }
        const threadSignal = threadTimer ? AbortSignal.any([deadline.signal, threadController.signal]) : deadline.signal
        let thread: FxTweet[] | undefined
        try {
          thread = await raceWithSignal(
            Promise.resolve(fetchFxThread(id, {
              signal: threadSignal,
              timeoutMs: fxAttemptTimeoutMs,
              ...(threadMs !== undefined ? { budgetMs: threadMs } : {}),
            })),
            threadSignal,
          ).catch(() => undefined)
        } finally {
          if (threadTimer) clearTimeout(threadTimer)
        }
        const focal = thread?.map(normalizePostText).find(post => matchesStatus(post, best?.id ?? id))
        if (focal) {
          const improved = best ? fillPostGaps(best, focal) : focal
          const enriched = await enrichQuote(improved, attempts.length - index - 1)
          if (!best || (enriched !== best && !postGaps(enriched).length)) source = 'fxtwitter'
          best = enriched
        }
      }
    }
  } finally {
    clearTimeout(hedge)
    syndicationController.abort(UPSTREAM_CANCELLED)
  }

  if (best) return withGaps([best], source)
  noteProviderNotFound(lastError, failures)
  if (deadline.signal.aborted) {
    throw lastError instanceof ConvertError
      ? lastError
      : new ConvertError(502, 'Status conversion exceeded its time budget.', 'upstream_error')
  }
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
  options: FetchPostsOptions = {},
): Promise<FetchResult> {
  const deadlineMs = options.deadlineMs ?? CONVERSION_DEADLINE_MS
  const repliesTimeoutMs = options.repliesTimeoutMs ?? CONVERSION_REPLIES_TIMEOUT_MS
  const fxAttemptTimeoutMs = options.fxAttemptTimeoutMs ?? FX_POST_ATTEMPT_TIMEOUT_MS
  const deadline = createDeadline(deadlineMs, options.signal)

  try {
    if (threadMode === 'off') {
      const result = await fetchStatusWithFallback(handle, id, deadline, fxAttemptTimeoutMs)
      return { ...result, tweets: annotateAndDedupe(result.tweets, result.tweets[0].id ?? id, []) }
    }

    const wantReplies = repliesMode !== 'off' && contextMode !== 'thread'
    const repliesController = new AbortController()
    const onDeadlineAbortReplies = () => repliesController.abort(UPSTREAM_CANCELLED)
    deadline.signal.addEventListener('abort', onDeadlineAbortReplies, { once: true })
    const ranking: FxReplyRanking = repliesMode === 'recent' ? 'recency' : 'likes'
    // Thread assembly and optional ranked replies are independent upstream calls.
    // Replies isolate their cooldown so an early reply 429 can never poison
    // mandatory parent/thread reads, and any thread error or reply timeout aborts
    // the reply fetch with UPSTREAM_CANCELLED so it neither lingers nor logs as a timeout.
    const threadPromise = fetchFxFullThread(id, { signal: deadline.signal, timeoutMs: fxAttemptTimeoutMs })
    let settledReplies: { done: true; value: FxTweet[] | undefined } | undefined
    const repliesPromise = wantReplies
      ? fetchFxConversationReplies(id, ranking, 10, repliesController.signal, false, true)
          .then(
            (value) => {
              settledReplies = { done: true, value }
              return value
            },
            () => {
              settledReplies = { done: true, value: undefined }
              return undefined
            },
          )
      : Promise.resolve<FxTweet[]>([])

    let threadSucceeded = false
    let threadFailure: unknown
    let unmatchedThread: FxTweet[] = []
    try {
      const rawThread = await raceWithSignal(threadPromise, deadline.signal)
      const assembledThread = rawThread.filter(post => post.id !== id || matchesStatus(post, id)).map(normalizePostText)
      const focal = assembledThread.find(post => matchesStatus(post, id))
      if (!focal) {
        unmatchedThread = assembledThread
        throw new ConvertError(502, 'Thread did not contain the requested post.', 'fxtwitter_mismatched_post')
      }
      const result = postGaps(focal).length && !deadline.signal.aborted && deadline.remainingMs() > 0
        ? await fetchStatusWithFallback(handle, id, deadline, fxAttemptTimeoutMs, focal, false)
        : undefined
      const enrichedThread = result ? assembledThread.map(post => post === focal ? result.tweets[0] : post) : assembledThread
      const thread = contextMode === 'thread'
        ? focalAuthorThread(enrichedThread, id, handle)
        : enrichedThread
      threadSucceeded = true

      let replies: FxTweet[] | undefined
      if (!wantReplies) {
        replies = []
      } else if (settledReplies?.done) {
        replies = settledReplies.value
      } else {
        const budgetMs = Math.min(repliesTimeoutMs, deadline.remainingMs())
        if (budgetMs <= 0 || deadline.signal.aborted) {
          repliesController.abort(UPSTREAM_CANCELLED)
          replies = undefined
        } else {
          let replyTimer: ReturnType<typeof setTimeout> | undefined
          try {
            replies = await Promise.race([
              repliesPromise,
              new Promise<undefined>((resolve) => {
                replyTimer = setTimeout(() => {
                  repliesController.abort(UPSTREAM_CANCELLED)
                  resolve(undefined)
                }, budgetMs)
              }),
            ])
          } finally {
            if (replyTimer) clearTimeout(replyTimer)
          }
        }
      }

      return {
        ...withGaps(annotateAndDedupe(thread, id, (replies ?? []).map(normalizePostText)), 'fxtwitter'),
        ...(replies === undefined && { repliesUnavailable: true }),
      }
    } catch (error) {
      if (isHardNotFound(error) || error instanceof ParentContextThrottleError) throw error
      if (deadline.signal.aborted) {
        noteProviderNotFound(error, [DEADLINE_EXCEEDED])
        throw error instanceof ConvertError
          ? error
          : new ConvertError(502, 'Status conversion exceeded its time budget.', 'upstream_error')
      }
      threadFailure = error
    } finally {
      deadline.signal.removeEventListener('abort', onDeadlineAbortReplies)
      if (!threadSucceeded) repliesController.abort(UPSTREAM_CANCELLED)
    }

    const result = await fetchStatusWithFallback(handle, id, deadline, fxAttemptTimeoutMs, undefined, false).catch(error => {
      noteProviderNotFound(error, [threadFailure])
      throw error
    })
    // FxTwitter served the post but not its thread, and no fallback warning says
    // the context is limited: walk the known parents, which fails retryably
    // rather than returning a complete-looking single post.
    const focal = result.tweets[0]
    const focalId = focal.id ?? id
    const repost = focalId !== id
    // Only the independently confirmed original can unlock the wrapper's thread.
    // The cancelled reply lookup targeted the wrapper, not the original.
    const index = repost ? unmatchedThread.findIndex(post => matchesStatus(post, focalId)) : -1
    let chain = index < 0 ? result.tweets : [...unmatchedThread.slice(0, index), focal, ...unmatchedThread.slice(index + 1)]
    const parentId = getParentStatusId(focal)
    if (result.source === 'fxtwitter' && parentId && !matchesStatus(unmatchedThread[index - 1], parentId)) {
      try {
        const parents = await raceWithSignal(
          fetchFxConversationChain(focalId, focal, { signal: deadline.signal, timeoutMs: fxAttemptTimeoutMs }),
          deadline.signal,
        )
        chain = parents.map(normalizePostText)
        if (index >= 0) chain.push(...unmatchedThread.slice(index + 1))
      } catch (error) {
        if (error instanceof ConvertError) throw error
        throw new ParentContextThrottleError(
          new ConvertError(502, 'The parent post could not be fetched within the conversion time budget. Retry shortly.', 'upstream_error', 30),
        )
      }
    }
    const thread = contextMode === 'thread' ? focalAuthorThread(chain, focalId, handle) : chain
    return {
      ...withGaps(annotateAndDedupe(thread, focalId, []), result.source),
      ...(repost && wantReplies && { repliesUnavailable: true }),
    }
  } finally {
    deadline.dispose()
  }
}
