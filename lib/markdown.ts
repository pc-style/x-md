import { articleToMarkdown } from './article-markdown.js'
import { playbackUrl } from './post-completeness.js'
import type { FxAuthor, FxMedia, FxMediaItem, FxPoll, FxTweet } from './fxtwitter.js'
import type { OutputFormat } from './converter.js'

export type UserinfoLevel = 'off' | 'author' | 'all'

export interface RenderOptions {
  format: OutputFormat
  userinfo: UserinfoLevel
  canonicalUrl: string
  compact?: boolean
  /** On a cache fill, exercise metadata hidden by the first requested view. */
  validateHidden?: boolean
}

function mediaItems(media?: FxMedia): FxMediaItem[] {
  if (!media) return []
  if (media.all?.length) return media.all
  return [...(media.photos ?? []), ...(media.videos ?? []), ...(media.animated ?? [])]
}

function renderMedia(media?: FxMedia): string[] {
  const lines: string[] = []
  for (const item of mediaItems(media)) {
    const type = (item.type ?? '').toLowerCase()
    const motion = ['video', 'gif', 'animated_gif'].includes(type)
    const url = motion ? playbackUrl(item) : item.url ?? item.thumbnail_url
    const thumb = item.thumbnail_url ?? (motion && !url ? item.url : undefined)
    if (!url && !thumb) continue

    if (type === 'photo' || type === 'image') {
      lines.push(`> ![image](${url})`)
    } else if (type === 'video') {
      if (url) lines.push(`> [video](${url})`)
      if (thumb && thumb !== url) lines.push(`> ![video thumbnail](${thumb})`)
      const details = [
        item.duration_ms != null ? `duration: ${item.duration_ms}ms` : undefined,
        item.width != null && item.height != null ? `${item.width}×${item.height}` : undefined,
        item.bitrate != null ? `${item.bitrate}bps` : undefined,
      ].filter((part): part is string => Boolean(part))
      if (details.length) lines.push(`> Video: ${details.join(' · ')}`)
      const variants = item.variants?.filter(variant => playbackUrl({ ...item, url: variant.url, format: variant.content_type, variants: undefined, formats: undefined }))
      if (variants?.length) {
        lines.push(`> Variants: ${variants.map((variant) => `[${variant.bitrate ? `${variant.bitrate}bps` : variant.content_type ?? 'MP4'}](${variant.url})`).join(' · ')}`)
      }
    } else if (type === 'gif' || type === 'animated_gif') {
      if (url) lines.push(`> [animated_gif](${url})`)
      if (thumb && thumb !== url) lines.push(`> ![animated_gif thumbnail](${thumb})`)
    } else if (url) {
      lines.push(`> [media](${url})`)
    }
  }
  return lines
}

function renderPoll(poll?: FxPoll): string[] {
  if (!poll?.choices?.length) return []
  const header = [
    'Poll',
    poll.total_votes != null ? `${poll.total_votes.toLocaleString('en-US')} ${poll.total_votes === 1 ? 'vote' : 'votes'}` : undefined,
    poll.time_left_en,
  ].filter((part): part is string => Boolean(part)).join(' · ')
  const lines = [`${header}:`]
  for (const choice of poll.choices) {
    const results = [
      choice.percentage != null ? `${choice.percentage}%` : undefined,
      choice.count != null ? `(${choice.count.toLocaleString('en-US')} ${choice.count === 1 ? 'vote' : 'votes'})` : undefined,
    ].filter((part): part is string => Boolean(part)).join(' ')
    lines.push(`- ${choice.label ?? ''}${results ? `: ${results}` : ''}`)
  }
  return lines
}

function authorInfoBlock(author: FxAuthor): string[] {
  const lines: string[] = ['### Author', '']
  if (author.name) lines.push(`- **Name:** ${author.name}`)
  if (author.screen_name) lines.push(`- **Handle:** @${author.screen_name}`)
  if (author.description) lines.push(`- **Bio:** ${author.description}`)
  if (author.location) lines.push(`- **Location:** ${author.location}`)
  if (author.website?.display_url || author.website?.url) {
    lines.push(`- **Website:** ${author.website.display_url ?? author.website.url}`)
  }
  if (author.followers != null) lines.push(`- **Followers:** ${author.followers.toLocaleString()}`)
  if (author.following != null) lines.push(`- **Following:** ${author.following.toLocaleString()}`)
  if (author.joined) lines.push(`- **Joined:** ${author.joined}`)
  lines.push('')
  return lines
}

function statsLine(tweet: FxTweet): string | undefined {
  const parts: string[] = []
  if (tweet.likes != null) parts.push(`${tweet.likes.toLocaleString()} likes`)
  if (tweet.retweets != null) parts.push(`${tweet.retweets.toLocaleString()} reposts`)
  if (tweet.replies != null) parts.push(`${tweet.replies.toLocaleString()} replies`)
  if (tweet.views != null) parts.push(`${tweet.views.toLocaleString()} views`)
  return parts.length ? parts.join(' · ') : undefined
}

function tweetUrl(tweet: FxTweet, fallback?: string): string {
  if (tweet.url) return tweet.url
  const handle = tweet.author?.screen_name
  const id = tweet.id
  if (handle && id) return `https://x.com/${handle}/status/${id}`
  return fallback ?? 'Unavailable (post identity missing)'
}

function renderQuote(quote: FxTweet): string[] {
  const lines: string[] = ['> **Quoted post**', '>']
  const author = quote.author?.name ?? quote.author?.screen_name ?? 'Unknown'
  const handle = quote.author?.screen_name
  lines.push(`> **${author}**${handle ? ` @${handle}` : ''}`)
  if (quote.text) {
    for (const line of quote.text.split('\n')) {
      lines.push(`> ${line}`)
    }
  }
  if (quote.article) {
    for (const line of articleToMarkdown(quote.article).join('\n').split('\n')) lines.push(`> ${line}`)
  }
  const poll = renderPoll(quote.poll)
  // A blank quote line ends the choice list, so the next line is not part of its last item.
  if (poll.length) lines.push(...poll.map((line) => `> ${line}`), '>')
  for (const mediaLine of renderMedia(quote.media)) {
    lines.push(`> ${mediaLine.replace(/^> /, '')}`)
  }
  if (quote.quote) {
    for (const nestedLine of renderQuote(quote.quote)) lines.push(`> ${nestedLine}`)
  }
  lines.push(`> Source: ${tweetUrl(quote)}`)
  lines.push('>')
  return lines
}

function renderSingleTweet(
  tweet: FxTweet,
  opts: RenderOptions,
  index: number,
  total: number,
  includeAuthorMeta: boolean,
): string[] {
  const lines: string[] = []
  const author = tweet.author?.name ?? 'Unknown'
  const handle = tweet.author?.screen_name
  const source = tweetUrl(
    tweet,
    tweet.context === 'post' || total === 1 ? opts.canonicalUrl : undefined,
  )
  const relation = tweet.context
    ? ({ parent: 'Parent', post: 'Post', thread: 'Thread', reply: 'Reply' } as const)[tweet.context]
    : undefined
  const heading =
    total > 1 || relation
      ? `## ${relation ? `${relation} · ` : ''}${index + 1}/${total} — ${author}${handle ? ` (@${handle})` : ''}`
      : null

  if (opts.format === 'obsidian') {
    if (index === 0) {
      const tags = ['twitter', 'x']
      if (handle) tags.push(handle)
      lines.push('---')
      lines.push(`source: ${source}`)
      lines.push(`author: ${author}`)
      if (handle) lines.push(`author_handle: ${handle}`)
      if (tweet.created_at) lines.push(`published: ${tweet.created_at}`)
      if (total > 1) lines.push(`thread_posts: ${total}`)
      lines.push(`tags: [${tags.join(', ')}]`)
      lines.push('---')
      lines.push('')
    }
    if (heading) {
      lines.push(heading)
      lines.push('')
    }
  } else if (!opts.compact) {
    if (heading) {
      lines.push(heading)
      lines.push('')
    } else {
      lines.push(`**${author}**`)
      if (handle) lines.push(`@${handle}`)
      lines.push('')
    }
    lines.push(`Source: ${source}`)
    if (tweet.created_at) lines.push(`Date: ${tweet.created_at}`)
    const stats = statsLine(tweet)
    if (stats) lines.push(`Stats: ${stats}`)
    lines.push('')
  } else {
    if (heading) {
      lines.push(heading, '')
    } else {
      lines.push(`**${relation ? `${relation} · ` : ''}${author}${handle ? ` (@${handle})` : ''}**`, '')
    }
  }

  if (includeAuthorMeta && tweet.author) {
    lines.push(...authorInfoBlock(tweet.author))
  }

  if (tweet.article) {
    lines.push(...articleToMarkdown(tweet.article))
  }

  if (tweet.text?.trim()) {
    lines.push(tweet.text.trim())
    lines.push('')
  }

  const poll = renderPoll(tweet.poll)
  if (poll.length) lines.push(...poll, '')

  lines.push(...renderMedia(tweet.media))

  if (tweet.quote) {
    lines.push(...renderQuote(tweet.quote))
    lines.push('')
  }

  if (opts.compact && opts.format !== 'obsidian') lines.push(`Source: ${source}`)

  return lines
}

export function renderThreadMarkdown(tweets: FxTweet[], opts: RenderOptions): string {
  const lines: string[] = []
  const seenAuthors = new Set<string>()

  for (let i = 0; i < tweets.length; i++) {
    const tweet = tweets[i]
    const handle = tweet.author?.screen_name ?? ''
    let includeAuthorMeta = false

    if (opts.userinfo === 'author' && i === 0 && tweet.author) {
      includeAuthorMeta = true
    } else if (opts.userinfo === 'all' && tweet.author && handle && !seenAuthors.has(handle)) {
      seenAuthors.add(handle)
      includeAuthorMeta = true
    }

    if (opts.validateHidden) {
      if (!includeAuthorMeta && tweet.author) authorInfoBlock(tweet.author)
      if (opts.compact || opts.format === 'obsidian') statsLine(tweet)
    }
    lines.push(...renderSingleTweet(tweet, opts, i, tweets.length, includeAuthorMeta))
    if (i < tweets.length - 1) lines.push('---', '')
  }

  return lines.join('\n').trim()
}
