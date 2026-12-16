export const CONVERSION_SURFACE_HEADER = 'x-xmd-conversion-surface'
export const STATUS_PATH = /^\/([A-Za-z0-9_]{1,15})\/status\/(\d+)(?:\/(?:video|photo)\/[1-9]\d*)?\/?$/

export type ConversionSurface = 'permalink' | 'api_v1' | 'legacy_alias'

export function conversionSurface(path: string): ConversionSurface | undefined {
  if (path === '/api/v1/posts') return 'api_v1'
  if (path === '/api/convert') return 'legacy_alias'
  if (STATUS_PATH.test(path)) return 'permalink'
}

export function readConversionSurface(value: unknown): ConversionSurface | undefined {
  if (value === 'permalink' || value === 'api_v1' || value === 'legacy_alias') return value
}
