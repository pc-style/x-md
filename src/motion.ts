import { gsap } from 'gsap'
import { ScrollTrigger } from 'gsap/ScrollTrigger'

gsap.registerPlugin(ScrollTrigger)

export function setupMotion(root: HTMLElement) {
  // A late chunk or an anchor visit must not hide content already on screen:
  // only what is still below the fold gets a reveal.
  const below = (el: Element) => el.getBoundingClientRect().top >= window.innerHeight
  const mm = gsap.matchMedia()

  mm.add('(prefers-reduced-motion: no-preference)', () => {
    // The closing dawn rises a little as the band arrives.
    const closing = root.querySelector<HTMLElement>('.sky-band-closing')
    const sky = closing?.querySelector<HTMLElement>('.dawn-sky')
    let watch: ResizeObserver | undefined
    if (closing && sky) {
      gsap.fromTo(sky, { yPercent: 14 }, {
        yPercent: 0,
        ease: 'none',
        // Keyed to the band's bottom: the light sits low in it, so this is the
        // stretch of scrolling in which the light itself comes into view.
        scrollTrigger: { trigger: closing, start: 'bottom 125%', end: 'bottom bottom', scrub: 0.4 },
      })
      // The sections above it render lazily (`content-visibility: auto`) and
      // change the page height when they do; keep the trigger's positions true.
      let pending = 0
      watch = new ResizeObserver(() => {
        window.clearTimeout(pending)
        pending = window.setTimeout(() => ScrollTrigger.refresh(), 200)
      })
      watch.observe(root)
    }

    // The closing band ends on the product's name: once it is in view,
    // "mdfrom" is typed in front of the host, as the product is used.
    const mark = root.querySelector<HTMLElement>('.host-mark')
    if (mark && below(mark)) {
      mark.dataset.type = 'armed'
      ScrollTrigger.create({
        trigger: mark,
        start: 'top 80%',
        once: true,
        onEnter: () => {
          mark.dataset.type = 'play'
        },
      })
    }

    return () => {
      watch?.disconnect()
      if (mark) delete mark.dataset.type
    }
  })
}
