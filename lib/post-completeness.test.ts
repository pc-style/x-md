import { expect, test } from 'vitest'
import { fillPostGaps } from './post-completeness.js'

test('filling playback data keeps dimensions and duration omitted by the other provider', () => {
  const thumbnail_url = 'https://pbs.twimg.com/clip.jpg'
  const url = 'https://video.twimg.com/clip.mp4'
  const original = { type: 'video', thumbnail_url, width: 1280, height: 720, duration_ms: 1500 }
  const enriched = fillPostGaps({ id: '123', media: { all: [original], videos: [original] } }, {
    id: '123', media: { videos: [{ type: 'video', thumbnail_url, width: undefined, height: undefined, duration_ms: undefined, variants: [{ url }] }] },
  })
  for (const item of [enriched.media?.all?.[0], enriched.media?.videos?.[0]]) {
    expect(item).toMatchObject({ ...original, url, variants: [{ url }] })
  }
})
