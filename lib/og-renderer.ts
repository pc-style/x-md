import { readFile } from 'node:fs/promises'
import { render } from 'takumi-js'
import { container, image, text } from 'takumi-js/helpers'

const fonts = [
  { name: 'Satoshi', weight: 500, data: () => readFile('public/fonts/satoshi-500-5e66a0b1.woff2') },
  { name: 'Satoshi', weight: 900, data: () => readFile('public/fonts/satoshi-900-f4d41ea8.woff2') },
]

type Card = { title: string | null; description?: string; site: string; logo: string }

export async function renderOgImage({ title, description, site, logo }: Card) {
  const sky = await readFile('docs-assets/sky.jpg', 'base64')
  const blue = '#0769f5'
  const headline = { fontSize: 112, letterSpacing: -6, lineHeight: 1 }
  const content = title ? [
    text(title, { fontSize: title.length > 20 ? 74 : 92, letterSpacing: -4, lineHeight: 1.08 }),
    text(description ?? '', { width: 830, fontSize: 32, fontWeight: 500, color: '#314967', marginTop: 24 }),
  ] : [
    text('Tweets are just', headline),
    container({ style: { display: 'flex' }, children: [text('markdown', { ...headline, color: blue }), text('now.', { ...headline, marginLeft: 24 })] }),
  ]
  return render(container({
    style: {
      display: 'flex', width: 1200, height: 630, flexDirection: 'column', alignItems: 'center', justifyContent: 'center',
      color: '#0c2039', fontFamily: 'Satoshi', fontWeight: 900, textAlign: 'center',
    },
    children: [
      image({ src: `data:image/jpeg;base64,${sky}`, width: 1200, height: 630, style: { position: 'absolute', top: 0, left: 0 } }),
      container({ style: { position: 'absolute', display: 'flex', alignItems: 'center', top: 58, fontSize: 50, letterSpacing: -3.75 }, children: [
        image({ src: `data:image/svg+xml;base64,${Buffer.from(logo).toString('base64')}`, width: 70, height: 70, style: { marginRight: 12 } }),
        text('x'), text('.', { color: blue }), text('md'),
      ] }),
      container({ style: { position: 'relative', display: 'flex', flexDirection: 'column', alignItems: 'center' }, children: content }),
      text(site, { position: 'absolute', bottom: 60, fontSize: Math.min(34, 1650 / site.length), letterSpacing: -1, color: '#035ed7' }),
    ],
  }), { fonts, format: 'png', width: 1200, height: 630 })
}
