import { afterEach, expect, test, vi } from 'vitest'
import { inject } from '@vercel/analytics'

const state = vi.hoisted(() => {
  let release!: () => void
  const motionReady = new Promise<void>(resolve => { release = resolve })
  return { motionReady, release, setupMotion: vi.fn(), capture: vi.fn(), setupTheme: vi.fn() }
})
vi.mock('./motion', async () => {
  await state.motionReady
  return { setupMotion: state.setupMotion }
})
vi.mock('./posthog', () => ({ captureLandingEvent: state.capture }))
vi.mock('@vercel/analytics', () => ({ inject: vi.fn() }))
vi.mock('./chrome-setup', () => ({ setupTheme: state.setupTheme, setupLinkPrefetch: vi.fn(), setupMobileMenu: vi.fn() }))

afterEach(() => vi.unstubAllGlobals())

test('conversion and theme controls work before optional motion finishes loading', async () => {
  const listeners = new Map<string, (event: Event) => void>()
  const form = { addEventListener: (name: string, listener: (event: Event) => void) => listeners.set(name, listener) }
  const input = { ...form, value: 'https://x.com/ada/status/123', removeAttribute: vi.fn(), setAttribute: vi.fn(), focus: vi.fn() }
  const copy = { dataset: { copy: '' } }
  const options = Object.assign(new EventTarget(), { querySelector: () => copy })
  const format = { value: 'markdown' }
  const scope = { value: 'full' }
  const controls: Record<string, unknown> = {
    '[data-convert-form]': form, '[data-convert-input]': input,
    '[data-options]': options,
    '#convert-format': format, '#convert-scope': scope,
    '[data-sample]': { ...form, parentElement: {} },
  }
  const app = {
    firstElementChild: {},
    querySelector: (selector: string) => controls[selector] ?? { ...form },
    querySelectorAll: () => [],
  }
  const open = vi.fn()
  vi.stubGlobal('document', { querySelector: () => app })
  vi.stubGlobal('window', { location: { hostname: 'mdfromx.com', origin: 'https://mdfromx.com' }, open })
  vi.stubGlobal('matchMedia', () => ({ matches: true }))
  try {
    await import('./main')
    expect(state.setupMotion).not.toHaveBeenCalled()
    expect(state.setupTheme).toHaveBeenCalledWith(app)
    const submit = new Event('submit', { cancelable: true })
    listeners.get('submit')!(submit)
    expect(submit.defaultPrevented).toBe(true)
    expect(open).toHaveBeenCalledWith('/ada/status/123?thread=full', '_blank', 'noopener,noreferrer')
    expect(state.capture).toHaveBeenCalledWith('conversion_requested')
    input.value = 'mobile.twitter.com/ada/status/00123/photo/2?s=42'
    format.value = 'obsidian'
    scope.value = 'off'
    options.dispatchEvent(new Event('input'))
    expect(copy.dataset.copy).toBe('https://mdfromx.com/ada/status/123?thread=off&format=obsidian')
    listeners.get('submit')!(submit)
    expect(open).toHaveBeenLastCalledWith('/ada/status/123?thread=off&format=obsidian', '_blank', 'noopener,noreferrer')
    input.value = 'https://x.com.example/ada/status/123'
    listeners.get('submit')!(submit)
    expect(open).toHaveBeenCalledTimes(2)
    expect(copy.dataset.copy).toBe('')
    expect(input.focus).toHaveBeenCalled()
  } finally {
    state.release()
    await state.motionReady
  }
  await vi.dynamicImportSettled()
  expect(inject).toHaveBeenCalledTimes(process.env.VERCEL === '1' ? 1 : 0)
})
