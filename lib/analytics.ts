import { SAMPLE_RATE, notedErrorCode, notedErrorType, onResponseEnd, requestBatch, serverEvent } from './server-events.js'
import { createHmac, randomUUID } from 'node:crypto'
import { clientIp } from './ratelimit.js'
import type { IncomingMessage, ServerResponse } from 'node:http'
import { waitUntil } from '@vercel/functions'

type Endpoint = 'convert' | 'browse' | 'import' | 'oembed' | 'mcp' | 'index' | 'notfound'

/** Only a verified, internal key ID may be assigned here. Never a bearer token. */
interface RequestIdentity {
  keyId?: string
  tool?: { name: string; server: string; version: string; protocol: string; error?: 'validation' | 'Error' | 'internal' | 'rate_limited' }
}

/**
 * Anonymous callers are counted per UTC day: an HMAC of the IP under a salt that
 * changes daily and derives from a server-only secret, so the ID can't be reversed
 * or linked across days. Without a secret or an IP there is no ID.
 */
function dailyCallerId(req: IncomingMessage): string | null {
  const secret = process.env.KV_REST_API_TOKEN || process.env.UPSTASH_REDIS_REST_TOKEN
  const ip = clientIp(req.headers)
  if (!secret || ip === 'unknown') return null
  const salt = createHmac('sha256', secret).update(`xmd-caller-id:${new Date().toISOString().slice(0, 10)}`).digest()
  return `ip:${createHmac('sha256', salt).update(ip).digest('hex').slice(0, 32)}`
}

/**
 * A uniform sample of completed production function responses. Explicit
 * fields only: never serialize the request, URL, headers, body, or errors.
 * CDN hits don't invoke the function and are intentionally not counted.
 */
export function trackRequest(
  req: IncomingMessage,
  res: ServerResponse,
  endpoint: Endpoint,
  resource?: unknown,
): RequestIdentity {
  const identity: RequestIdentity = {}
  const token = process.env.POSTHOG_PROJECT_TOKEN || process.env.NEXT_PUBLIC_POSTHOG_PROJECT_TOKEN
  const host = process.env.POSTHOG_HOST || process.env.NEXT_PUBLIC_POSTHOG_HOST
  if (process.env.VERCEL_ENV !== 'production' || !token || !host?.startsWith('https://') || req.method === 'OPTIONS') return identity
  // Decide before seeing the status so latency and failure rates stay unbiased.
  const sampled = Math.random() < SAMPLE_RATE
  if (!sampled && endpoint === 'notfound') return identity

  const started = performance.now()
  const startedAt = Date.now()
  const send = requestBatch()
  const route = endpoint === 'browse' && ['profile', 'search', 'followers', 'following'].includes(String(resource))
    ? String(resource) : endpoint
  const method = ['GET', 'HEAD', 'POST', 'PUT', 'PATCH', 'DELETE'].includes(req.method ?? '') ? req.method : 'OTHER'

  /**
   * How the caller authenticated, as the response reports it. Read at finish
   * time by both events: a failure rate is only readable per caller class if
   * `request_failed` carries the same dimension `request_completed` does.
   */
  function keyStatus(): 'valid' | 'invalid' | 'unverified' | 'anonymous' {
    const header = res.getHeader('X-Api-Key-Status')
    return header === 'valid' || header === 'invalid' || header === 'unverified' ? header : 'anonymous'
  }

  // Register before returning the response so Vercel keeps the send alive.
  // A disconnected request without a completed response isn't counted.
  waitUntil(new Promise<void>((resolve) => {
    const onFinish = () => {
      const status = res.statusCode
      const tool = identity.tool
      if (!sampled && status < 500 && !tool) return resolve()
      const auth = keyStatus()
      const access = auth === 'valid' ? 'key' : 'public'
      const duration_ms = Math.max(0, Math.round(performance.now() - started))
      const cacheHeader = res.getHeader('X-Cache')
      const cache = cacheHeader === 'HIT' ? 'hit' : cacheHeader === 'MISS' ? 'miss' : cacheHeader === 'BYPASS' ? 'bypass' : 'unknown'
      // Public callers share one ID: no person profiles are made, so it carries no
      // identity, and PostHog doesn't count every request as a new user.
      const keyId = auth === 'valid' && identity.keyId
        ? `key:${createHmac('sha256', token!).update(identity.keyId).digest('hex')}`
        : null
      const source = res.getHeader('X-Source')
      const batch = []
      if (sampled) batch.push(serverEvent('request_completed', {
        route, method: method ?? 'OTHER', status, duration_ms, cache, access, key_status: auth,
        ...(typeof source === 'string' && ['fxtwitter', 'syndication', 'contextdev', 'firecrawl', 'xsearch'].includes(source) ? { source } : {}),
        // A property, not the person: counts unique callers without building profiles.
        caller_id: keyId ?? dailyCallerId(req),
        degraded: res.getHeader('X-Search-Degraded') === 'true',
        sample_rate: SAMPLE_RATE,
      }, keyId ?? 'x-md:public'))
      if (endpoint !== 'notfound' && (status >= 500 || (sampled && status >= 400))) batch.push(serverEvent('request_failed', {
        route, status, error_type: notedErrorType(res, status), error_code: notedErrorCode(res), duration_ms, access, key_status: auth,
        sample_rate: status >= 500 ? 1 : SAMPLE_RATE,
      }))
      if (tool) {
        // Stateless MCP: per-call UUIDv7, never a client ID, IP or key. Keep the
        // random UUID's variant and 74 random bits after the time and version.
        const time = startedAt.toString(16).padStart(12, '0')
        const session = `ses_${time.slice(0, 8)}-${time.slice(8)}-7${randomUUID().slice(15)}`
        const call = serverEvent('$mcp_tool_call', {
          $session_id: session, $mcp_source: 'posthog_mcp_analytics', $mcp_tool_name: tool.name,
          $mcp_resource_name: tool.name,
          $mcp_server_name: tool.server, $mcp_server_version: tool.version, $mcp_protocol_version: tool.protocol,
          $mcp_duration_ms: duration_ms, $mcp_is_error: Boolean(tool.error),
          ...(tool.error ? { $mcp_error_type: tool.error } : {}),
        }, session)
        call.timestamp = new Date(startedAt).toISOString()
        batch.push(call)
      }
      void send(batch).finally(resolve)
    }
    onResponseEnd(res, onFinish, resolve)
  }))
  return identity
}
