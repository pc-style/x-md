import { defineConfig } from 'blume'
import { script, vercel } from 'blume/analytics'
import { orama } from 'blume/search'
import type { LocalFontConfig } from 'blume'
import githubDark from 'shiki/themes/github-dark.mjs'
import githubLight from 'shiki/themes/github-light.mjs'
import type { ThemeRegistration } from 'shiki'

/**
 * Use GitHub’s higher-contrast comment colours for small code samples.
 */
const withComments = (theme: ThemeRegistration, foreground: string): ThemeRegistration => ({
  ...theme,
  name: `${theme.name}-x-md`,
  tokenColors: theme.tokenColors?.map((rule) =>
    [rule.scope].flat().includes('comment') ? { ...rule, settings: { ...rule.settings, foreground } } : rule,
  ),
})

/**
 * The same self-hosted, Latin-subsetted Satoshi the landing page loads
 * (`bun run fonts:build`), at the same weights.
 *
 * Resolving the family through Fontshare instead downloaded six unsubsetted
 * 25 kB faces on every docs page, and resolved them through a third party the
 * reader had not connected to yet. These are the same typeface with identical
 * advance widths, at a third of the bytes, and a reader who arrived from the
 * landing page already has them.
 */
const satoshi: LocalFontConfig = {
  name: 'Satoshi',
  variants: [
    { src: 'public/fonts/satoshi-400-b4e41e08.woff2', weight: 400 },
    { src: 'public/fonts/satoshi-500-5e66a0b1.woff2', weight: 500 },
    { src: 'public/fonts/satoshi-700-03127b3b.woff2', weight: 700 },
    { src: 'public/fonts/satoshi-900-f4d41ea8.woff2', weight: 900 },
    { src: 'public/fonts/satoshi-400-italic-c38203b7.woff2', weight: 400, style: 'italic' },
    { src: 'public/fonts/satoshi-500-italic-0a3f54a4.woff2', weight: 500, style: 'italic' },
    { src: 'public/fonts/satoshi-700-italic-b2f9998d.woff2', weight: 700, style: 'italic' },
  ],
}

export default defineConfig({
  title: 'x.md docs',
  description: 'Read X posts, search, and profiles as Markdown or JSON. Start with one request.',
  basePath: '/docs',
  content: { root: 'docs' },
  deployment: { site: 'https://mdfromx.com' },
  theme: {
    accent: 'blue',
    radius: 'lg',
    // Dark by default, as the landing page is; both store an explicit choice
    // under the same `blume-theme` key, and that choice still wins.
    mode: 'dark',
    fonts: {
      body: satoshi,
      display: satoshi,
    },
  },
  navigation: {
    // Start expanded so Blume embeds every link. A closed group fetches an
    // extensionless fragment that the mirror and static preview don't serve.
    sidebar: [
      '/',
      {
        label: 'API endpoints',
        icon: 'code',
        display: 'group',
        collapsed: false,
        items: ['/posts', '/search', '/profiles'],
      },
      {
        label: 'Guides',
        icon: 'book-open',
        display: 'group',
        collapsed: false,
        items: ['/bulk-import', '/x-circle'],
      },
      {
        label: 'API reference',
        icon: 'file-text',
        display: 'group',
        collapsed: false,
        items: ['/pagination', '/responses', '/reliability', '/errors', '/versioning'],
      },
      {
        label: 'Integrations',
        icon: 'plug',
        display: 'group',
        collapsed: false,
        items: ['/sdk', '/agents', '/mcp'],
      },
    ],
    // Blume prefixes navigation links with /docs; step back to the site root.
    actions: [{ label: 'Website', href: '/../' }],
    cta: { label: 'Convert', href: '/../#convert' },
  },
  github: { owner: 'pc-style', repo: 'x-md', branch: 'main' },
  lastModified: 'git',
  search: orama(),
  // PostHog loads through the landing page's own module (`src/posthog.ts`), under
  // the same production and privacy gating; `vite.docs-analytics.config.ts`
  // builds its loader to `/docs/analytics.js` after this build.
  analytics: [
    ...(process.env.VERCEL === '1' ? [vercel()] : []),
    script({ src: '/docs/analytics.js', attributes: { type: 'module' } }),
  ],
  agents: {
    llmsTxt: true,
    skills: './skills',
  },
  seo: {
    og: {
      enabled: true,
      // Fontshare fonts can't flow into the card renderer, so the card reads Satoshi from local files.
      fonts: [
        { name: 'Satoshi', src: 'docs-assets/fonts/Satoshi-Bold.otf', weight: 700 },
        { name: 'Satoshi', src: 'docs-assets/fonts/Satoshi-Regular.otf', weight: 400 },
      ],
      logo: 'public/logo.svg',
      site: 'mdfromx.com/docs',
      palette: {
        background: '#ffffff',
        foreground: '#0c2039',
        muted: '#415674',
        accent: '#0769f5',
        border: '#dae7f5',
      },
    },
    x: { handle: '@pcstyle53', creator: '@pcstyle53' },
  },
  markdown: {
    code: {
      theme: { light: withComments(githubLight, '#59636e'), dark: withComments(githubDark, '#8b949e') },
    },
  },
})
