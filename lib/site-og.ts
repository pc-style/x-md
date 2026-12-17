import { readFile } from 'node:fs/promises'
import { resolve, sep } from 'node:path'
import { renderOgImage } from './og-renderer.js'
import { domainText } from './domain-pages.js'

type OgPage = { title: string; description?: string }

const RENDERS_KEPT = 64
const renders = new Map<string, Promise<Uint8Array>>()
let logo: Promise<string> | undefined

/** Card text for an OG image; rejects with ENOENT for a docs page that does not exist. */
export async function siteOgPage(file: string): Promise<OgPage | null> {
  if (file === 'og.png') return null
  const pagesRoot = resolve(process.cwd(), 'dist/api/docs/pages')
  const metadata = resolve(pagesRoot, file.slice(3).replace(/\.png$/, '.json'))
  if (!metadata.startsWith(pagesRoot + sep)) throw new Error('Invalid OG metadata path')
  return JSON.parse(await readFile(metadata, 'utf8')) as OgPage
}

/** Static and alternate-host cards use the same template. */
export function renderSiteOg(file: string, origin: string): Promise<Uint8Array> {
  const key = `${origin} ${file}`
  const cached = renders.get(key)
  if (cached) {
    renders.delete(key)
    renders.set(key, cached)
    return cached
  }
  const render = renderFresh(file, origin)
  renders.set(key, render)
  render.catch(() => { if (renders.get(key) === render) renders.delete(key) })
  if (renders.size > RENDERS_KEPT) renders.delete(renders.keys().next().value!)
  return render
}

async function renderFresh(file: string, origin: string): Promise<Uint8Array> {
  const root = process.cwd()
  const page = await siteOgPage(file)
  logo ??= readFile(resolve(root, 'public/logo.svg'), 'utf8')
  logo.catch(() => { logo = undefined })
  return renderOgImage({
    title: page && domainText(page.title, origin),
    description: page?.description && domainText(page.description, origin),
    site: `${new URL(origin).host}${page ? '/docs' : ''}`,
    logo: await logo,
  })
}
