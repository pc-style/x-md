import type { FxArticle, FxMedia, FxMediaItem, FxTweet } from './fxtwitter.js'

export type PostGap = 'post text' | 'long-form text' | 'article body' | 'quoted post' | 'video playback'

export interface PostCandidate extends FxTweet {
  truncated?: boolean
  note_tweet?: { text?: string; note_tweet_results?: { result?: { text?: string } } }
  is_note_tweet?: boolean
  quoted_status_id_str?: string
  quote?: PostCandidate
}

export function statusId(url?: string): string | undefined {
  return url?.match(/^https?:\/\/(?:www\.|mobile\.)?(?:x|twitter)\.com\/(?:\w+\/status|i\/web\/status)\/(\d+)(?:[/?#]|$)/i)?.[1]
}

export function matchesStatus(post: FxTweet | undefined, id: string): post is FxTweet {
  if (!post || post.id !== id) return false
  const linkedId = statusId(post.url)
  return linkedId === undefined || linkedId === id
}

export function noteText(note: PostCandidate['note_tweet']): string | undefined {
  return note?.note_tweet_results?.result?.text || note?.text || undefined
}

export function normalizePostText(post: PostCandidate): PostCandidate {
  const text = noteText(post.note_tweet) ?? post.text
  const quote = post.quote && normalizePostText(post.quote)
  return text === post.text && quote === post.quote ? post : { ...post, text, quote }
}

export function hasArticleBody(article?: FxArticle): boolean {
  const blocks = article?.content?.blocks ?? []
  const text = blocks.filter(block => block.type !== 'atomic').map(block => block.text?.trim()).filter(Boolean).join('\n')
  if (text && text !== article?.preview_text?.trim()) return true
  return blocks.some(block => block.type === 'atomic' && block.entityRanges?.some(range =>
    article?.content?.entityMap?.some(({ key, value }) => key === String(range.key) && value.type === 'MEDIA' &&
      value.data?.mediaItems?.some(item => article.media_entities?.some(media =>
        media.media_id === item.mediaId && media.media_info?.original_img_url)))))
}

function shortText(post: PostCandidate): boolean {
  return !noteText(post.note_tweet) && (
    post.truncated === true ||
    !!post.note_tweet ||
    /\s(?:Show|Read) more\s*$/i.test(post.text ?? '') ||
    !!post.text?.match(/^.{100,300}(?:…|\.\.\.)(?:\s+https?:\/\/\S+)?\s*$/s)
  )
}

export function expectedQuoteId(post: PostCandidate): string | undefined {
  return post.quoted_status_id_str ?? post.quote?.id ?? statusId(post.quote?.url)
}

function video(item: FxMediaItem): boolean {
  return /^(?:video|gif|animated_gif)$/i.test(item.type ?? '')
}

export function playbackUrl(item: FxMediaItem): string | undefined {
  const playable = (url?: string, mime?: string): url is string => !!url &&
    /^https?:\/\//i.test(url) && url !== item.thumbnail_url &&
    !/\.(?:jpe?g|png|webp|avif|gif)(?:[?#]|$)/i.test(url) &&
    !/^https?:\/\/pbs\.twimg\.com\//i.test(url) &&
    (/\.(?:mp4|webm|m3u8|mov)(?:[?#]|$)/i.test(url) || /^https?:\/\/video\.twimg\.com\//i.test(url) ||
      /^(?:video\/|application\/(?:vnd\.apple\.|x-)?mpegurl)/i.test(mime ?? ''))
  if (playable(item.url, item.format)) return item.url
  return item.variants?.find(variant => playable(variant.url, variant.content_type))?.url
    ?? item.formats?.find(format => playable(format.url, format.container))?.url
}

function videos(media?: FxMedia): FxMediaItem[] {
  const listed = media?.all?.filter(video) ?? []
  return listed.length ? listed : [...(media?.videos ?? []), ...(media?.animated ?? [])]
}

function quoteHasContent(quote?: FxTweet): quote is FxTweet {
  return !!(quote?.text?.trim() || quote?.article || quote?.media || quote?.poll)
}

export function postGaps(post: PostCandidate): PostGap[] {
  const gaps: PostGap[] = []
  if (shortText(post)) gaps.push('long-form text')
  if (post.article && !hasArticleBody(post.article)) gaps.push('article body')
  const quoteId = expectedQuoteId(post)
  if (!post.text?.trim() && !post.article && !post.media && !post.poll && !post.quote && !quoteId) gaps.push('post text')
  if (post.quote || quoteId) {
    if (!quoteId || !quoteHasContent(post.quote) || !matchesStatus(post.quote, quoteId)) gaps.push('quoted post')
    else gaps.push(...postGaps(post.quote))
  }
  if (videos(post.media).some(item => !playbackUrl(item))) gaps.push('video playback')
  return gaps
}

function mergeMedia(base: FxMedia | undefined, candidate: FxMedia | undefined): FxMedia | undefined {
  if (!base) return candidate
  const offered = videos(candidate)
  if (!offered.some(playbackUrl)) return base
  const existing = videos(base)
  if (!existing.some(item => !playbackUrl(item))) return base
  function fill(item: FxMediaItem, index: number): FxMediaItem {
    if (playbackUrl(item)) return item
    const thumb = item.thumbnail_url ?? item.url
    const exact = thumb && offered.find(other => other.thumbnail_url === thumb && playbackUrl(other))
    const positional = offered.length === existing.length ? offered[index] : undefined
    const match = exact || (positional && (existing.length === 1 || !thumb || !positional.thumbnail_url) ? positional : undefined)
    const url = match && playbackUrl(match)
    if (!match || !url) return item
    const fields = Object.fromEntries(Object.entries(match).filter(([, value]) => value !== undefined))
    return { ...item, ...fields, url, thumbnail_url: match.thumbnail_url ?? thumb }
  }
  let index = 0
  const result = {
    ...base,
    all: base.all?.map(item => video(item) ? fill(item, index++) : item),
    videos: base.videos?.map(fill),
    animated: base.animated?.map((item, ordinal) => fill(item, (base.videos?.length ?? 0) + ordinal)),
  }
  return videos(result).some((item, index) => item !== existing[index]) ? result : base
}

function isTextExtension(preview: string | undefined, full: string | undefined): boolean {
  if (!preview?.trim()) return !!full?.trim()
  if (!full) return false
  const prefix = preview.trim().replace(/(?:…|\.\.\.|\s(?:Show|Read) more)(?:\s+https?:\/\/\S+)?$/i, '').trimEnd()
  if (full.startsWith(prefix)) return !!full.slice(prefix.length).trim()

  const shortened = /https?:\/\/t\.co\/[a-z0-9]+/gi
  if (!prefix.replace(shortened, '').trim()) return false
  let remaining = full
  let cursor = 0
  for (const link of prefix.matchAll(shortened)) {
    const literal = prefix.slice(cursor, link.index)
    if (!remaining.startsWith(literal)) return false
    const expanded = remaining.slice(literal.length).match(/^https?:\/\/\S+/i)
    if (!expanded) return false
    remaining = remaining.slice(literal.length + expanded[0].length)
    cursor = link.index + link[0].length
  }
  const tail = prefix.slice(cursor)
  return remaining.startsWith(tail) && !!remaining.slice(tail.length).trim()
}

export function fillPostGaps(base: PostCandidate, candidate: PostCandidate): PostCandidate {
  if (!base.id || !matchesStatus(candidate, base.id)) return base
  let merged = base
  if (!shortText(candidate) && (
    (!base.text?.trim() && candidate.text?.trim()) ||
    (shortText(base) && (noteText(candidate.note_tweet) ||
      (candidate.is_note_tweet && (candidate.text?.length ?? 0) > Math.max(280, base.text?.length ?? 0)) ||
      isTextExtension(base.text, candidate.text)))
  )) {
    merged = { ...merged, text: candidate.text, truncated: false, note_tweet: candidate.note_tweet }
  }
  if (!hasArticleBody(base.article) && candidate.article && (!base.article || hasArticleBody(candidate.article))) {
    merged = { ...merged, article: { ...base.article, ...candidate.article } }
  }
  const media = mergeMedia(base.media, candidate.media)
  if (media !== base.media) merged = { ...merged, media }
  const quoteId = expectedQuoteId(base)
  const offeredId = expectedQuoteId(candidate)
  if (offeredId && (!quoteId || quoteId === offeredId) && matchesStatus(candidate.quote, offeredId)) {
    const quote = matchesStatus(base.quote, offeredId) ? fillPostGaps(base.quote, candidate.quote) : candidate.quote
    if (quote !== base.quote) merged = { ...merged, quote }
  } else if (!quoteId && offeredId) {
    merged = { ...merged, quoted_status_id_str: offeredId }
  }
  return merged
}
