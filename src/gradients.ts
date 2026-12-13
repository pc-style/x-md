/**
 * The landing page's gradients, by the name their canvases carry, recolored in sky blues.
 *
 * Each definition feeds both the live canvas (`gradient-canvas.ts`) and, where
 * the markup needs one, the CSS fallback painted behind it, which is all a
 * reader sees with JavaScript off or without WebGL2. The renderer is the
 * vendored, MIT-licensed gradients.sh engine in `src/gradient-engine`.
 *
 * Green Dawn is a gradients.sh Pro
 * preset, customized here under the project owner's Pro
 * license, which covers open-source sites. Values carried over from a Pro
 * preset are not covered by this repository's MIT license: they are tagged to
 * that Pro account, and must not be copied out or republished on their own,
 * as a library, a template or a UI kit (https://gradients.sh/license). Each
 * says which values it changed; the rest are as served. The chrome fills are
 * this project's own settings of the engine's MIT chrome kind.
 */
import { staticFallbackCss } from './gradient-engine/fallback'
import { kindDefaults } from './gradient-engine/kinds'
import { mergeParams } from './gradient-engine/params'
import type { GradientParams } from './gradient-engine/types'

/** The dark --color-surface, so the night bands run straight into the page. */
const SURFACE = '#070f1c'

/**
 * Green Dawn with a larger dome (scale down from 1.35: the shader divides the
 * radius by it), on the page's surface, and no pointer pull.
 */
export const DAWN = mergeParams(kindDefaults('rise'), {
  kind: 'rise',
  colors: ['#e6f7ff', '#86d0ff', '#176bef', '#053671'],
  background: SURFACE,
  speed: 1.07000073226306,
  loopSeconds: 13,
  scale: 1.1,
  warp: 0.25000073226306,
  blur: 0.50000073226306,
  grain: 0.10000073226306,
  seed: 11,
  interaction: { pointer: 0, scroll: 0.15000073226306 },
})

/**
 * Pale, silvered chrome: the name stands on the dawn's blue, so its metal is
 * lighter than the sky behind it, with a near-white highlight and a mid blue
 * in its folds rather than a dark one, so no part of a letter sinks into the
 * band.
 */
export const NAME_FILL = mergeParams(kindDefaults('chrome'), {
  kind: 'chrome',
  colors: ['#8acbff', '#ffffff', '#d9ecff'],
  background: '#2a78ce',
  speed: 0.5,
  loopSeconds: 20,
  scale: 0.8,
  warp: 0.3,
  blur: 0.3,
  grain: 0,
  seed: 11,
  interaction: { pointer: 0, scroll: 0.2 },
})

export const GRADIENTS: Record<string, GradientParams> = {
  dawn: DAWN,
  name: NAME_FILL,
}

/** CSS `background`s that approximate the skies; safe inside a double-quoted attribute. */
const fallback = (params: GradientParams) => staticFallbackCss(params).replaceAll('"', "'")
export const DAWN_FALLBACK = fallback(DAWN)
