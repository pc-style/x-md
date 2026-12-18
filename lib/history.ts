/**
 * Per-account post archive, so history collected once is reused.
 *
 * Every bulk import stores what it walked, keyed by handle; the next import of
 * that account reads the archive and only walks the gaps: newer than the
 * archive's newest post (top-up) and older than its oldest (backfill). The
 * archive always holds the full "with replies" timeline (own posts, replies and
 * reposts); the caller's filters are applied when serving from it.
 *
 * Store: the shared Upstash/Vercel KV Redis (lib/redis.ts) when configured, an
 * in-process map otherwise. Per handle:
 *   hist:{handle}:index  hash   count, oldest, newest, updated_at, floor_reached
 *   hist:{handle}:ids    zset   member = post id, score = post time in ms, from
 *                               the id's snowflake (dates carry whole seconds)
 *   hist:{handle}:posts  hash   post id -> JSON
 * All three expire `ARCHIVE_TTL_SECONDS` after the account's last import, so
 * archives nobody imports again leave the store instead of filling it.
 * Reads are bounded to the posts a response can use (a 3,500-post archive is
 * ~10 MB of JSON, half a second to move), and a write is one parallel round
 * of pipelined chunks; X costs seconds per page.
 *
 * Engagement counts in archived posts are as of the walk that stored them.
 * `refresh: true` re-walks the requested range and overwrites.
 */
import { waitUntil } from '@vercel/functions'
import { raceWithSignal } from './race-with-signal.js'
import { withHistoryLock } from './import-admission.js'
import { ConvertError } from './errors.js'
import { redisConfig, redisPipeline, type RedisCommand } from './redis.js'
import { importProfilePosts, isRepost, isReply, ownPost, postTime, type ImportInput, type ImportMeta, type ImportResult } from './import.js'
import type { FxAuthor, FxTweet } from './fxtwitter.js'
import type { SearchCaller } from './xsearch.js'

export interface HistoryIndex {
  handle: string
  count: number
  /** ISO 8601 of the oldest and newest non-repost post held. */
  oldest?: string
  newest?: string
  updated_at: string
  /** The archive reaches X's timeline floor: there is nothing older to fetch. */
  floor_reached: boolean
  /** Oldest original from the walk that reached the floor, excluding unrelated saved ranges. */
  timeline_floor?: string
  /** The time range walks have covered so far (ISO 8601); gaps are computed against this, not against post dates. */
  covered_since?: string
  covered_until?: string
  /** A missing upstream page left a gap that the next request must re-walk. */
  incomplete?: boolean
  coverage_version?: number
}

export interface HistoryMeta extends ImportMeta {
  /** Search results are cached separately and never prove timeline coverage. */
  historical_search?: { pages: number; added: number; retry_after?: number; policy?: string }
  archive: HistoryIndex & {
    /** Posts in this response that came from the archive rather than a fresh walk. */
    served: number
    /** Posts this request fetched upstream and added. */
    added: number
    /** Gaps that were walked: `top-up` (newer than the archive), `backfill` (older), `refresh` (the whole range). */
    walked: Array<'top-up' | 'backfill' | 'refresh'>
  }
}

export interface HistoryResult extends Omit<ImportResult, 'meta'> {
  meta: HistoryMeta
}

/** Gap walks overlap the archive edge by this much: X orders pages by conversation, not time. */
const EDGE_OVERLAP_MS = 6 * 3_600_000
/** Bumped when stored coverage or scores stop meaning what they did; an index from another version re-walks. 3: millisecond scores. */
const COVERAGE_VERSION = 3
/** A top-up is skipped when the archive was refreshed this recently. */
const FRESH_MS = 60_000
const MAX_STALE_MS = 3_600_000
/** Posts per Redis pipeline call, under Upstash's request size limit. */
const WRITE_CHUNK = 150
/** Write chunks in flight at once. */
const WRITE_PARALLEL = 6
/** Smallest archive read when filters may discard posts, so a filtered request does not crawl. */
const READ_CHUNK = 200
/** An archive expires this long after its account's last import; every import renews it. */
export const ARCHIVE_TTL_SECONDS = 90 * 86_400

// ---------------------------------------------------------------------------
// Store
// ---------------------------------------------------------------------------

/** An archived post with the score the store sorts it by; `post` is missing if its body is. */
interface Entry { id: string; score: number; post?: FxTweet }

/** The store's order: score descending, ties by id descending as Redis compares members (bytewise). */
const storeOrder = (a: Entry, b: Entry) => b.score - a.score || (a.id < b.id ? 1 : a.id > b.id ? -1 : 0)

interface Store {
  /** `renew` restarts the archive's idle expiry, for a read made by an import. */
  readIndex(handle: string, renew?: 'reader' | 'writer'): Promise<HistoryIndex | undefined>
  writeIndex(index: HistoryIndex): Promise<void>
  /** Scores each post by postTime; resolves with the number of posts archived for the handle afterwards. */
  put(handle: string, posts: FxTweet[]): Promise<number>
  /** Entries scored in [from, to] in store order; `page` skips `offset` of them and returns at most `count`. */
  range(handle: string, from: number, to: number, page?: { offset: number; count: number }): Promise<Entry[]>
  stats(handle: string): Promise<{ count: number }>
  clear(handle: string): Promise<void>
}

const memory = new Map<string, { index?: HistoryIndex; posts: Map<string, FxTweet> }>()
function bucket(handle: string) {
  const key = handle.toLowerCase()
  let entry = memory.get(key)
  if (!entry) memory.set(key, (entry = { posts: new Map() }))
  return entry
}

const memoryStore: Store = {
  async readIndex(handle) { return bucket(handle).index },
  async writeIndex(index) { bucket(index.handle).index = index },
  async put(handle, posts) { const b = bucket(handle); for (const post of posts) if (post.id) b.posts.set(post.id, post); return b.posts.size },
  async range(handle, from, to, page) {
    const all = [...bucket(handle).posts.values()].map((post): Entry => ({ id: post.id!, score: postTime(post), post })).filter((entry) => entry.score >= from && entry.score <= to).sort(storeOrder)
    return page ? all.slice(page.offset, page.offset + page.count) : all
  },
  async stats(handle) { return { count: bucket(handle).posts.size } },
  async clear(handle) { memory.delete(handle.toLowerCase()) },
}

function keys(handle: string) {
  const h = handle.toLowerCase()
  return { index: `hist:${h}:index`, ids: `hist:${h}:ids`, posts: `hist:${h}:posts` }
}

/**
 * Renew all three keys together, so an index never outlives the posts it
 * vouches for. EXPIRE on a missing key is a no-op.
 */
const expire = (k: ReturnType<typeof keys>): RedisCommand[] => [k.index, k.ids, k.posts].map((key) => ['EXPIRE', key, ARCHIVE_TTL_SECONDS])

function redisStore(config: NonNullable<ReturnType<typeof redisConfig>>): Store {
  const run = <T = unknown>(commands: RedisCommand[], timeoutMs = 5000) => redisPipeline<T>(config, commands, timeoutMs)
  return {
    async readIndex(handle, renew) {
      const k = keys(handle)
      const [reply, renewed, ids, posts] = await run<string[] | number>([['HGETALL', k.index], ...(renew ? expire(k) : [])])
      const flat = (reply.result ?? []) as string[]
      // An index that expired just after the read would not be written back by an archive-only import.
      if (!flat.length || renewed?.result === 0) return undefined
      const map: Record<string, string> = {}
      for (let i = 0; i < flat.length; i += 2) map[flat[i]] = flat[i + 1]
      // The pipeline is not atomic: at the old deadline the posts can expire
      // between the index renewal and theirs. An index whose posts are gone
      // vouches for nothing: drop what is left (the caller holds the handle's
      // lock), so the import walks again into an empty archive.
      if (renew && Number(map.count ?? 0) > 0 && (ids.result === 0 || posts.result === 0)) {
        if (renew === 'writer') await run([['DEL', k.index, k.ids, k.posts]])
        return undefined
      }
      return { handle: map.handle ?? handle, count: Number(map.count ?? 0), oldest: map.oldest || undefined, newest: map.newest || undefined, updated_at: map.updated_at ?? new Date(0).toISOString(), floor_reached: map.floor_reached === '1', timeline_floor: map.timeline_floor || undefined, covered_since: map.covered_since || undefined, covered_until: map.covered_until || undefined, incomplete: map.incomplete === '1', coverage_version: Number(map.coverage_version ?? 0) }
    },
    async writeIndex(index) {
      const k = keys(index.handle)
      await run([['HSET', k.index, 'handle', index.handle, 'count', index.count, 'oldest', index.oldest ?? '', 'newest', index.newest ?? '', 'updated_at', index.updated_at, 'floor_reached', index.floor_reached ? '1' : '0', 'timeline_floor', index.timeline_floor ?? '', 'covered_since', index.covered_since ?? '', 'covered_until', index.covered_until ?? '', 'incomplete', index.incomplete ? '1' : '0', 'coverage_version', COVERAGE_VERSION], ...expire(k)])
    },
    async put(handle, posts) {
      const k = keys(handle)
      const chunks: RedisCommand[][] = []
      for (let i = 0; i < posts.length; i += WRITE_CHUNK) {
        const chunk = posts.slice(i, i + WRITE_CHUNK).filter((post) => post.id)
        if (!chunk.length) continue
        const zadd: RedisCommand = ['ZADD', k.ids]
        const hset: RedisCommand = ['HSET', k.posts]
        for (const post of chunk) {
          zadd.push(postTime(post), post.id!)
          hset.push(post.id!, JSON.stringify(post))
        }
        // Readers discover IDs through ZRANGE. Publish the bodies first.
        chunks.push([hset, zadd, ['ZCARD', k.ids], ...expire(k)])
      }
      if (!chunks.length) {
        const [count] = await run<number>([['ZCARD', k.ids]])
        return Number(count.result ?? 0)
      }
      // Chunks only add members and each counts after its own ZADD, so the
      // largest count is the one taken after every chunk had landed. A failed
      // chunk fails the write only once its siblings have landed too: the
      // caller holds this handle's lock until `put` settles, and a write still
      // in flight after that could overwrite the next holder's newer copy.
      let count = 0
      for (let i = 0; i < chunks.length; i += WRITE_PARALLEL) {
        const replies = await Promise.allSettled(chunks.slice(i, i + WRITE_PARALLEL).map((commands) => run<number>(commands, 10_000)))
        for (const reply of replies) {
          if (reply.status === 'rejected') throw reply.reason
          // A pipeline answers 200 even when one of its commands failed.
          const failed = reply.value.find((command) => command.error)
          if (failed) throw new Error(`redis ${failed.error}`)
          count = Math.max(count, Number(reply.value[2]?.result ?? 0))
        }
      }
      return count
    },
    async range(handle, from, to, page) {
      const k = keys(handle)
      const [scored] = await run<string[]>([['ZRANGE', k.ids, to, from, 'BYSCORE', 'REV', ...(page ? ['LIMIT', page.offset, page.count] : []), 'WITHSCORES']])
      if (scored.error || !scored.result) throw new Error('Archive range lookup failed')
      const flat = scored.result
      const entries: Entry[] = []
      for (let i = 0; i < flat.length; i += 2) entries.push({ id: flat[i], score: Number(flat[i + 1]) })
      if (!entries.length) return []
      // The REST response limit applies to the whole pipeline, not each
      // HMGET. Reuse the write batch size, with bounded parallel reads.
      const readBatch = async (batch: Entry[]) => {
        const [reply] = await run<(string | null)[]>([['HMGET', k.posts, ...batch.map(entry => entry.id)]], 15_000)
        if (reply.error || reply.result?.length !== batch.length) throw new Error('Archive body lookup failed')
        reply.result.forEach((raw, i) => {
          if (raw) batch[i].post = JSON.parse(raw) as FxTweet
        })
      }
      for (let offset = 0; offset < entries.length;) {
        const reads = []
        for (let i = 0; i < 3 && offset < entries.length; i++, offset += WRITE_CHUNK) {
          reads.push(readBatch(entries.slice(offset, offset + WRITE_CHUNK)))
        }
        await settleAll(reads)
      }
      return entries
    },
    async stats(handle) {
      const [count] = await run<number>([['ZCARD', keys(handle).ids]])
      return { count: Number(count.result ?? 0) }
    },
    async clear(handle) { const k = keys(handle); await run([['DEL', k.index, k.ids, k.posts]]) },
  }
}

let override: Store | undefined
function store(): Store {
  if (override) return override
  const config = redisConfig()
  return config ? redisStore(config) : memoryStore
}

/** Test hook: swap the store (pass `undefined` to restore) and clear memory. */
export function resetHistoryStore(replacement?: Store): void {
  override = replacement
  memory.clear()
}

export function historyPersistent(): boolean {
  return redisConfig() !== undefined
}

/** Read an account's archive index without walking anything. */
export async function readHistoryIndex(handle: string): Promise<HistoryIndex | undefined> {
  return store().readIndex(handle)
}

// ---------------------------------------------------------------------------
// Import through the archive
// ---------------------------------------------------------------------------

export interface HistoryInput extends Omit<ImportInput, 'withReplies' | 'withReposts' | 'onlyReplies'> {
  searchCaller?: SearchCaller
  withReplies?: boolean
  withReposts?: boolean
  onlyReplies?: boolean
  /** Re-walk the whole requested range and overwrite archived posts in it. */
  refresh?: boolean
}

interface Coverage { since?: number; until: number; floor: boolean; timelineFloor?: string }

/**
 * Write the index for posts already stored (`count` is the archive size that
 * `put` reported). `previous` is the index as read under this handle's lock,
 * so it is still current.
 */
async function record(s: Store, handle: string, posts: FxTweet[], count: number | undefined, covered: Coverage[], incomplete: boolean, previous: HistoryIndex | undefined): Promise<HistoryIndex> {
  if (!posts.length && !covered.length && previous && !incomplete) return previous
  const stats = { count: count ?? (await s.stats(handle)).count }
  // Oldest/newest come from the posts this request added (reposts excluded:
  // they carry the original's date) merged with what the index already said.
  const times = posts.filter((post) => !isRepost(post)).map(postTime).filter(Boolean)
  const oldestMs = Math.min(...times, previous?.oldest ? Date.parse(previous.oldest) : Infinity)
  const newestMs = Math.max(...times, previous?.newest ? Date.parse(previous.newest) : -Infinity)
  // Only advertise a contiguous covered range. A capped top-up or a refresh
  // can be disjoint from the old archive; retaining its old lower bound would
  // hide the unfetched gap forever. Keep the newest interval conservatively.
  const intervals = [...covered]
  if (previous?.covered_until && previous.coverage_version === COVERAGE_VERSION && !previous.incomplete) intervals.push({
    since: previous.floor_reached ? undefined : previous.covered_since ? Date.parse(previous.covered_since) : previous.oldest ? Date.parse(previous.oldest) : Date.parse(previous.covered_until),
    until: Date.parse(previous.covered_until), floor: previous.floor_reached,
  })
  intervals.sort((a, b) => b.until - a.until)
  let coverage = intervals[0]
  for (const interval of intervals.slice(1)) {
    if (interval.until < (coverage.since ?? -Infinity)) break
    coverage = { since: coverage.since === undefined || interval.since === undefined ? undefined : Math.min(coverage.since, interval.since), until: coverage.until, floor: coverage.floor || interval.floor }
  }
  const floor = coverage?.floor ?? false
  const coveredSince = coverage?.since
  const coveredUntil = coverage?.until
  const index: HistoryIndex = {
    handle,
    count: stats.count,
    oldest: Number.isFinite(oldestMs) ? new Date(oldestMs).toISOString() : undefined,
    newest: Number.isFinite(newestMs) ? new Date(newestMs).toISOString() : undefined,
    updated_at: new Date().toISOString(),
    floor_reached: floor,
    timeline_floor: floor ? covered.find(interval => interval.floor)?.timelineFloor ?? previous?.timeline_floor : undefined,
    incomplete,
    coverage_version: COVERAGE_VERSION,
    covered_since: coveredSince === undefined ? undefined : new Date(coveredSince).toISOString(),
    covered_until: coveredUntil ? new Date(coveredUntil).toISOString() : previous?.incomplete ? undefined : previous?.covered_until,
  }
  await s.writeIndex(index)
  return index
}

/** Wait for every task, then fail with the first failure: a failed read must not leave a walk running unwatched. */
async function settleAll(tasks: Array<Promise<unknown> | undefined>): Promise<void> {
  for (const result of await Promise.allSettled(tasks)) if (result.status === 'rejected') throw result.reason
}

/**
 * Newest-first posts in [from, to] that pass `wanted`, at most `need` of them,
 * read in pages so a large archive is not pulled whole for a short answer.
 */
async function readWanted(s: Store, handle: string, from: number, to: number, wanted: (post: FxTweet) => boolean, need: number, unfiltered: boolean, repair?: Set<string>): Promise<Entry[]> {
  const out: Entry[] = []
  const count = unfiltered ? need : Math.max(need * 2, READ_CHUNK)
  const missing: string[] = []
  for (let offset = 0; ; offset += count) {
    const page = await s.range(handle, from, to, { offset, count })
    for (const entry of page) {
      if (!entry.post) missing.push(entry.id)
      else if (wanted(entry.post)) out.push(entry)
    }
    if (out.length >= need) return out.slice(0, need)
    if (page.length < count) {
      if (missing.length && !repair) throw new Error('Archive is missing post bodies')
      for (const id of missing) repair?.add(id)
      return out
    }
  }
}

export async function importWithHistory(input: HistoryInput): Promise<HistoryResult> {
  const result = await readTimeline(input)
  const { meta } = result
  if (input.searchCaller && !meta.warnings?.length && (meta.floor_reached || (input.until && !meta.count && !meta.truncated))) {
    await extendHistory(result, input, input.searchCaller)
  }
  for (const post of result.posts) input.onPost?.(post)
  return result
}

// A date cursor cannot split a millisecond. Never issue a cursor that skips IDs.
function pageSize(posts: FxTweet[], cap: number) {
  if (posts.length <= cap) return posts.length
  const next = postTime(posts[cap])
  let end = cap
  while (end && postTime(posts[end - 1]) === next) end--
  if (end) return end
  throw new ConvertError(400, 'More than max_posts posts share one timestamp. Increase max_posts and retry this range.', 'invalid_option')
}

// Keep indexed search outside the writer lock. Its pages use the ordinary search
// cache and caller quotas; incomplete search coverage must never extend the index.
async function extendHistory(result: HistoryResult, input: HistoryInput, caller: SearchCaller) {
  const { meta, posts } = result
  const start = Date.now()
  const lower = input.since?.getTime() ?? 0
  // Older archives lack a page position. Overlap their last few originals so
  // an isolated conversation root cannot move the search back years.
  const tail = meta.archive.timeline_floor || input.until || input.since ? [] : posts.filter(p => !isRepost(p)).slice(-3)
  const floor = meta.archive.timeline_floor ? Date.parse(meta.archive.timeline_floor) : tail.length ? postTime(tail[0]) : Infinity
  const upper = Math.min(Date.parse(meta.until), floor - 1)
  if (upper <= lower) return
  const cap = input.maxPosts ?? 500
  // A repost carries the original's date and can fall below the timeline floor.
  // Only posts newer than the search window are guaranteed to keep their place.
  if (posts.length && (posts.length >= cap || meta.truncated) && postTime(posts[posts.length - 1]) > upper) {
    meta.truncated = true
    meta.next_until = new Date(postTime(posts[posts.length - 1]) - 1).toISOString()
    return
  }
  const byId = new Map(posts.map(post => [post.id, post]))
  const timelineIds = new Set(byId.keys())
  const { browse } = await import('./browse.js')
  // Search bounds are whole seconds and exclusive at the top. Filter the
  // extra fraction locally so two posts in the same second can span calls.
  const until = new Date((Math.floor(upper / 1000) + 1) * 1000).toISOString()
  let cursor: string | undefined
  let boundary = upper
  let pages = 0
  let more = true
  let throttled: ConvertError | undefined
  try {
    while (pages < 3 && more) {
      input.signal?.throwIfAborted()
      const pending = browse({
        resource: 'search', q: `from:${input.handle}`, feed: 'latest', format: 'json', require_live: true,
        limit: 20, since: meta.since, until, cursor, caller, nocache: input.refresh,
      })
      const page = input.signal ? await raceWithSignal(pending, input.signal) : await pending
      pages++
      const before = boundary
      for (const post of page.posts ?? []) {
        const time = postTime(post)
        if (!post.id || !ownPost(post, input.handle) || time < lower || time > upper || !time) continue
        boundary = Math.min(boundary, time - 1)
        if (matchesFilters(post, input) && !byId.has(post.id)) byId.set(post.id, post)
      }
      if (page.warnings?.length || (page.nextCursor && (cursor === page.nextCursor || before === boundary))) {
        meta.warnings = ['page_missing']
        break
      }
      cursor = page.nextCursor
      more = !!cursor
      if (byId.size >= cap && [...byId.values()].filter(post => postTime(post) > boundary).length >= cap) break
    }
  } catch (error) {
    const timedOut = input.signal?.aborted && input.signal.reason === error && input.signal.reason?.name === 'TimeoutError'
    if (!byId.size || !(timedOut || (error instanceof ConvertError && (error.status >= 500 || error.status === 429)))) throw error
    if (error instanceof ConvertError && error.status === 429) throttled = error
    meta.warnings = ['page_missing']
  }
  const sorted = [...byId.values()].sort((a, b) => postTime(b) - postTime(a))
  result.posts = sorted.slice(0, pageSize(sorted, cap))
  const originals = result.posts.filter(post => !isRepost(post))
  if (originals.length) {
    meta.newest = new Date(postTime(originals[0])).toISOString()
    meta.oldest = new Date(postTime(originals[originals.length - 1])).toISOString()
  }
  if (sorted.length > cap || (meta.truncated && result.posts.length === cap)) {
    const cutoff = postTime(result.posts[result.posts.length - 1]) - 1
    boundary = more ? Math.max(boundary, cutoff) : cutoff
  }
  meta.truncated = meta.truncated || more || sorted.length > cap
  meta.next_until = meta.truncated && boundary > lower && boundary < Date.parse(meta.until) ? new Date(boundary).toISOString() : undefined
  meta.count = result.posts.length
  meta.historical_search = { pages, added: result.posts.filter(p => !timelineIds.has(p.id)).length, retry_after: throttled?.retryAfter, policy: throttled?.policy }
  meta.archive.served = Math.min(meta.archive.served, meta.count - meta.historical_search.added)
  meta.duration_ms += Date.now() - start
}

function matchesFilters(post: FxTweet, input: HistoryInput) {
  if (isRepost(post)) return input.withReposts !== false && !input.onlyReplies
  if (input.onlyReplies) return isReply(post)
  return input.withReplies !== false || !isReply(post)
}

async function readTimeline(input: HistoryInput): Promise<HistoryResult> {
  if (!input.refresh) {
    const index = await store().readIndex(input.handle, 'reader')
    if (index?.covered_until && !index.incomplete && index.coverage_version === COVERAGE_VERSION) {
      const end = Date.parse(index.covered_until)
      const until = input.until?.getTime() ?? Date.now()
      // Explicit ranges are exact. Only an open-ended request can accept an older snapshot.
      const recent = !input.until && until - end <= MAX_STALE_MS && (input.since?.getTime() ?? 0) < end
      if (until <= end || recent) {
        const result = await importHistory(input, index)
        if (result.meta.archive.walked.length === 0 && until - end >= FRESH_MS) {
          waitUntil(refreshLatest(input, end, until).catch(error => {
            if (!(error instanceof ConvertError && error.code === 'import_busy')) console.warn('Archive top-up failed', error)
          }))
        }
        return result
      }
    }
  }
  return withHistoryLock(input.handle, () => importHistory(input))
}

async function refreshLatest(input: HistoryInput, end: number, until: number) {
  const { handle, owner, concurrency } = input
  await withHistoryLock(handle, async () => {
    const s = store()
    const previous = await s.readIndex(handle, 'writer')
    if (!previous?.covered_until || previous.incomplete || previous.coverage_version !== COVERAGE_VERSION || Date.parse(previous.covered_until) !== end) return
    const since = end - EDGE_OVERLAP_MS
    // Workers give background work 30 seconds after the response. Leave time to persist and unlock.
    const { posts, meta } = await importProfilePosts({ handle, owner, concurrency, since: new Date(since), until: new Date(until), withReplies: true, withReposts: true, maxPosts: 5000, signal: AbortSignal.timeout(20_000) })
    if (meta.truncated || meta.warnings?.length) return
    const count = posts.length ? await s.put(handle, posts) : previous.count
    await record(s, handle, posts, count, [{ since, until, floor: meta.floor_reached }], false, previous)
  })
}

async function importHistory(input: HistoryInput, snapshot?: HistoryIndex): Promise<HistoryResult> {
  const s = store()
  const startedAt = Date.now()
  const handle = input.handle
  const until = input.until?.getTime() ?? (snapshot?.covered_until ? Date.parse(snapshot.covered_until) : Date.now())
  const since = input.since?.getTime()
  if (since !== undefined && since >= until) throw new ConvertError(400, '`since` must be earlier than `until`.', 'invalid_option')
  const maxPosts = input.maxPosts ?? 500
  let capped = false
  const withReplies = input.withReplies ?? true
  const withReposts = input.withReposts ?? true
  const onlyReplies = input.onlyReplies ?? false
  const wanted = (post: FxTweet) => ownPost(post, handle) && matchesFilters(post, input)

  const emitted = new Map<string, number>()
  const emit = (post: FxTweet) => {
    if (!post.id || emitted.has(post.id) || !wanted(post)) return
    emitted.set(post.id, postTime(post))
    // Stream only the final selection: concurrent arrivals can be evicted by newer posts.
  }

  // The lock holds every other writer off this handle, so this read stays current for `record`.
  const previous = snapshot ?? await s.readIndex(handle, 'writer')
  // Scores before version 3 held whole seconds, which every `until` inside the
  // second still matches. Re-score the stored bodies in place, so no archived
  // post goes missing; the version mismatch re-walks coverage separately.
  if (previous && (previous.coverage_version ?? 0) < COVERAGE_VERSION) {
    const stored = (await s.range(handle, 0, Number.MAX_SAFE_INTEGER)).flatMap((entry) => (entry.post ? [entry.post] : []))
    if (stored.length) await s.put(handle, stored)
  }
  let index = input.refresh ? undefined : previous
  const walked: HistoryMeta['archive']['walked'] = []
  let profile: FxAuthor | undefined
  let added = 0
  const walks: Array<Pick<ImportMeta, 'windows' | 'pages' | 'retried_pages' | 'estimated_rate_per_hour' | 'concurrency'>> = []
  const fresh: FxTweet[] = []
  const warnings: NonNullable<ImportMeta['warnings']> = []
  let resumeAt = -Infinity
  const covered: Coverage[] = []
  const walk = async (kind: HistoryMeta['archive']['walked'][number], from: number | undefined, to: number, maxPosts: number) => {
    walked.push(kind)
    const result = await importProfilePosts({
      handle, since: from === undefined ? undefined : new Date(from), until: new Date(to), maxPosts: !withReplies || !withReposts || onlyReplies ? 5000 : maxPosts,
      concurrency: input.concurrency, withReplies: true, withReposts: true, signal: input.signal, tuning: input.tuning, owner: input.owner,
      onPost: (post) => { if (postTime(post) <= until && (since === undefined || postTime(post) >= since || isRepost(post))) emit(post) },
    })
    fresh.push(...result.posts)
    capped ||= result.meta.truncated
    if (result.meta.warnings?.length) {
      warnings.push(...result.meta.warnings)
      resumeAt = Math.max(resumeAt, Date.parse(result.meta.next_until ?? result.meta.until))
    }
    profile ??= result.profile
    walks.push(result.meta)
    // A capped walk did not reach `from`; what it covered ends at its oldest post.
    const reachedFrom = !result.meta.truncated
    if (!result.meta.warnings?.length) covered.push({
      since: reachedFrom && result.meta.floor_reached ? undefined : reachedFrom ? from : (result.meta.next_until ? Date.parse(result.meta.next_until) : result.meta.oldest ? Date.parse(result.meta.oldest) : to),
      until: to, floor: reachedFrom && result.meta.floor_reached, timelineFloor: result.timelineFloor ?? result.meta.oldest,
    })
    return result
  }

  // Only the newest `maxPosts` (plus one, to tell a full answer from a
  // truncated one) can reach the body, and a gap walk only needs to know
  // whether the archive already holds that many. The read runs alongside the
  // first walk; together with the walked posts it is the final body.
  const unfiltered = withReplies && withReposts && !onlyReplies
  const missing = new Set<string>()
  const archived = readWanted(s, handle, since ?? 0, until, wanted, maxPosts + 1, unfiltered, missing)

  if (snapshot) {
    const entries = await archived
    const start = snapshot.covered_since ? Date.parse(snapshot.covered_since) : Infinity
    if (!snapshot.floor_reached && (since ?? 0) < start) {
      // A capped archive can still prove the whole first page, but not a gap below it.
      if (!entries[maxPosts - 1] || entries[maxPosts - 1].score < start) {
        return withHistoryLock(handle, () => importHistory(input))
      }
      capped = true
    }
  } else if (!index || index.incomplete || index.coverage_version !== COVERAGE_VERSION) {
    await settleAll([walk('refresh', since, until, maxPosts), archived])
  } else {
    const coveredUntil = index.covered_until ? Date.parse(index.covered_until) : (index.newest ? Date.parse(index.newest) : undefined)
    const coveredSince = index.floor_reached ? undefined : index.covered_since ? Date.parse(index.covered_since) : (index.oldest ? Date.parse(index.oldest) : undefined)
    const refreshedAt = Date.parse(index.updated_at)
    // Skip the top-up when the archive was refreshed moments ago and the request
    // reaches no further than moments past that refresh.
    const freshEnough = !input.until && Date.now() - refreshedAt < FRESH_MS && until - refreshedAt < FRESH_MS
    // The archive read and the top-up are independent; only the backfill decision needs both.
    await settleAll([
      archived.then((entries) => { for (const entry of entries) emit(entry.post!) }),
      coveredUntil === undefined || (until > coveredUntil && !freshEnough)
        ? walk('top-up', coveredUntil === undefined ? since : Math.max(since ?? 0, coveredUntil - EDGE_OVERLAP_MS), until, maxPosts)
        : undefined,
    ])
    const needOlder = !index.floor_reached && (since === undefined || coveredSince === undefined || since < coveredSince)
    // Archived posts below the covered range can sit under an unwalked gap, so
    // only posts inside it show the cap is already filled with the newest posts.
    const proven = [...emitted.values()].filter((at) => coveredSince === undefined || at >= coveredSince).length
    if (needOlder && proven < maxPosts && !warnings.length) {
      // The walk keeps its newest posts, and archived ones above `until` only
      // re-walk the edge: leave room for them, or a small cap never gets past it.
      // The overlap stays inside known coverage, where the archive holds every post.
      const top = coveredSince === undefined ? until : Math.min(coveredSince + EDGE_OVERLAP_MS, coveredUntil ?? Infinity)
      const above = top > until ? (await s.range(handle, until + 1, top, { offset: 0, count: 5000 })).length : 0
      try {
        await walk('backfill', since, top, Math.min(5000, maxPosts + above))
      } catch (error) {
        const deadline = input.signal?.aborted && input.signal.reason === error && input.signal.reason?.name === 'TimeoutError'
        // A busy second walk must not discard a completed top-up. Preserve
        // Retry-After when no fresh work has succeeded yet.
        if (!proven || !(deadline || (error instanceof ConvertError && error.status >= 500 && (error.code !== 'import_busy' || walks.length)))) throw error
        capped = true
        warnings.push('page_missing')
        resumeAt = coveredSince ?? top
      }
    } else if (needOlder) {
      // The archive alone filled the cap, so the older part of the range was
      // never walked: the caller has to know there is more than it got.
      capped = true
    }
  }
  // Walks overlap at their edges; the last copy of a post is the one stored.
  const stored = new Map<string, FxTweet>()
  for (const post of fresh) if (post.id) stored.set(post.id, post)
  const count = stored.size ? await s.put(handle, [...stored.values()]) : undefined
  for (const id of missing) if (!stored.has(id)) throw new Error('Archive is missing post bodies')
  index = snapshot ?? await record(s, handle, fresh, count, covered, warnings.length > 0, previous)
  added = fresh.length

  // Final body, filtered and capped, newest first: what a read of the archive
  // would now return. The lock kept every other writer out, so that is the
  // first read with the posts just stored laid over it, in store order.
  const read = await archived
  const last = read.at(-1)
  const selection = new Map(read.map((entry) => [entry.id, entry]))
  // A stored post that leaves the read's span (filtered out, or rescored below
  // its last entry) frees a place that only an unread post could take.
  let vacated = false
  for (const [id, post] of stored) {
    const entry = { id, score: postTime(post), post }
    const inRange = entry.score >= (since ?? 0) && entry.score <= until && wanted(post)
    if (selection.has(id) && (!inRange || (last && storeOrder(entry, last) > 0))) vacated = true
    if (inRange) selection.set(id, entry)
    else selection.delete(id)
  }
  const selected = vacated && read.length > maxPosts ? await readWanted(s, handle, since ?? 0, until, wanted, maxPosts + 1, unfiltered) : [...selection.values()].sort(storeOrder)
  let posts = selected.slice(0, maxPosts + 1).map((entry) => entry.post!)
  const truncated = posts.length > maxPosts || capped
  if (truncated) posts = posts.slice(0, pageSize(posts, maxPosts))
  const originals = posts.filter((post) => !isRepost(post))
  const oldest = originals.length ? postTime(originals[originals.length - 1]) : undefined
  const continuation = Math.min(until - 1, Math.max(resumeAt, oldest ?? -Infinity, index.covered_since ? Date.parse(index.covered_since) : 0))
  if (warnings.length && !posts.length && (continuation >= until - 1 || continuation <= (since ?? 0))) {
    throw new ConvertError(502, 'No matching posts were recovered. Retry the same range.', 'partial_upstream_failure', 10)
  }
  const freshIds = new Set(fresh.map((post) => post.id))
  const sum = (key: 'windows' | 'pages' | 'retried_pages') => walks.reduce((a, w) => a + (w[key] ?? 0), 0)
  const meta: HistoryMeta = {
    handle,
    count: posts.length,
    since: since === undefined ? undefined : new Date(since).toISOString(),
    until: new Date(until).toISOString(),
    oldest: oldest === undefined ? undefined : new Date(oldest).toISOString(),
    newest: originals.length ? new Date(postTime(originals[0])).toISOString() : undefined,
    truncated,
    floor_reached: warnings.length ? false : index.floor_reached,
    covered_since: index.covered_since,
    // `until` is inclusive, so a continuation must sit strictly below it to make progress.
    next_until: truncated && (oldest !== undefined || warnings.length) && continuation > (since ?? 0) ? new Date(continuation).toISOString() : undefined,
    warnings: warnings.length ? [...new Set(warnings)] : undefined,
    with_replies: withReplies,
    with_reposts: withReposts,
    only_replies: onlyReplies,
    concurrency: walks[0]?.concurrency ?? input.concurrency ?? 0,
    windows: sum('windows'),
    pages: sum('pages'),
    retried_pages: sum('retried_pages'),
    duration_ms: Date.now() - startedAt,
    estimated_rate_per_hour: walks[0]?.estimated_rate_per_hour ?? 0,
    source: 'fxtwitter',
    archive: { ...index, served: posts.filter((post) => !freshIds.has(post.id)).length, added, walked },
  }
  return { profile, posts, meta }
}
