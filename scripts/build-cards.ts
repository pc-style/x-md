import { mkdir, readdir, writeFile } from 'node:fs/promises'
import { dirname } from 'node:path'
import { renderSiteOg } from '../lib/site-og'
import { PARALLEL_HOST } from '../lib/domain-pages'

// Blume owns the docs card URLs and metadata. Paint those same URLs with the
// template the API uses on alternate domains.
const docs = (await readdir('dist/og', { recursive: true }))
  .filter(file => /^docs(?:\/.*)?\.png$/.test(file))
  .map(file => `og/${file}`)
for (const file of ['og.png', ...docs]) {
  const card = await renderSiteOg(file, `https://${PARALLEL_HOST}`)
  await writeFile(file === 'og.png' ? 'public/og.png' : `dist/${file}`, card)
  if (file === 'og.png') await writeFile('public/og/mdfromx-v1.png', card)

  // The mirror serves static assets, so it can't stamp the host at request time.
  await mkdir(`dist/fast/${dirname(file)}`, { recursive: true })
  await writeFile(`dist/fast/${file}`, await renderSiteOg(file, `https://fast.${PARALLEL_HOST}`))
}
