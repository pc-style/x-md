import { captureLandingEvent } from './posthog'
import { loadWebAnalytics, whenUseful } from './deferred'
import { setupLinkPrefetch, setupMobileMenu, setupTheme } from './chrome-setup'
import { STATUS_PATH } from '../lib/conversion-surface'
import { PARALLEL_HOSTS } from '../lib/domain-pages'

// Vercel Web Analytics for the landing page (docs pages are a separate static
// build). Off the critical path: it lands after load, on first intent, or when
// the page is hidden.
whenUseful(loadWebAnalytics)

const app = document.querySelector<HTMLDivElement>('#app')!

const HOSTED_HOSTS = new Set([
  'x.pcstyle.dev',
  ...PARALLEL_HOSTS,
  'x.com', 'twitter.com', 'mobile.twitter.com',
  typeof window !== 'undefined' ? window.location.hostname.replace(/^www\./, '') : '',
])

function statusPathFromUrl(raw: string): string | null {
  try {
    const parsed = new URL(/^https?:\/\//i.test(raw) ? raw : `https://${raw}`)
    const host = parsed.hostname.replace(/^www\./, '')
    if (parsed.username || parsed.password || (!HOSTED_HOSTS.has(host) && !host.endsWith('.vercel.app'))) return null
    const match = STATUS_PATH.exec(parsed.pathname)
    if (!match) return null
    return `/${match[1]}/status/${match[2].replace(/^0+(?=\d)/, '')}`
  } catch {
    return null
  }
}

function setupConvertForm(root: HTMLElement) {
  const form = root.querySelector<HTMLFormElement>('[data-convert-form]')
  const input = root.querySelector<HTMLInputElement>('[data-convert-input]')
  if (!form || !input) return

  const sample = root.querySelector<HTMLButtonElement>('[data-sample]')!
  const clear = root.querySelector<HTMLButtonElement>('.convert-clear')!
  const label = root.querySelector<HTMLElement>('[type=submit] span')!
  const error = root.querySelector<HTMLElement>('#convert-error')!
  const options = root.querySelector<HTMLElement>('[data-options]')!
  const format = root.querySelector<HTMLSelectElement>('#convert-format')!
  const scope = root.querySelector<HTMLSelectElement>('#convert-scope')!
  const copy = options.querySelector<HTMLButtonElement>('[data-copy]')!
  form.noValidate = true
  input.type = 'text'
  sample.hidden = false

  const update = () => {
    const path = statusPathFromUrl(input.value.trim())
    error.textContent = ''
    input.removeAttribute('aria-invalid')
    clear.hidden = !input.value
    sample.parentElement!.hidden = !!path
    options.hidden = !path
    label.textContent = format.value === 'json' ? 'Open JSON' : 'Open Markdown'
    const query = new URLSearchParams({ thread: scope.value })
    if (format.value !== 'markdown') query.set('format', format.value)
    const target = path ? `${path}?${query}` : ''
    copy.dataset.copy = target ? window.location.origin + target : ''
    return target
  }

  const replace = (value: string) => {
    input.value = value
    input.dispatchEvent(new Event('input', { bubbles: true }))
    input.focus()
    input.select()
  }

  sample.addEventListener('click', () => replace(sample.dataset.sample!))
  clear.addEventListener('click', () => replace(''))
  input.addEventListener('input', update)
  options.addEventListener('change', update)
  update()
  form.addEventListener('submit', (e) => {
    e.preventDefault()
    const target = update()
    if (!target) {
      input.setAttribute('aria-invalid', 'true')
      error.textContent = 'Paste a post link like x.com/jack/status/20.'
      input.focus()
      return
    }
    captureLandingEvent('conversion_requested')
    window.open(target, '_blank', 'noopener,noreferrer')
  })
}

function setupCopyButtons(root: HTMLElement) {
  root.querySelectorAll<HTMLButtonElement>('[data-copy]').forEach((btn) => {
    btn.hidden = false
    btn.setAttribute('aria-live', 'polite')
    const original = btn.textContent
    let timer: number
    const reset = () => {
      delete btn.dataset.copied
      btn.textContent = original
    }
    if (btn.closest('[data-options]')) root.addEventListener('input', reset)
    btn.addEventListener('click', async () => {
      const text = btn.dataset.copy
      if (!text) return
      try {
        await navigator.clipboard.writeText(text)
        if (btn.hasAttribute('data-skill')) captureLandingEvent('skill_install_command_copied')
        if (btn.dataset.copy !== text) return
        window.clearTimeout(timer)
        btn.dataset.copied = ''
        btn.textContent = 'Copied'
        timer = window.setTimeout(reset, 1600)
      } catch {
        reset()
        window.prompt('Copy this text:', text)
      }
    })
  })
}

// The markup is pre-rendered into index.html at build time so crawlers and
// agents see the full page without running JavaScript. Only render here when
// that pre-render is missing (dev servers that skip the transform).
async function enhanceLanding() {
  if (!app.firstElementChild) {
    const { landingHtml } = await import('./landing')
    app.innerHTML = landingHtml()
  }

  setupConvertForm(app)
  setupMobileMenu(app)
  setupTheme(app)
  setupLinkPrefetch(app)
  setupCopyButtons(app)
  // Every live gradient already has a CSS stand-in painted, so the engine is
  // optional and waits with the other deferred bundles instead of competing with them.
  whenUseful(() => import('./gradient-canvas').then(({ setupGradients }) => setupGradients(app)))
  if (matchMedia('(prefers-reduced-motion: no-preference)').matches) {
    void import('./motion').then(({ setupMotion }) => setupMotion(app)).catch(() => {
      // Optional motion must not stop the already-readable page or its controls.
    })
  }
}

void enhanceLanding()
