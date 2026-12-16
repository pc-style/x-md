import { withServerEvents, trackMarkdownConversion, trackResult } from '../lib/server-events.js'
import { withErrorTracking } from '../lib/error-tracking.js'
import type { VercelRequest, VercelResponse } from '@vercel/node'
import { trackRequest } from '../lib/analytics.js'
import { problemDetails, problemFrom, requestInstance, sendProblem, setDeprecationHeaders } from '../lib/apierror.js'
import { captureArchive } from '../lib/archive.js'
import { ConvertError, POST_REPRESENTATIONS, acceptPrefersHtml, convertTweet, markdownResponse, type ConvertProgress } from '../lib/converter.js'
import { EMBED_PARAM, embedFlavor, embedResponse, parseEmbedFlavor } from '../lib/embed.js'
import { acceptedRepresentation, requestOrigin, setCorsHeaders, wantsJson, wantsMarkdown } from '../lib/http.js'
import { applyExhaustedQuota, applyQuotaPolicyOnly, applyRequestQuota, chargeRequestQuota } from '../lib/ratelimit-headers.js'
import { clientIp } from '../lib/ratelimit.js'
import { callerHeaders, keyRequirementFailure, resolveCaller } from '../lib/apiauth.js'
import { CONVERSION_SURFACE_HEADER, conversionSurface, readConversionSurface } from '../lib/conversion-surface.js'
import { providerNotFoundResolution } from '../lib/errors.js'

async function handler(req: VercelRequest, res: VercelResponse) {
  const identity = trackRequest(req, res, 'convert')
  setCorsHeaders(res)
  const caller = { ip: clientIp(req.headers) }
  const param = (key: string): string | undefined => (typeof req.query[key] === 'string' ? req.query[key] : undefined)

  // A vercel.json rewrite hands the function its destination path, so the
  // permalink and versioned routes arrive here looking like /api/convert too;
  // every one of them carries via=route, so a request without it is a direct
  // call to the deprecated alias. RFC 9745 wants the signal on every response,
  // preflights and errors included, hence before anything can return.
  const path = (req.url ?? '').split('?')[0]
  if (path === '/api/convert' && param('via') !== 'route') {
    setDeprecationHeaders(res, '/api/v1/posts')
  }
  if (req.method === 'OPTIONS') {
    applyQuotaPolicyOnly(res, 'read', caller)
    return res.status(204).end()
  }

  const accept = String(req.headers.accept ?? '')
  const instance = requestInstance(req, requestOrigin(req))
  const userAgent = String(req.headers['user-agent'] ?? '')
  const requestedFormat = param('format')
  const asJson = wantsJson(requestedFormat, accept, POST_REPRESENTATIONS)
  const asMarkdown = wantsMarkdown(requestedFormat, accept, POST_REPRESENTATIONS)
  // The user agent is only a fallback for when middleware has not run (local dev).
  const urlFlavor = parseEmbedFlavor(param(EMBED_PARAM))
  const flavor = urlFlavor ?? embedFlavor(userAgent)
  const asEmbed = !requestedFormat && !asJson && !asMarkdown && flavor !== undefined
  const asHtml = !requestedFormat && !asJson && !asMarkdown && !asEmbed && acceptPrefersHtml(accept)
  const surface = readConversionSurface(req.headers[CONVERSION_SURFACE_HEADER])
    ?? (path === '/api/convert' && param('via') === 'route' ? undefined : conversionSurface(path))
  const conversion = !asJson && !asEmbed && !asHtml ? trackMarkdownConversion(surface) : undefined
  let progress: ConvertProgress = { stage: 'validation' }
  let admitted = false

  // The charge and the cache lookup touch different keys, so the lookup starts
  // while the charge is in flight. Nothing is served or fetched until `admit`
  // opens the gate after the last check below; any earlier answer closes it.
  let admit: (allowed: boolean) => void = () => undefined
  const gate = new Promise<boolean>((resolve) => { admit = resolve })
  const pending = req.method === 'GET' || req.method === 'HEAD'
    ? convertTweet({
      origin: requestOrigin(req),
      url: param('url'),
      handle: param('handle'),
      id: param('id'),
      format: param('format'),
      thread: param('thread'),
      userinfo: param('userinfo'),
      nocache: param('nocache'),
      full: param('full'),
      context: param('context'),
      replies: param('replies'),
    }, {
      admission: gate,
      onProgress: conversion && (next => {
        progress = next
        if (admitted) Object.assign(conversion, next)
      }),
    })
    : undefined
  pending?.catch(() => undefined)

  try {
    // Charged before anything can return, so every response — success, error and
    // 405 alike — tells the caller how much room is left.
    const quota = await chargeRequestQuota('read', caller)
    applyRequestQuota(res, quota)
    if (!quota.allowed) {
      applyExhaustedQuota(res, quota, 'api-ip', quota.retryAfter)
      return sendProblem(
        res,
        problemDetails('rate_limited', {
          instance,
          detail: 'Too many requests from this address. Cached responses do not count against the allowance.',
          retryAfter: quota.retryAfter,
        }),
        accept,
        req.method,
      )
    }

    if (req.method !== 'GET' && req.method !== 'HEAD') {
      res.setHeader('Allow', 'GET, HEAD, OPTIONS')
      return sendProblem(
        res,
        problemDetails('method_not_allowed', {
          instance,
          detail: `${req.method} is not supported on this route. x.md only reads public X content.`,
        }),
        accept,
        req.method,
      )
    }

    // Private mode: the permalink surface is API too, so it needs a key as well.
    // Only an actual Open Graph card is exempt: a preview bot's user agent asking
    // for JSON or Markdown is data access and is gated like any other caller.
    // Unfurlers never send credentials, so a request presenting any Authorization
    // header that is not a valid key is an API caller and gets no exemption.
    const resolved = await resolveCaller(req.headers)
    if (resolved.status === 'valid' && resolved.caller.kind === 'key') identity.keyId = resolved.caller.id
    for (const [key, value] of Object.entries(callerHeaders(resolved))) res.setHeader(key, value)
    // A presented key that does not verify is refused, as on every other read
    // route, rather than silently served as anonymous.
    if (resolved.status === 'invalid') {
      if (conversion) conversion.rejectReason = 'invalid_key'
      return sendProblem(res, problemDetails('invalid_key', { instance, detail: 'Invalid or disabled API key.' }), accept, req.method)
    }
    const keyFailure = keyRequirementFailure(resolved)
    if (keyFailure && !(asEmbed && !req.headers.authorization)) {
      if (conversion) conversion.rejectReason = resolved.status === 'unverified' ? 'key_store_unavailable' : 'key_required'
      return sendProblem(res, problemDetails('unauthorized', { instance, detail: keyFailure }), accept, req.method)
    }
    // Accept refused every representation a post has. A preview bot still gets its card.
    if (!requestedFormat && !asEmbed && acceptedRepresentation(accept, POST_REPRESENTATIONS) === null) {
      return sendProblem(res, problemDetails('not_acceptable', { instance, detail: 'Accept refuses text/markdown, application/json and text/html, the only representations of a post.' }), accept, req.method)
    }

    try {
      admitted = true
      if (conversion) Object.assign(conversion, progress)
      admit(true)
      const result = await pending!

      trackResult(result)
      const { status, headers, body } = asEmbed
        ? embedResponse(result, { origin: requestOrigin(req), flavor: urlFlavor, userAgent })
        : markdownResponse(result, asJson, asHtml)
      for (const [key, value] of Object.entries(headers)) {
        res.setHeader(key, value)
      }
      // A keyed response stays out of shared caches whatever the renderer chose.
      for (const [key, value] of Object.entries(callerHeaders(resolved))) res.setHeader(key, value)

      if (status === 200) captureArchive(req, res, { ...result, resource: 'tweet', degraded: result.degraded })

      if (conversion) Object.assign(conversion, { stage: 'complete', source: result.source, cache: result.cache, degraded: result.degraded })
      if (req.method === 'HEAD') {
        return res.status(status).end()
      }

      return res.status(status).send(body)
    } catch (error) {
      if (!(error instanceof ConvertError)) console.error(error)
      else if (conversion?.stage === 'fetch') {
        conversion.notFoundResolution = providerNotFoundResolution(error)
        conversion.source = (['fxtwitter', 'syndication', 'contextdev', 'firecrawl'] as const)
          .find(source => error.code?.startsWith(`${source}_`))
      }
      return sendProblem(res, problemFrom(error, instance), accept, req.method)
    }
  } finally {
    admit(false)
  }
}

export default withErrorTracking(withServerEvents('convert', handler))
