import { providerFetch, reportProviderResponse } from './server-events.js'
import { ConvertError } from './errors.js'
import type { FxArticle, FxMedia, FxMediaItem, FxTweet } from './fxtwitter.js'
import { noteText, type PostCandidate } from './post-completeness.js'

const SYNDICATION_BASE = 'https://cdn.syndication.twimg.com/tweet-result'
const UA = 'Mozilla/5.0 (compatible; x-md/1.0)'
// The hedge's own ceiling: the caller's signal only cancels it once another
// provider answers, so a stalled CDN would otherwise hold the whole request.
const SYNDICATION_TIMEOUT_MS = 8_000

interface SyndicationUser {
  name?: string
  screen_name?: string
  profile_image_url_https?: string
  description?: string
  location?: string
  followers_count?: number
  friends_count?: number
  statuses_count?: number
  created_at?: string
  verified?: boolean
  url?: string
  entities?: { url?: { urls?: Array<{ display_url?: string; expanded_url?: string }> } }
}

interface SyndicationMedia {
  type?: string
  media_url_https?: string
  url?: string
  original_info?: { width?: number; height?: number }
  sizes?: { large?: { w?: number; h?: number } }
  video_info?: {
    duration_millis?: number
    aspect_ratio?: [number, number]
    variants?: Array<{ url?: string; content_type?: string; bitrate?: number }>
  }
}

interface SyndicationArticle {
  title?: string
  preview_text?: string
  cover_media?: { media_info?: { original_img_url?: string } }
}

interface SyndicationTweet {
  id_str?: string
  text?: string
  truncated?: boolean
  note_tweet?: PostCandidate['note_tweet'] & { id?: string }
  quoted_status_id_str?: string
  created_at?: string
  favorite_count?: number
  conversation_count?: number
  lang?: string
  user?: SyndicationUser
  mediaDetails?: SyndicationMedia[]
  photos?: SyndicationMedia[]
  video?: SyndicationMedia
  quoted_status_result?: { result?: { rest_id?: string; legacy?: SyndicationTweet; tweet?: SyndicationTweet } }
  quoted_tweet?: SyndicationTweet
  article?: SyndicationArticle
  entities?: { media?: SyndicationMedia[] }
}

function mapMedia(raw: SyndicationTweet): FxMedia | undefined {
  const fallbackItems = [
    ...(raw.photos ?? []),
    ...(raw.video ? [raw.video] : []),
    ...(raw.entities?.media ?? []),
  ]
  const candidates = raw.mediaDetails?.length ? raw.mediaDetails : fallbackItems
  const seenMedia = new Set<string>()
  const items = candidates.filter((item) => {
    const key = item.media_url_https ?? item.url ?? item.video_info?.variants?.[0]?.url
    if (!key) return /^(?:video|animated_gif)$/i.test(item.type ?? '') || item === raw.video
    if (seenMedia.has(key)) return false
    seenMedia.add(key)
    return true
  })
  if (items.length === 0) return undefined

  const photos: FxMediaItem[] = []
  const videos: FxMediaItem[] = []
  const animated: FxMediaItem[] = []

  for (const m of items) {
    const type = (m.type ?? (m === raw.video || m.video_info ? 'video' : 'photo')).toLowerCase()
    const photoUrl = m.media_url_https ?? m.url
    const candidates = m.video_info?.variants
      ?.filter((v): v is { url: string; content_type?: string; bitrate?: number } => Boolean(v.url))
    const mp4 = candidates?.filter(v => v.content_type?.includes('video/mp4'))
    const variants = mp4?.length ? mp4.sort((a, b) => (b.bitrate ?? 0) - (a.bitrate ?? 0))
      : candidates?.filter(v => /mpegurl/i.test(v.content_type ?? ''))
    const videoVariant = variants?.[0]
    const width = m.original_info?.width ?? m.sizes?.large?.w
    const height = m.original_info?.height ?? m.sizes?.large?.h

    if (type === 'photo') {
      if (photoUrl) photos.push({ type: 'photo', url: photoUrl, thumbnail_url: photoUrl })
    } else if (type === 'video') {
      videos.push({ type: 'video', url: videoVariant?.url ?? photoUrl, thumbnail_url: photoUrl, width, height, duration_ms: m.video_info?.duration_millis, bitrate: videoVariant?.bitrate, variants })
    } else if (type === 'animated_gif') {
      animated.push({ type: 'animated_gif', url: videoVariant?.url ?? photoUrl, thumbnail_url: photoUrl, width, height, duration_ms: m.video_info?.duration_millis, bitrate: videoVariant?.bitrate, variants })
    }
  }

  const media: FxMedia = {}
  if (photos.length) media.photos = photos
  if (videos.length) media.videos = videos
  if (animated.length) media.animated = animated
  return Object.keys(media).length ? media : undefined
}

function mapArticle(raw?: SyndicationArticle): FxArticle | undefined {
  if (!raw) return undefined
  return {
    title: raw.title,
    preview_text: raw.preview_text,
    cover_media: raw.cover_media,
  }
}

function mapUser(user?: SyndicationUser): FxTweet['author'] {
  if (!user) return undefined
  const website = user.entities?.url?.urls?.[0]
  return {
    name: user.name,
    screen_name: user.screen_name,
    url: user.screen_name ? `https://x.com/${user.screen_name}` : user.url,
    description: user.description,
    location: user.location,
    followers: user.followers_count,
    following: user.friends_count,
    statuses: user.statuses_count,
    joined: user.created_at,
    avatar_url: user.profile_image_url_https,
    website: website ? { url: website.expanded_url, display_url: website.display_url } : undefined,
    verification: { verified: user.verified },
  }
}

function mapSyndicationTweet(raw: SyndicationTweet, handle?: string): PostCandidate {
  const screenName = raw.user?.screen_name ?? handle
  const ownId = raw.id_str
  const quoteResult = raw.quoted_status_result?.result
  const quoted = raw.quoted_tweet ?? quoteResult?.legacy ?? quoteResult?.tweet
  const quoteId = raw.quoted_status_id_str ?? quoteResult?.rest_id

  return {
    id: ownId,
    text: noteText(raw.note_tweet) ?? raw.text,
    truncated: noteText(raw.note_tweet) ? undefined : raw.truncated || !!raw.note_tweet || undefined,
    note_tweet: noteText(raw.note_tweet) ? raw.note_tweet : undefined,
    quoted_status_id_str: quoteId,
    created_at: raw.created_at,
    url: screenName && ownId ? `https://x.com/${screenName}/status/${ownId}` : undefined,
    author: mapUser(raw.user),
    likes: raw.favorite_count,
    replies: raw.conversation_count,
    lang: raw.lang,
    media: mapMedia(raw),
    article: mapArticle(raw.article),
    quote: quoted ? mapSyndicationTweet({ ...quoted, id_str: quoted.id_str ?? quoteId }) : undefined,
  }
}

export async function fetchSyndicationStatus(handle: string, id: string, signal?: AbortSignal): Promise<FxTweet> {
  let response: Response
  try {
    const url = `${SYNDICATION_BASE}?id=${encodeURIComponent(id)}&lang=en&token=0`
    const timeout = AbortSignal.timeout(SYNDICATION_TIMEOUT_MS)
    response = await providerFetch('syndication', url, {
      headers: { 'User-Agent': UA, Accept: 'application/json' },
      signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
    })
  } catch {
    throw new ConvertError(502, 'Failed to reach X syndication API.', 'syndication_network')
  }

  if (!response.ok) {
    throw new ConvertError(
      response.status === 404 ? 404 : 502,
      'Post not found via syndication API.',
      'syndication_error',
    )
  }

  const data = (await response.json()) as SyndicationTweet
  if (!data?.id_str && !data?.text && !data?.article) {
    reportProviderResponse(response, 'empty_response')
    throw new ConvertError(404, 'Post not found via syndication API.', 'syndication_empty')
  }

  return mapSyndicationTweet(data, handle)
}
