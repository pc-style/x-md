import { resolve } from 'node:path'
import { defineConfig, loadEnv } from 'vite'
import posthog from '@posthog/rollup-plugin'
import tailwindcss from '@tailwindcss/vite'
import { apiDevPlugin } from './src/vite-api-plugin'
import { prerenderLandingPlugin } from './src/vite-prerender-plugin'
import { inlineStylesheetPlugin } from './src/vite-inline-stylesheet-plugin'

export default defineConfig(({ mode }) => {
  const env = loadEnv(mode, process.cwd(), '')
  for (const [key, value] of Object.entries(env)) {
    if (process.env[key] === undefined) process.env[key] = value
  }

  const uploadSourceMaps = Boolean(process.env.POSTHOG_API_KEY && process.env.POSTHOG_PROJECT_ID)

  return {
    plugins: [
      tailwindcss(),
      apiDevPlugin(),
      prerenderLandingPlugin(),
      inlineStylesheetPlugin(),
      posthog({
        personalApiKey: process.env.POSTHOG_API_KEY ?? '',
        projectId: process.env.POSTHOG_PROJECT_ID,
        host: process.env.POSTHOG_API_HOST,
        sourcemaps: { enabled: uploadSourceMaps, deleteAfterUpload: true },
      }),
    ],
    test: {
      setupFiles: ['./lib/test-setup.ts'],
    },
    define: {
      'import.meta.env.VERCEL_BUILD': JSON.stringify(process.env.VERCEL ?? ''),
      'import.meta.env.VERCEL_ENV': JSON.stringify(process.env.VERCEL_ENV ?? 'development'),
    },
    build: {
      emptyOutDir: false,
      sourcemap: uploadSourceMaps ? 'hidden' : false,
      // Every page inlines its stylesheet and the entry chunks are a few kB, so
      // the modulepreload shim Vite ships for Safari < 17 is a dead request on
      // every cold load for no gain.
      modulePreload: { polyfill: false },
      rollupOptions: {
        input: {
          main: resolve(import.meta.dirname, 'index.html'),
          admin: resolve(import.meta.dirname, 'admin.html'),
          about: resolve(import.meta.dirname, 'about.html'),
          contact: resolve(import.meta.dirname, 'contact.html'),
          privacy: resolve(import.meta.dirname, 'privacy.html'),
          terms: resolve(import.meta.dirname, 'terms.html'),
        },
        output: {
          // The shared stylesheet gets a chunk of its own. Left in the common
          // `chrome` chunk, every lazy chunk that touches `chrome` (Vite's
          // preload helper lives there) listed it as a preload dependency, and
          // because the inline-stylesheet plugin deletes the file, loading
          // them fetched a 404. Only the page entries depend on this chunk,
          // and they have the stylesheet inlined.
          codeSplitting: {
            groups: [{ name: 'style', test: /\/src\/style\.css/ }],
          },
        },
      },
    },
    server: {
      port: 5173,
    },
  }
})
