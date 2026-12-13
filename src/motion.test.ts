import { afterEach, beforeEach, expect, test, vi } from 'vitest'

const motion = vi.hoisted(() => ({ from: vi.fn(), fromTo: vi.fn(), create: vi.fn(), reduced: false }))
vi.mock('gsap', () => ({ gsap: {
  registerPlugin: vi.fn(), from: motion.from, fromTo: motion.fromTo,
  matchMedia: () => ({ add: (query: string, callback: () => void) => {
    if (!motion.reduced && query === '(prefers-reduced-motion: no-preference)') callback()
  } }),
} }))
vi.mock('gsap/ScrollTrigger', () => ({ ScrollTrigger: { create: motion.create, refresh: vi.fn() } }))
import { setupMotion } from './motion'

beforeEach(() => { vi.clearAllMocks(); motion.reduced = false })
afterEach(() => vi.unstubAllGlobals())

test.each([false, true])('the closing horizon only moves inside the motion gate, by transform, with reduced=%s', reduced => {
  vi.stubGlobal('window', { innerHeight: 800 })
  vi.stubGlobal('ResizeObserver', class { observe() {} disconnect() {} })
  motion.reduced = reduced
  const sky = {}
  const closing = { querySelector: () => sky }
  const root = { querySelector: (selector: string) => selector === '.sky-band-closing' ? closing : null }
  setupMotion(root as unknown as HTMLElement)
  expect(motion.fromTo).toHaveBeenCalledTimes(reduced ? 0 : 1)
  expect(motion.from).not.toHaveBeenCalled()
  if (!reduced) {
    const [target, fromVars, { scrollTrigger, ...toVars }] = motion.fromTo.mock.calls[0]
    expect(target).toBe(sky)
    expect(Object.keys(fromVars)).toEqual(['yPercent'])
    expect(toVars).toEqual({ yPercent: 0, ease: 'none' })
    expect(scrollTrigger).toMatchObject({ trigger: closing, scrub: expect.anything() })
  }
})

test('the closing name is typed only when it is still below the fold, and only once it arrives', () => {
  vi.stubGlobal('window', { innerHeight: 800 })
  for (const top of [100, 1000]) {
    motion.create.mockClear()
    const mark = { dataset: {} as Record<string, string>, getBoundingClientRect: () => ({ top }) }
    const root = { querySelector: (selector: string) => selector === '.host-mark' ? mark : null }
    setupMotion(root as unknown as HTMLElement)
    if (top < 800) {
      expect(mark.dataset.type).toBeUndefined()
      expect(motion.create).not.toHaveBeenCalled()
      continue
    }
    expect(mark.dataset.type).toBe('armed')
    const { trigger, once, onEnter } = motion.create.mock.calls[0][0]
    expect([trigger, once]).toEqual([mark, true])
    onEnter()
    expect(mark.dataset.type).toBe('play')
  }
})
