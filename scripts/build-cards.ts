import { readdir, writeFile } from 'node:fs/promises'
import { renderSiteOg } from '../lib/site-og'
import { PARALLEL_HOST } from '../lib/domain-pages'

// Blume owns the docs card URLs and metadata. Paint those same URLs with the
// template the API uses on alternate domains.
const files = await readdir('dist/og', { recursive: true })
for (const file of files) {
  if (/^docs(?:\/.*)?\.png$/.test(file)) {
    await writeFile(`dist/og/${file}`, await renderSiteOg(`og/${file}`, `https://${PARALLEL_HOST}`))
  }
}

const home = await renderSiteOg('og.png', `https://${PARALLEL_HOST}`)
await writeFile('public/og.png', home)
await writeFile('public/og/mdfromx-v1.png', home)
