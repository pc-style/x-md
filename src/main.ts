import { captureLandingEvent } from './posthog'
import { loadWebAnalytics, whenUseful } from './deferred'
import { setupLinkPrefetch, setupMobileMenu, setupTheme } from './chrome-setup'
import { STATUS_PATH } from '../lib/conversion-surface'
import { PARALLEL_HOSTS } from '../lib/domain-pages'

// Worker builds also set VERCEL_ENV=production, but only Vercel serves /_vercel/insights.
if (import.meta.env.VERCEL_BUILD === '1') whenUseful(loadWebAnalytics)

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

function setupConverterMenu(trigger: HTMLButtonElement) {
  const menu = trigger.nextElementSibling as HTMLElement
  const items = Array.from(menu.querySelectorAll('button'))
  if (typeof menu.showPopover !== 'function') {
    const select = document.createElement('select')
    select.id = trigger.id
    select.setAttribute('aria-label', menu.getAttribute('aria-label')!)
    for (const item of items) select.add(new Option(item.textContent!, item.value))
    select.value = trigger.value
    trigger.replaceWith(select)
    menu.remove()
    return
  }

  const place = () => {
    const rect = trigger.getBoundingClientRect()
    const x = rect.left + (rect.width - menu.offsetWidth) / 2
    const above = rect.bottom + menu.offsetHeight > innerHeight - 4 && rect.top > innerHeight - rect.bottom
    const y = above ? rect.top - menu.offsetHeight : rect.bottom
    menu.style.left = `${Math.max(8, Math.min(x, innerWidth - menu.offsetWidth - 8))}px`
    menu.style.top = `${Math.max(4, Math.min(y, innerHeight - menu.offsetHeight - 4))}px`
  }
  menu.addEventListener('beforetoggle', event => {
    if ((event as ToggleEvent).newState === 'open') {
      requestAnimationFrame(place)
      window.addEventListener('resize', place)
      window.addEventListener('scroll', place)
    } else {
      window.removeEventListener('resize', place)
      window.removeEventListener('scroll', place)
    }
  })
  trigger.addEventListener('keydown', event => {
    if (event.key !== 'ArrowDown' && event.key !== 'ArrowUp') return
    event.preventDefault()
    if (!menu.matches(':popover-open')) trigger.click()
    items[event.key === 'ArrowDown' ? 0 : items.length - 1].focus()
  })
  menu.addEventListener('keydown', event => {
    const index = items.indexOf(event.target as HTMLButtonElement)
    const count = items.length
    switch (event.key) {
      case 'Tab': menu.hidePopover(); trigger.focus(); return
      case 'Home': items[0].focus(); break
      case 'End': items[count - 1].focus(); break
      case 'ArrowDown': items[(index + 1) % count].focus(); break
      case 'ArrowUp': items[(index + count - 1) % count].focus(); break
      default: return
    }
    event.preventDefault()
  })
  for (const item of items) {
    item.autofocus = item.value === trigger.value
    item.addEventListener('click', () => {
      trigger.value = item.value
      trigger.querySelector('span:last-of-type')!.textContent = item.textContent
      for (const choice of items) {
        choice.autofocus = choice === item
        choice.setAttribute('aria-checked', String(choice === item))
      }
      menu.hidePopover()
      trigger.focus()
      trigger.dispatchEvent(new Event('input', { bubbles: true }))
    })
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
  root.querySelectorAll<HTMLButtonElement>('[data-options] [popovertarget]').forEach(setupConverterMenu)
  const format = root.querySelector<HTMLButtonElement | HTMLSelectElement>('#convert-format')!
  const scope = root.querySelector<HTMLButtonElement | HTMLSelectElement>('#convert-scope')!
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
  options.addEventListener('input', update)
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
