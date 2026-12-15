import { readFileSync } from 'node:fs'
import { IncomingMessage, ServerResponse } from 'node:http'
import { Socket } from 'node:net'
import { buildFeedbackToolDescription } from '@usenotra/geo/feedback'
import Ajv2020 from 'ajv/dist/2020'
import { beforeEach, describe, expect, test, vi } from 'vitest'

vi.mock('./browse.js', () => ({ browse: vi.fn() }))
vi.mock('./converter.js', () => ({ convertTweet: vi.fn() }))

import handler from '../api/mcp.js'
import { createApiKey } from './apikeys.js'
import { browse } from './browse.js'
import { convertTweet } from './converter.js'
import { ConvertError } from './errors.js'
import {
  dispatch,
  negotiateProtocol,
  registryManifest,
  serverCard,
  MCP_LATEST_LEGACY_PROTOCOL,
  MCP_RESOURCE_NOT_FOUND,
  finalizeResult,
  isModernProtocol,
  requestedProtocol,
  decodeHeaderValue,
  validateModernHeaders,
  validateArguments,
  MCP_MODERN_PROTOCOL,
  MCP_RESOURCES,
  MCP_SERVER_NAME,
  MCP_SERVER_VERSION,
  MCP_TOOLS,
} from './mcp.js'

const browseMock = vi.mocked(browse)
const convertMock = vi.mocked(convertTweet)

function ok(outcome: Awaited<ReturnType<typeof dispatch>>): Record<string, unknown> {
  if (!outcome || !('result' in outcome)) throw new Error(`expected a result, got ${JSON.stringify(outcome)}`)
  return outcome.result as Record<string, unknown>
}

function failure(outcome: Awaited<ReturnType<typeof dispatch>>): { code: number; message: string; data?: unknown } {
  if (!outcome || !('error' in outcome)) throw new Error(`expected an error, got ${JSON.stringify(outcome)}`)
  return outcome.error
}

const profileResult = {
  resource: 'profile' as const,
  handle: 'pcstyle53',
  profile: { screen_name: 'pcstyle53', name: 'pc' },
  posts: [{ id: '1', text: 'hello' }],
  page: 1,
  limit: 20,
  nextCursor: 'fxtwitter:abc',
  source: 'fxtwitter' as const,
  markdown: '# pc (@pcstyle53)',
  cache: 'miss' as const,
}

beforeEach(() => {
  vi.clearAllMocks()
})

describe('protocol negotiation', () => {
  test('echoes a revision we speak and downgrades everything else', () => {
    expect(negotiateProtocol('2025-06-18')).toBe('2025-06-18')
    // 2025-03-26 obliges batch support this transport does not offer.
    expect(negotiateProtocol('2025-03-26')).toBe(MCP_LATEST_LEGACY_PROTOCOL)
    // 2026-07-28 removed initialize, so the handshake never answers with it.
    expect(negotiateProtocol('2026-07-28')).toBe(MCP_LATEST_LEGACY_PROTOCOL)
    expect(negotiateProtocol(undefined)).toBe(MCP_LATEST_LEGACY_PROTOCOL)
    expect(negotiateProtocol(42)).toBe(MCP_LATEST_LEGACY_PROTOCOL)
  })

  test('initialize identifies the server and echoes the requested revision', async () => {
    const result = ok(await dispatch({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18' } }))
    expect(result.protocolVersion).toBe('2025-06-18')
    expect(result.serverInfo).toMatchObject({ name: MCP_SERVER_NAME, title: 'x.md', version: MCP_SERVER_VERSION })
    expect(result.capabilities).toEqual({ tools: { listChanged: false }, resources: { listChanged: false } })
    expect(String(result.instructions).length).toBeGreaterThan(200)
  })

  test('initialize without params still answers with the newest revision', async () => {
    const result = ok(await dispatch({ jsonrpc: '2.0', id: 1, method: 'initialize' }))
    expect(result.protocolVersion).toBe(MCP_LATEST_LEGACY_PROTOCOL)
  })

  test('notifications get no reply and ping gets an empty one', async () => {
    expect(await dispatch({ jsonrpc: '2.0', method: 'notifications/initialized' })).toBeNull()
    expect(await dispatch({ jsonrpc: '2.0', method: 'notifications/cancelled', params: { requestId: 1 } })).toBeNull()
    expect(ok(await dispatch({ jsonrpc: '2.0', id: 2, method: 'ping' }))).toEqual({})
  })

  test('an unknown method is a method-not-found error', async () => {
    expect(failure(await dispatch({ jsonrpc: '2.0', id: 3, method: 'prompts/list' })).code).toBe(-32601)
    expect(failure(await dispatch({ jsonrpc: '2.0', id: 3, method: '' })).code).toBe(-32601)
  })
})

describe('tools/list', () => {
  test('every tool is named, described, typed, and annotated; only feedback writes', async () => {
    const tools = ok(await dispatch({ jsonrpc: '2.0', id: 4, method: 'tools/list' })).tools as typeof MCP_TOOLS
    expect(tools).toHaveLength(7)
    expect(tools.map((tool) => tool.name)).toEqual([
      'x_md_get_post',
      'x_md_get_profile',
      'x_md_search_posts',
      'x_md_get_followers',
      'x_md_get_following',
      'x_md_import_posts',
      'submit_feedback',
    ])
    expect(new Set(tools.map((tool) => tool.name)).size).toBe(tools.length)

    for (const tool of tools) {
      expect(tool.name).toMatch(/^[a-z][a-z0-9_]*$/)
      expect(tool.name.length).toBeGreaterThanOrEqual(4)
      expect(tool.title.length).toBeGreaterThan(0)
      expect(tool.description.length).toBeGreaterThanOrEqual(20)
      const writes = tool.name === 'submit_feedback'
      expect(tool.annotations).toEqual({
        title: tool.title,
        readOnlyHint: !writes,
        destructiveHint: false,
        idempotentHint: !writes,
        openWorldHint: true,
      })

      expect(tool.inputSchema.type).toBe('object')
      expect(tool.inputSchema.additionalProperties).toBe(false)
      const properties = tool.inputSchema.properties as Record<string, Record<string, unknown>>
      expect(Object.keys(properties).length).toBeGreaterThan(0)
      for (const [key, schema] of Object.entries(properties)) {
        expect(typeof schema.type, `${tool.name}.${key} type`).toBe('string')
        expect(String(schema.description ?? ''), `${tool.name}.${key} description`).not.toBe('')
      }
      expect(tool.outputSchema.type).toBe('object')
      expect((tool.outputSchema.required as string[]).length).toBeGreaterThan(0)
    }
  })

  test('the tools with a fixed argument declare it required', async () => {
    const tools = ok(await dispatch({ jsonrpc: '2.0', id: 4, method: 'tools/list' })).tools as typeof MCP_TOOLS
    const required = Object.fromEntries(tools.map((tool) => [tool.name, tool.inputSchema.required]))
    expect(required.x_md_get_profile).toEqual(['handle'])
    expect(required.x_md_search_posts).toEqual(['q'])
    expect(required.x_md_get_followers).toEqual(['handle'])
    expect(required.x_md_get_following).toEqual(['handle'])
    expect(required.submit_feedback).toEqual(['message'])
    // The description is inlined so tools/list does not load the feedback client; keep it in step.
    expect(tools.find((tool) => tool.name === 'submit_feedback')?.description).toBe(buildFeedbackToolDescription('x.md'))
    // get_post takes a url OR a handle plus an id, so the choice is an anyOf.
    expect(tools[0]!.inputSchema.anyOf).toEqual([{ required: ['url'] }, { required: ['handle', 'id'] }])
  })

  test('every schema survives a JSON round trip', () => {
    for (const tool of MCP_TOOLS) {
      expect(JSON.parse(JSON.stringify(tool))).toEqual(tool)
    }
  })
})

describe('tools/call', () => {
  test('a profile call returns markdown, structured content, and no error flag', async () => {
    browseMock.mockResolvedValue(profileResult)
    const result = ok(await dispatch(
      { jsonrpc: '2.0', id: 5, method: 'tools/call', params: { name: 'x_md_get_profile', arguments: { handle: '@pcstyle53', limit: 3 } } },
      { ip: '203.0.113.7' },
    ))
    expect(browseMock).toHaveBeenCalledWith(expect.objectContaining({ resource: 'profile', handle: 'pcstyle53', limit: 3, ip: '203.0.113.7' }), { admission: undefined, serveHits: true })
    expect(result.isError).toBe(false)
    expect(result.content).toEqual([{ type: 'text', text: '# pc (@pcstyle53)' }])
    const structured = result.structuredContent as Record<string, unknown>
    expect(structured.next_cursor).toBe('fxtwitter:abc')
    const tool = MCP_TOOLS.find((candidate) => candidate.name === 'x_md_get_profile')!
    for (const key of tool.outputSchema.required as string[]) {
      expect(structured[key], `structuredContent.${key}`).toBeDefined()
    }
    const allowed = Object.keys(tool.outputSchema.properties as Record<string, unknown>)
    expect(Object.keys(structured).filter((key) => !allowed.includes(key))).toEqual([])
  })

  test('search accepts its own long continuation cursor on the next call', async () => {
    // Live conversation searches produce growing cursors: page four of the
    // reported conversation returned 1,290 characters, beyond the old cap.
    const cursor = `xsearch:${'a'.repeat(1282)}`
    const args = { q: 'conversation_id:2097725468569207019' }
    const page = {
      resource: 'search' as const, query: args.q, feed: 'latest',
      page: 1, limit: 20, source: 'xsearch' as const, cache: 'miss' as const,
      posts: [{ id: '1', text: 'first reply' }], markdown: '# first page',
    }
    browseMock.mockResolvedValueOnce({ ...page, nextCursor: cursor })
    const first = ok(await dispatch({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'x_md_search_posts', arguments: args } }))
    const nextCursor = (first.structuredContent as Record<string, unknown>).next_cursor
    expect(nextCursor).toBe(cursor)

    browseMock.mockResolvedValueOnce({ ...page, posts: [{ id: '2', text: 'next reply' }], markdown: '# next page' })
    const next = ok(await dispatch({ jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'x_md_search_posts', arguments: { ...args, cursor: nextCursor } } }))
    expect(next.isError).toBe(false)
    expect(browseMock).toHaveBeenLastCalledWith(expect.objectContaining({ resource: 'search', q: args.q, cursor }), { admission: undefined, serveHits: true })
    expect(next.structuredContent).toMatchObject({ posts: [{ id: '2' }] })
    expect(next.structuredContent).not.toHaveProperty('next_cursor')
  })

  test('a post call maps max_posts onto the thread cap the converter takes', async () => {
    convertMock.mockResolvedValue({
      body: '# post',
      warnings: [],
      canonicalUrl: 'https://x.com/pcstyle53/status/1',
      format: 'markdown',
      postCount: 1,
      source: 'fxtwitter',
      cache: 'miss',
      posts: [],
      compact: true,
    })
    const result = ok(await dispatch({ jsonrpc: '2.0', id: 6, method: 'tools/call', params: { name: 'x_md_get_post', arguments: { url: 'https://x.com/pcstyle53/status/1', max_posts: 12 } } }))
    expect(convertMock).toHaveBeenCalledWith(expect.objectContaining({ url: 'https://x.com/pcstyle53/status/1', thread: '12' }), expect.anything())
    expect((result.structuredContent as Record<string, unknown>).post_count).toBe(1)
  })

  test('a post whose lang is null still satisfies the tool output schema', async () => {
    // FxTwitter sends `lang: null` for a post it could not tag with a language. The HTTP
    // contract has always allowed that; the MCP schema has to as well, because a client that
    // validates structured output against the published schema rejects the whole call.
    convertMock.mockResolvedValue({
      body: '# post',
      warnings: [],
      canonicalUrl: 'https://x.com/pcstyle53/status/1',
      format: 'markdown',
      postCount: 1,
      source: 'fxtwitter',
      cache: 'miss',
      compact: true,
      posts: [{
        id: '1',
        url: 'https://x.com/pcstyle53/status/1',
        text: 'a post with no detected language',
        created_at: 'Wed Oct 29 12:00:00 +0000 2026',
        lang: null,
        author: { id: 'a', screen_name: 'pcstyle53', url: 'https://x.com/pcstyle53' },
        replies: 0,
        retweets: 0,
        likes: 0,
        quotes: 0,
        views: null,
      }],
    })
    const result = ok(await dispatch({
      jsonrpc: '2.0', id: 12, method: 'tools/call',
      params: { name: 'x_md_get_post', arguments: { url: 'https://x.com/pcstyle53/status/1' } },
    }))
    const tool = MCP_TOOLS.find((candidate) => candidate.name === 'x_md_get_post')!
    const validate = new Ajv2020({ strict: false }).compile(tool.outputSchema)
    const valid = validate(result.structuredContent)
    expect(valid, JSON.stringify(validate.errors)).toBe(true)
  })

  test('a profile whose posts carry a null lang still satisfies the tool output schema', async () => {
    browseMock.mockResolvedValue({ ...profileResult, posts: [{ id: '1', text: 'hello', lang: null }] })
    const result = ok(await dispatch({
      jsonrpc: '2.0', id: 13, method: 'tools/call',
      params: { name: 'x_md_get_profile', arguments: { handle: 'pcstyle53' } },
    }))
    const tool = MCP_TOOLS.find((candidate) => candidate.name === 'x_md_get_profile')!
    const validate = new Ajv2020({ strict: false }).compile(tool.outputSchema)
    const valid = validate(result.structuredContent)
    expect(valid, JSON.stringify(validate.errors)).toBe(true)
  })

  test('malformed params are invalid-params errors, not crashes', async () => {
    expect(failure(await dispatch({ jsonrpc: '2.0', id: 7, method: 'tools/call' })).code).toBe(-32602)
    expect(failure(await dispatch({ jsonrpc: '2.0', id: 7, method: 'tools/call', params: { arguments: {} } })).code).toBe(-32602)
    expect(failure(await dispatch({ jsonrpc: '2.0', id: 7, method: 'tools/call', params: { name: 'nope', arguments: {} } }))).toMatchObject({ code: -32602, message: 'Tool nope not found' })
    expect(failure(await dispatch({ jsonrpc: '2.0', id: 7, method: 'tools/call', params: { name: 'x_md_get_profile', arguments: [] } })).code).toBe(-32602)
  })

  test('arguments that miss the schema explain how to fix themselves', async () => {
    const missing = failure(await dispatch({ jsonrpc: '2.0', id: 8, method: 'tools/call', params: { name: 'x_md_get_profile', arguments: {} } }))
    expect(missing.code).toBe(-32602)
    expect(missing.message).toContain('missing required property `handle`')

    const badEnum = failure(await dispatch({ jsonrpc: '2.0', id: 8, method: 'tools/call', params: { name: 'x_md_search_posts', arguments: { q: 'vercel', feed: 'reels' } } }))
    expect(badEnum.message).toContain('must be one of: latest, top, photos, videos, users, media')

    const badRange = failure(await dispatch({ jsonrpc: '2.0', id: 8, method: 'tools/call', params: { name: 'x_md_get_followers', arguments: { handle: 'pcstyle53', limit: 500 } } }))
    expect(badRange.message).toContain('`limit` must be <= 100')

    const badType = failure(await dispatch({ jsonrpc: '2.0', id: 8, method: 'tools/call', params: { name: 'x_md_get_following', arguments: { handle: 'pcstyle53', page: '2' } } }))
    expect(badType.message).toContain('`page` must be an integer')

    const unknown = failure(await dispatch({ jsonrpc: '2.0', id: 8, method: 'tools/call', params: { name: 'x_md_get_profile', arguments: { handle: 'pcstyle53', depth: 3 } } }))
    expect(unknown.message).toContain('unknown property `depth`')

    const neither = failure(await dispatch({ jsonrpc: '2.0', id: 8, method: 'tools/call', params: { name: 'x_md_get_post', arguments: { format: 'json' } } }))
    expect(neither.message).toContain('supply `url`, or `handle` and `id`')

    expect(browseMock).not.toHaveBeenCalled()
    expect(convertMock).not.toHaveBeenCalled()
  })

  test('an upstream failure is a tool result, never a transport error', async () => {
    browseMock.mockRejectedValue(new ConvertError(429, 'Search rate limit reached.', 'rate_limited', 45))
    const result = ok(await dispatch({ jsonrpc: '2.0', id: 9, method: 'tools/call', params: { name: 'x_md_search_posts', arguments: { q: 'vercel' } } }))
    expect(result.isError).toBe(true)
    expect((result.content as Array<{ text: string }>)[0]!.text).toBe('Search rate limit reached. (HTTP 429, code rate_limited, retry after 45s)')
    expect(result.structuredContent).toBeUndefined()
  })

  test('an unexpected throw still comes back as a readable tool result', async () => {
    const logged = vi.spyOn(console, 'error').mockImplementation(() => {})
    browseMock.mockRejectedValue(new Error('socket hang up'))
    const result = ok(await dispatch({ jsonrpc: '2.0', id: 10, method: 'tools/call', params: { name: 'x_md_get_profile', arguments: { handle: 'pcstyle53' } } }))
    expect(result.isError).toBe(true)
    expect((result.content as Array<{ text: string }>)[0]!.text).toContain('x_md_get_profile')
    logged.mockRestore()
  })

  test('feedback is posted to the Notra inbox and the stored id comes back', async () => {
    const fetchMock = vi.fn(async () => new Response(JSON.stringify({ feedback: { id: 'fb_1' }, deduplicated: false }), { status: 202 }))
    vi.stubGlobal('fetch', fetchMock)
    const result = ok(await dispatch({
      jsonrpc: '2.0', id: 11, method: 'tools/call',
      params: { name: 'submit_feedback', arguments: { message: '  search drops quoted posts  ', kind: 'bug', contextUrl: 'https://mdfromx.com/docs/mcp' } },
    }))
    vi.unstubAllGlobals()

    const [url, init] = fetchMock.mock.calls[0] as unknown as [string, RequestInit]
    expect(url).toBe('https://api.usenotra.com/v1/feedback/x-md')
    expect(init.method).toBe('POST')
    expect(new Headers(init.headers).get('authorization')).toBeNull()
    expect(JSON.parse(String(init.body))).toEqual({ message: 'search drops quoted posts', kind: 'bug', contextUrl: 'https://mdfromx.com/docs/mcp' })
    expect(result.isError).toBe(false)
    expect(result.structuredContent).toEqual({ id: 'fb_1', deduplicated: false })
  })

  test('a rejected feedback submission is a readable tool result', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => new Response(JSON.stringify({ error: 'Too many requests' }), { status: 429 })))
    const result = ok(await dispatch({ jsonrpc: '2.0', id: 12, method: 'tools/call', params: { name: 'submit_feedback', arguments: { message: 'hi' } } }))
    vi.unstubAllGlobals()
    expect(result.isError).toBe(true)
    expect((result.content as Array<{ text: string }>)[0]!.text).toBe('Feedback could not be submitted (HTTP 429): Too many requests')
  })

  test('feedback is capped per caller before it can spend the shared Notra budget', async () => {
    const fetchMock = vi.fn(async () => new Response(JSON.stringify({ feedback: { id: 'fb_2' }, deduplicated: false }), { status: 202 }))
    vi.stubGlobal('fetch', fetchMock)
    const send = () => dispatch({ jsonrpc: '2.0', id: 13, method: 'tools/call', params: { name: 'submit_feedback', arguments: { message: 'hi' } } }, { ip: '198.51.100.9' })
    for (let i = 0; i < 5; i++) expect(ok(await send()).isError).toBe(false)
    const capped = ok(await send())
    vi.unstubAllGlobals()
    expect(capped.isError).toBe(true)
    expect((capped.content as Array<{ text: string }>)[0]!.text).toMatch(/^Feedback rate limit reached\. \(HTTP 429, code rate_limited, retry after \d+s\)$/)
    expect(fetchMock).toHaveBeenCalledTimes(5)
  })
})

describe('resources', () => {
  test('resources/list returns the agent documents with types', async () => {
    const resources = ok(await dispatch({ jsonrpc: '2.0', id: 11, method: 'resources/list' })).resources as typeof MCP_RESOURCES
    expect(resources.length).toBeGreaterThanOrEqual(4)
    expect(resources.map((resource) => resource.uri)).toEqual([
      'https://mdfromx.com/llms.txt',
      'https://mdfromx.com/llms-full.txt',
      'https://mdfromx.com/openapi.json',
      'https://mdfromx.com/index.md',
      'https://mdfromx.com/mcp/server-card',
    ])
    for (const resource of resources) {
      expect(resource.name).toMatch(/^[a-z0-9-]+$/)
      expect(resource.mimeType).toMatch(/\//)
      expect(resource.description.length).toBeGreaterThanOrEqual(20)
    }
    expect(ok(await dispatch({ jsonrpc: '2.0', id: 11, method: 'resources/templates/list' }))).toEqual({ resourceTemplates: [] })
  })

  test('resources/read fetches a document and labels it', async () => {
    const fetchMock = vi.fn(async () => ({ ok: true, status: 200, text: async () => '# x.md\n' }))
    vi.stubGlobal('fetch', fetchMock)
    const result = ok(await dispatch({ jsonrpc: '2.0', id: 12, method: 'resources/read', params: { uri: 'https://mdfromx.com/llms.txt' } }))
    expect(fetchMock).toHaveBeenCalledWith('https://mdfromx.com/llms.txt', expect.objectContaining({ headers: { Accept: 'text/plain' } }))
    expect((result.contents as Array<Record<string, unknown>>)[0]).toMatchObject({ uri: 'https://mdfromx.com/llms.txt', mimeType: 'text/plain', text: '# x.md\n' })
    vi.unstubAllGlobals()
  })

  test('the server card reads without a round trip', async () => {
    const fetchMock = vi.fn()
    vi.stubGlobal('fetch', fetchMock)
    const result = ok(await dispatch({ jsonrpc: '2.0', id: 13, method: 'resources/read', params: { uri: 'https://mdfromx.com/mcp/server-card' } }))
    expect(fetchMock).not.toHaveBeenCalled()
    const contents = (result.contents as Array<{ text: string; mimeType: string }>)[0]!
    expect(contents.mimeType).toBe('application/mcp-server-card+json')
    expect(JSON.parse(contents.text)).toEqual(serverCard())
    vi.unstubAllGlobals()
  })

  test('an unknown or missing uri is a structured error', async () => {
    // 2026-07-28 folded resource-not-found into Invalid Params, so both are
    // -32602 and the `data` is what tells a client which one it hit.
    const missing = failure(await dispatch({ jsonrpc: '2.0', id: 14, method: 'resources/read', params: {} }))
    expect(missing.code).toBe(-32602)
    const unknown = failure(await dispatch({ jsonrpc: '2.0', id: 14, method: 'resources/read', params: { uri: 'https://mdfromx.com/nope.txt' } }))
    expect(unknown.code).toBe(MCP_RESOURCE_NOT_FOUND)
    expect((unknown.data as { available?: unknown }).available).toBeDefined()
  })

  test('an unreachable document fails loudly instead of returning empty content', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => ({ ok: false, status: 503, text: async () => '' })))
    const error = failure(await dispatch({ jsonrpc: '2.0', id: 15, method: 'resources/read', params: { uri: 'https://mdfromx.com/openapi.json' } }))
    expect(error.code).toBe(-32603)
    vi.unstubAllGlobals()
  })
})

describe('discovery documents', () => {
  test('the registry manifest matches the published ServerDetail constraints', () => {
    const manifest = registryManifest()
    expect(manifest.name).toBe(MCP_SERVER_NAME)
    expect(String(manifest.name)).toMatch(/^[a-zA-Z0-9.-]+\/[a-zA-Z0-9._-]+$/)
    expect(String(manifest.description).length).toBeLessThanOrEqual(100)
    expect(String(manifest.title).length).toBeLessThanOrEqual(100)
    expect(manifest.remotes).toEqual([{ type: 'streamable-http', url: 'https://mdfromx.com/mcp' }])
    expect(manifest.repository).toEqual({ source: 'github', url: 'https://github.com/pc-style/x-md' })
  })

  test('the static copies Vercel serves cannot drift from the generated ones', () => {
    // Vercel checks the filesystem before it applies a rewrite, so the files in
    // public/ are what agents actually fetch. Regenerate them when either
    // document changes.
    expect(JSON.parse(readFileSync('public/server.json', 'utf8'))).toEqual(registryManifest())
    expect(JSON.parse(readFileSync('public/.well-known/mcp/server-card.json', 'utf8'))).toEqual(serverCard())
  })

  test('the server card carries the branding a registry listing renders', () => {
    const card = serverCard()
    expect(card.title).toBe('x.md')
    expect(String(card.description).length).toBeGreaterThan(20)
    expect(card.icons).toEqual([{ src: 'https://mdfromx.com/logo.svg', mimeType: 'image/svg+xml', sizes: ['any'] }])
    expect(card.serverUrl).toBe('https://mdfromx.com/mcp')
    expect(card.transport).toBe('streamable-http')
    expect((card.tools as Array<{ name: string }>).map((tool) => tool.name)).toEqual(MCP_TOOLS.map((tool) => tool.name))
    expect(JSON.parse(JSON.stringify(card))).toEqual(card)
  })

  test('self-links follow the domain the client connected to', async () => {
    const site = 'https://mdfromx.com'
    const card = serverCard(site)
    expect(card.serverUrl).toBe(`${site}/mcp`)
    expect(card.websiteUrl).toBe(`${site}/`)
    expect(card.documentationUrl).toBe(`${site}/docs/mcp`)
    expect(card.icons).toEqual([{ src: `${site}/logo.svg`, mimeType: 'image/svg+xml', sizes: ['any'] }])
    expect((card.resources as Array<{ uri: string }>).every((resource) => resource.uri.startsWith(`${site}/`))).toBe(true)
    expect(registryManifest(site).remotes).toEqual([{ type: 'streamable-http', url: `${site}/mcp` }])

    const listed = ok(await dispatch({ jsonrpc: '2.0', id: 31, method: 'resources/list' }, { site })).resources as Array<{ uri: string }>
    expect(listed.map((resource) => resource.uri)).toContain(`${site}/llms.txt`)
    // A URI copied from the canonical card still resolves on the parallel domain.
    const read = ok(await dispatch({ jsonrpc: '2.0', id: 32, method: 'resources/read', params: { uri: 'https://mdfromx.com/mcp/server-card' } }, { site }))
    const contents = (read.contents as Array<{ uri: string; text: string }>)[0]
    expect(contents.uri).toBe('https://mdfromx.com/mcp/server-card')
    expect(JSON.parse(contents.text)).toEqual(serverCard(site))
    const init = ok(await dispatch({ jsonrpc: '2.0', id: 33, method: 'initialize', params: { protocolVersion: '2025-06-18' } }, { site }))
    expect((init.serverInfo as { websiteUrl: string }).websiteUrl).toBe(`${site}/`)
  })
})

interface Exchange {
  req: Record<string, unknown>
  res: Record<string, unknown> & { statusCode: number; getHeader(name: string): unknown }
  body(): string
}

function exchange(method: string, options: { accept?: string; body?: unknown; query?: Record<string, string>; headers?: Record<string, string> } = {}): Exchange {
  const req = new IncomingMessage(new Socket()) as never as Record<string, unknown>
  req.method = method
  req.query = options.query ?? {}
  req.headers = { accept: options.accept ?? '*/*', ...options.headers }
  req.body = options.body
  const chunks: string[] = []
  const res = new ServerResponse(req as never) as never as Exchange['res'] & Record<string, unknown>
  res.status = (code: number) => { res.statusCode = code; return res }
  res.send = (payload?: unknown) => { if (payload !== undefined) chunks.push(String(payload)); return res }
  res.json = (payload: unknown) => { chunks.push(JSON.stringify(payload)); return res }
  res.write = (chunk: unknown) => { chunks.push(String(chunk)); return true }
  res.end = () => res
  return { req, res, body: () => chunks.join('') }
}

async function call(method: string, options?: Parameters<typeof exchange>[1]) {
  const held = exchange(method, options)
  await (handler as unknown as (req: unknown, res: unknown) => Promise<unknown>)(held.req, held.res)
  return held
}

describe('the HTTP transport', () => {
  test('reports only registered tool outcomes without client text or shared sessions', async () => {
    const sent: any[] = []
    vi.stubEnv('VERCEL_ENV', 'production')
    vi.stubEnv('POSTHOG_PROJECT_TOKEN', 'phc_test')
    vi.stubEnv('POSTHOG_HOST', 'https://eu.i.posthog.com')
    vi.stubGlobal('fetch', async (url: string, init: RequestInit) => {
      if (url === 'https://eu.i.posthog.com/batch/') sent.push(...JSON.parse(String(init.body)).batch)
      return new Response('{}')
    })
    try {
      browseMock.mockResolvedValueOnce(profileResult).mockRejectedValueOnce(new ConvertError(503, 'private-error', 'upstream_error'))
        .mockRejectedValueOnce(new ConvertError(429, 'private-quota', 'rate_limited', 30, 'search-ip'))
      for (const [name, args] of [
        ['x_md_get_profile', { handle: 'privateuser' }], ['x_md_get_profile', { handle: 'privateuser' }],
        ['x_md_get_profile', {}], ['private-tool', {}], ['x_md_search_posts', { q: 'private-query' }],
      ]) {
        const held = await call('POST', { accept: 'application/json', body: {
          jsonrpc: '2.0', id: 'private-id', method: 'tools/call', params: { name, arguments: args },
        } })
        if (name === 'x_md_search_posts') {
          expect(held.res.statusCode).toBe(200)
          expect(JSON.parse(held.body()).result.isError).toBe(true)
        }
        ;(held.res as unknown as ServerResponse).emit('finish')
      }
      const calls = sent.filter(e => e.event === '$mcp_tool_call')
      expect(calls.map(e => e.properties.$mcp_is_error)).toEqual([false, true, true, true])
      expect(calls.map(e => e.properties.$mcp_error_type)).toEqual([undefined, 'Error', 'validation', 'rate_limited'])
      expect(calls.map(e => e.properties.$mcp_tool_name)).toEqual([...Array(3).fill('x_md_get_profile'), 'x_md_search_posts'])
      expect(new Set(calls.map(e => e.distinct_id)).size).toBe(4)
      for (const event of calls) {
        expect(event.distinct_id).toMatch(/^ses_[\da-f]{8}-[\da-f]{4}-7[\da-f]{3}-[89ab][\da-f]{3}-[\da-f]{12}$/)
        expect(event.properties).not.toHaveProperty('$mcp_error_message')
        expect(event.properties).toMatchObject({ $session_id: event.distinct_id, $mcp_source: 'posthog_mcp_analytics',
          $mcp_server_version: MCP_SERVER_VERSION, $mcp_protocol_version: MCP_LATEST_LEGACY_PROTOCOL,
          $mcp_server_name: MCP_SERVER_NAME, $mcp_duration_ms: expect.any(Number), $process_person_profile: false })
      }
      expect(JSON.stringify(sent)).not.toMatch(/private|pcstyle53/)
    } finally {
      vi.unstubAllGlobals(); vi.unstubAllEnvs()
    }
  })

  test('GET answers with a JSON manifest rather than markdown', async () => {
    const held = await call('GET')
    expect(held.res.statusCode).toBe(200)
    expect(held.res.getHeader('Content-Type')).toBe('application/json; charset=utf-8')
    const manifest = JSON.parse(held.body())
    expect(manifest).toMatchObject({ name: MCP_SERVER_NAME, serverUrl: 'https://mdfromx.com/mcp', transport: 'streamable-http' })
    expect(manifest.protocolVersions).toContain(MCP_MODERN_PROTOCOL)
    expect(manifest.tools).toHaveLength(MCP_TOOLS.length)
    // Kept out of the CDN, which would otherwise replay it to an SSE GET.
    expect(held.res.getHeader('Vercel-CDN-Cache-Control')).toBe('no-store')
  })

  test('a client opening the optional SSE stream gets a parseable 405', async () => {
    const held = await call('GET', { accept: 'text/event-stream' })
    expect(held.res.statusCode).toBe(405)
    expect(held.res.getHeader('Content-Type')).toBe('application/json; charset=utf-8')
    expect(JSON.parse(held.body()).error.code).toBe(-32600)
    expect(held.res.getHeader('Allow')).toBe('POST, OPTIONS')
  })

  test('every rejected method still answers in JSON', async () => {
    for (const method of ['DELETE', 'PUT', 'PATCH']) {
      const held = await call(method)
      expect(held.res.statusCode, method).toBe(405)
      expect(() => JSON.parse(held.body()), method).not.toThrow()
    }
    const preflight = await call('OPTIONS')
    expect(preflight.res.statusCode).toBe(204)
    expect(preflight.res.getHeader('Allow')).toBe('GET, HEAD, OPTIONS, POST, DELETE')
    expect(preflight.res.getHeader('Access-Control-Allow-Origin')).toBe('*')
    const head = await call('HEAD')
    expect(head.res.statusCode).toBe(200)
    expect(head.body()).toBe('')
  })

  test('the server card is served as its own media type', async () => {
    const held = await call('GET', { query: { doc: 'server-card' } })
    expect(held.res.statusCode).toBe(200)
    expect(held.res.getHeader('Content-Type')).toBe('application/mcp-server-card+json; charset=utf-8')
    expect(JSON.parse(held.body())).toEqual(serverCard())
  })

  test('POST answers JSON-RPC as plain JSON or as one SSE frame', async () => {
    const json = await call('POST', { accept: 'application/json', body: { jsonrpc: '2.0', id: 1, method: 'tools/list' } })
    expect(json.res.statusCode).toBe(200)
    expect(json.res.getHeader('Content-Type')).toBe('application/json; charset=utf-8')
    expect(json.res.getHeader('Cache-Control')).toBe('no-store')
    expect(JSON.parse(json.body()).result.tools).toHaveLength(MCP_TOOLS.length)

    const stream = await call('POST', { accept: 'application/json, text/event-stream', body: { jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18' } } })
    expect(stream.res.getHeader('Content-Type')).toBe('text/event-stream; charset=utf-8')
    expect(stream.res.getHeader('X-Accel-Buffering')).toBe('no')
    expect(stream.body().startsWith('event: message\ndata: ')).toBe(true)
    expect(JSON.parse(stream.body().slice('event: message\ndata: '.length)).result.protocolVersion).toBe('2025-06-18')
  })

  test('the Accept header is parsed, not substring-matched, before SSE is chosen', async () => {
    const message = { jsonrpc: '2.0', id: 1, method: 'tools/list' }

    // q=0 is a rejection: a client that cannot read SSE must not be sent it.
    const rejected = await call('POST', { accept: 'application/json, text/event-stream;q=0', body: message })
    expect(rejected.res.getHeader('Content-Type')).toBe('application/json; charset=utf-8')
    expect(JSON.parse(rejected.body()).result.tools).toHaveLength(MCP_TOOLS.length)

    // Media types are case-insensitive (RFC 9110 8.3.1).
    const cased = await call('POST', { accept: 'Application/JSON, Text/Event-Stream', body: message })
    expect(cased.res.getHeader('Content-Type')).toBe('text/event-stream; charset=utf-8')

    // A wildcard names no stream, so a browser or curl still gets JSON.
    const wildcard = await call('POST', { accept: '*/*', body: message })
    expect(wildcard.res.getHeader('Content-Type')).toBe('application/json; charset=utf-8')

    // The same parse gates the GET that would open a standalone stream.
    const get = await call('GET', { accept: 'application/json, text/event-stream;q=0' })
    expect(get.res.statusCode).toBe(200)
    expect(get.res.getHeader('Content-Type')).toBe('application/json; charset=utf-8')
  })

  test('a notification is accepted with no body', async () => {
    const held = await call('POST', { accept: 'application/json', body: { jsonrpc: '2.0', method: 'notifications/initialized' } })
    expect(held.res.statusCode).toBe(202)
    expect(held.body()).toBe('')
  })

  test('unparseable and malformed messages get the right JSON-RPC codes', async () => {
    const parse = await call('POST', { accept: 'application/json', body: 'not json' })
    expect(parse.res.statusCode).toBe(400)
    expect(JSON.parse(parse.body())).toEqual({
      jsonrpc: '2.0', id: null,
      error: {
        code: -32700, message: 'Parse error: Invalid JSON',
        data: expect.objectContaining({
          code: 'invalid_body', status: 400,
          instance: 'https://mdfromx.com/mcp',
          resolution: 'Send a well-formed JSON object, or omit the body entirely.',
        }),
      },
    })

    // Vercel parses application/json lazily, so reading body can throw before
    // our parser receives a value.
    const lazy = exchange('POST', { accept: 'application/json', headers: { 'content-type': 'application/json' } })
    Object.defineProperty(lazy.req, 'body', {
      get() { throw Object.assign(new Error('Invalid JSON'), { statusCode: 400 }) },
    })
    await (handler as unknown as (req: unknown, res: unknown) => Promise<unknown>)(lazy.req, lazy.res)
    expect(lazy.res.statusCode).toBe(400)
    expect(lazy.res.getHeader('Content-Type')).toBe('application/json; charset=utf-8')
    expect(JSON.parse(lazy.body())).toEqual(JSON.parse(parse.body()))

    for (const body of [[{ jsonrpc: '2.0', id: 1, method: 'ping' }], { method: 'ping' }, { jsonrpc: '1.0', method: 'ping' }]) {
      const held = await call('POST', { accept: 'application/json', body })
      expect(held.res.statusCode).toBe(400)
      expect(JSON.parse(held.body()).error.code).toBe(-32600)
    }
  })

  test('unexpected body getter failures still reach error tracking', async () => {
    const error = Object.assign(new Error('Body storage unavailable'), { statusCode: 500 })
    const held = exchange('POST')
    Object.defineProperty(held.req, 'body', { get() { throw error } })
    await expect((handler as unknown as (req: unknown, res: unknown) => Promise<unknown>)(held.req, held.res))
      .rejects.toBe(error)
    expect(held.body()).toBe('')
  })

  test('the protocol version header is validated and echoed', async () => {
    const rejected = await call('POST', { accept: 'application/json', headers: { 'mcp-protocol-version': '1999-01-01' }, body: { jsonrpc: '2.0', id: 1, method: 'ping' } })
    expect(rejected.res.statusCode).toBe(400)
    expect(JSON.parse(rejected.body()).error.data.supported).toContain(MCP_MODERN_PROTOCOL)

    const accepted = await call('POST', { accept: 'application/json', headers: { 'mcp-protocol-version': '2025-06-18' }, body: { jsonrpc: '2.0', id: 1, method: 'ping' } })
    expect(accepted.res.statusCode).toBe(200)
    expect(accepted.res.getHeader('MCP-Protocol-Version')).toBe('2025-06-18')
  })

  test('a session id sent by an older client is ignored, never echoed', async () => {
    const held = await call('POST', { accept: 'application/json', headers: { 'mcp-session-id': 'junk' }, body: { jsonrpc: '2.0', id: 1, method: 'ping' } })
    expect(held.res.statusCode).toBe(200)
    expect(held.res.getHeader('Mcp-Session-Id')).toBeUndefined()
  })
})

describe('the 2026-07-28 stateless era', () => {
  const META = 'io.modelcontextprotocol/'
  const modernParams = { _meta: { [`${META}protocolVersion`]: MCP_MODERN_PROTOCOL } }

  test('server/discover is implemented, as the revision requires', async () => {
    const result = ok(await dispatch({ jsonrpc: '2.0', id: 1, method: 'server/discover', params: modernParams }, { era: 'modern' }))
    expect(result.supportedVersions).toContain(MCP_MODERN_PROTOCOL)
    expect(result.supportedVersions).toContain(MCP_LATEST_LEGACY_PROTOCOL)
    expect(result.capabilities).toEqual({ tools: { listChanged: false }, resources: { listChanged: false } })
    expect(typeof result.instructions).toBe('string')
  })

  test('the protocol version is read from per-request _meta', () => {
    expect(requestedProtocol(modernParams)).toBe(MCP_MODERN_PROTOCOL)
    expect(requestedProtocol({ _meta: {} })).toBeUndefined()
    expect(requestedProtocol({})).toBeUndefined()
    expect(requestedProtocol(undefined)).toBeUndefined()
    expect(isModernProtocol(MCP_MODERN_PROTOCOL)).toBe(true)
    expect(isModernProtocol(MCP_LATEST_LEGACY_PROTOCOL)).toBe(false)
    expect(isModernProtocol(undefined)).toBe(false)
  })

  test('a modern result carries resultType and the server identity', async () => {
    const raw = await dispatch({ jsonrpc: '2.0', id: 2, method: 'tools/list', params: modernParams })
    const result = ok(finalizeResult(raw, 'tools/list', true))
    expect(result.resultType).toBe('complete')
    expect((result._meta as Record<string, unknown>)[`${META}serverInfo`]).toMatchObject({ name: MCP_SERVER_NAME })
    expect(Array.isArray(result.tools)).toBe(true)
  })

  test('every cacheable operation carries a non-negative ttl and a scope', async () => {
    for (const method of ['server/discover', 'tools/list', 'resources/list', 'resources/templates/list']) {
      const result = ok(finalizeResult(await dispatch({ jsonrpc: '2.0', id: 3, method, params: modernParams }, { era: 'modern' }), method, true))
      expect(typeof result.ttlMs).toBe('number')
      expect(result.ttlMs as number).toBeGreaterThanOrEqual(0)
      expect(result.cacheScope).toBe('public')
    }
  })

  test('tools/call is not cacheable, so it gets no freshness hint', async () => {
    const result = { result: { content: [] } }
    const stamped = ok(finalizeResult(result, 'tools/call', true))
    expect(stamped.resultType).toBe('complete')
    expect(stamped.ttlMs).toBeUndefined()
    expect(stamped.cacheScope).toBeUndefined()
  })

  test('a legacy result is left exactly as its own revision defines it', async () => {
    const raw = await dispatch({ jsonrpc: '2.0', id: 4, method: 'tools/list' })
    const result = ok(finalizeResult(raw, 'tools/list', false))
    expect(result.resultType).toBeUndefined()
    expect(result.ttlMs).toBeUndefined()
    expect(result._meta).toBeUndefined()
  })

  test('an error is never stamped as a complete result', async () => {
    const failed = await dispatch({ jsonrpc: '2.0', id: 5, method: 'nope', params: modernParams })
    expect(finalizeResult(failed, 'nope', true)).toEqual(failed)
    expect(finalizeResult(null, 'notifications/x', true)).toBeNull()
  })
})

describe('the 2026-07-28 routing headers', () => {
  const META = 'io.modelcontextprotocol/'
  const modernParams = { _meta: { [`${META}protocolVersion`]: MCP_MODERN_PROTOCOL } }
  const listMessage = { jsonrpc: '2.0', id: 1, method: 'tools/list', params: modernParams }
  const ok = { protocolVersion: MCP_MODERN_PROTOCOL, method: 'tools/list' }

  test('a conforming request passes', () => {
    expect(validateModernHeaders(ok, listMessage)).toBeNull()
  })

  test('the three required headers are required', () => {
    expect(validateModernHeaders({ method: 'tools/list' }, listMessage)?.code).toBe(-32020)
    expect(validateModernHeaders({ protocolVersion: MCP_MODERN_PROTOCOL }, listMessage)?.code).toBe(-32020)
    const call = { jsonrpc: '2.0', id: 2, method: 'tools/call', params: { ...modernParams, name: 'x_md_get_post' } }
    expect(validateModernHeaders({ protocolVersion: MCP_MODERN_PROTOCOL, method: 'tools/call' }, call)?.code).toBe(-32020)
  })

  test('a header that disagrees with the body is rejected, not obeyed', () => {
    // The whole point of the mirrored headers is that a gateway may route on
    // them, so the server must refuse when they disagree with what it would run.
    const spoofed = validateModernHeaders({ protocolVersion: MCP_MODERN_PROTOCOL, method: 'tools/list' }, {
      jsonrpc: '2.0', id: 3, method: 'tools/call', params: { ...modernParams, name: 'x_md_get_post' },
    })
    expect(spoofed?.code).toBe(-32020)
    expect(spoofed?.message).toContain('does not match body value')
  })

  test('Mcp-Name mirrors params.name for tools/call and params.uri for resources/read', () => {
    const call = { jsonrpc: '2.0', id: 4, method: 'tools/call', params: { ...modernParams, name: 'x_md_get_post' } }
    expect(validateModernHeaders({ protocolVersion: MCP_MODERN_PROTOCOL, method: 'tools/call', name: 'x_md_get_post' }, call)).toBeNull()
    expect(validateModernHeaders({ protocolVersion: MCP_MODERN_PROTOCOL, method: 'tools/call', name: 'other' }, call)?.code).toBe(-32020)

    const uri = 'https://mdfromx.com/llms.txt'
    const read = { jsonrpc: '2.0', id: 5, method: 'resources/read', params: { ...modernParams, uri } }
    expect(validateModernHeaders({ protocolVersion: MCP_MODERN_PROTOCOL, method: 'resources/read', name: uri }, read)).toBeNull()
  })

  test('an encoded Mcp-Name is decoded before it is compared', () => {
    const value = 'Hello, 世界'
    const encoded = `=?base64?${Buffer.from(value, 'utf8').toString('base64')}?=`
    expect(decodeHeaderValue(encoded)).toBe(value)
    expect(decodeHeaderValue('plain-name')).toBe('plain-name')
    const call = { jsonrpc: '2.0', id: 6, method: 'tools/call', params: { ...modernParams, name: value } }
    expect(validateModernHeaders({ protocolVersion: MCP_MODERN_PROTOCOL, method: 'tools/call', name: encoded }, call)).toBeNull()
  })

  test('a method with no named parameter needs no Mcp-Name', () => {
    expect(validateModernHeaders({ protocolVersion: MCP_MODERN_PROTOCOL, method: 'server/discover' }, {
      jsonrpc: '2.0', id: 7, method: 'server/discover', params: modernParams,
    })).toBeNull()
  })
})

describe('methods that exist in only one protocol era', () => {
  const META = 'io.modelcontextprotocol/'
  const modernParams = { _meta: { [`${META}protocolVersion`]: MCP_MODERN_PROTOCOL } }

  test('server/discover is modern-only', async () => {
    expect(ok(await dispatch({ jsonrpc: '2.0', id: 1, method: 'server/discover', params: modernParams }, { era: 'modern' })).supportedVersions).toBeDefined()
    expect(failure(await dispatch({ jsonrpc: '2.0', id: 2, method: 'server/discover' }, { era: 'legacy' })).code).toBe(-32601)
  })

  test('initialize and ping were removed in the modern era', async () => {
    for (const method of ['initialize', 'ping']) {
      expect(ok(await dispatch({ jsonrpc: '2.0', id: 3, method }, { era: 'legacy' }))).toBeDefined()
      expect(failure(await dispatch({ jsonrpc: '2.0', id: 4, method, params: modernParams }, { era: 'modern' })).code).toBe(-32601)
    }
  })

  test('the shared methods work in both eras', async () => {
    for (const era of ['modern', 'legacy'] as const) {
      expect(ok(await dispatch({ jsonrpc: '2.0', id: 5, method: 'tools/list', params: modernParams }, { era })).tools).toBeDefined()
      expect(ok(await dispatch({ jsonrpc: '2.0', id: 6, method: 'resources/list', params: modernParams }, { era })).resources).toBeDefined()
    }
  })

  test('a direct dispatch with no era keeps the handshake surface', async () => {
    expect(ok(await dispatch({ jsonrpc: '2.0', id: 7, method: 'ping' }))).toEqual({})
  })
})

describe('audit regressions (envelope, metadata, origin, resources, caching)', () => {
  const META = 'io.modelcontextprotocol/'
  const fullMeta = { _meta: { [`${META}protocolVersion`]: MCP_MODERN_PROTOCOL, [`${META}clientCapabilities`]: {} } }
  const modern = (method: string) => ({ 'mcp-protocol-version': MCP_MODERN_PROTOCOL, 'mcp-method': method })
  const post = (body: unknown, headers: Record<string, string> = {}, accept = 'application/json') => call('POST', { accept, body, headers })

  test('modern transport errors keep the request id', async () => {
    const unknown = await post({ jsonrpc: '2.0', id: 42, method: 'audit/unknown', params: fullMeta }, modern('audit/unknown'))
    expect(unknown.res.statusCode).toBe(404)
    expect(JSON.parse(unknown.body())).toMatchObject({ id: 42, error: { code: -32601 } })
    const mismatch = await post({ jsonrpc: '2.0', id: 'req-43', method: 'tools/list', params: fullMeta }, modern('resources/list'))
    expect(mismatch.res.statusCode).toBe(400)
    expect(JSON.parse(mismatch.body())).toMatchObject({ id: 'req-43', error: { code: -32020 } })
  })

  test('a modern request missing required _meta is 400 / -32602', async () => {
    const bare = await post({ jsonrpc: '2.0', id: 3, method: 'resources/templates/list' }, modern('resources/templates/list'))
    expect(bare.res.statusCode).toBe(400)
    expect(JSON.parse(bare.body())).toMatchObject({ id: 3, error: { code: -32602 } })
    const noCaps = await post(
      { jsonrpc: '2.0', id: 4, method: 'resources/templates/list', params: { _meta: { [`${META}protocolVersion`]: MCP_MODERN_PROTOCOL } } },
      modern('resources/templates/list'),
    )
    expect(noCaps.res.statusCode).toBe(400)
    expect(JSON.parse(noCaps.body()).error.data.missing).toEqual([`${META}clientCapabilities`])
    const complete = await post({ jsonrpc: '2.0', id: 5, method: 'resources/templates/list', params: fullMeta }, modern('resources/templates/list'))
    expect(complete.res.statusCode).toBe(200)
    expect(JSON.parse(complete.body()).result.resultType).toBe('complete')
  })

  test('2025-03-26 is not offered, since it would oblige batch support', async () => {
    const held = await post({ jsonrpc: '2.0', id: 1, method: 'ping' }, { 'mcp-protocol-version': '2025-03-26' })
    expect(held.res.statusCode).toBe(400)
    expect(JSON.parse(held.body()).error.code).toBe(-32022)
    expect((serverCard().remotes as Array<{ supportedProtocolVersions: string[] }>)[0]!.supportedProtocolVersions).not.toContain('2025-03-26')
  })

  test('the envelope is validated and requests are told from notifications by id', async () => {
    const objectId = await post({ jsonrpc: '2.0', id: { bad: true }, method: 'ping' })
    expect(objectId.res.statusCode).toBe(400)
    expect(JSON.parse(objectId.body())).toMatchObject({ id: null, error: { code: -32600 } })
    const nullId = await post({ jsonrpc: '2.0', id: null, method: 'ping' })
    expect(nullId.res.statusCode).toBe(400)

    const noIdPing = await post({ jsonrpc: '2.0', method: 'ping' })
    expect(noIdPing.res.statusCode).toBe(202)
    expect(noIdPing.body()).toBe('')

    const idNotification = await post({ jsonrpc: '2.0', id: 7, method: 'notifications/initialized' })
    expect(idNotification.res.statusCode).toBe(200)
    expect(JSON.parse(idNotification.body())).toMatchObject({ id: 7, error: { code: -32601 } })
  })

  test('an Origin that is not an origin is refused; real origins still pass CORS', async () => {
    const bad = await post({ jsonrpc: '2.0', id: 32, method: 'ping' }, { origin: 'not-an-origin' })
    expect(bad.res.statusCode).toBe(403)
    expect(JSON.parse(bad.body()).error.code).toBe(-32600)
    for (const origin of ['https://example.com', 'http://localhost:3000', 'null']) {
      const good = await post({ jsonrpc: '2.0', id: 33, method: 'ping' }, { origin })
      expect(good.res.statusCode, origin).toBe(200)
      expect(good.res.getHeader('Access-Control-Allow-Origin')).toBe('*')
    }
    for (const origin of ['https://example.com/path', 'https://example.com\\path', 'https://user@example.com']) {
      expect((await post({ jsonrpc: '2.0', id: 34, method: 'ping' }, { origin })).res.statusCode, origin).toBe(403)
    }
  })

  test('string lengths count code points, as JSON Schema does', () => {
    const search = MCP_TOOLS.find((tool) => tool.name === 'x_md_search_posts')!
    expect(validateArguments(search, { q: '😀'.repeat(251) })).toBeUndefined()
    expect(validateArguments(search, { q: '😀'.repeat(501) })).toMatch(/at most 500/)
  })

  test('resources/read fetches from the trusted origin, never the Host header, and refuses redirects', async () => {
    const fetchMock = vi.fn(async () => ({ ok: true, status: 200, text: async () => '{}' }))
    vi.stubGlobal('fetch', fetchMock)
    try {
      const forged = await post(
        { jsonrpc: '2.0', id: 2, method: 'resources/read', params: { uri: 'http://127.0.0.1:6391/openapi.json' } },
        { host: '127.0.0.1:6391', 'x-forwarded-proto': 'http' },
      )
      expect(JSON.parse(forged.body()).result.contents[0].uri).toBe('http://127.0.0.1:6391/openapi.json')
      expect(fetchMock).toHaveBeenCalledWith('https://mdfromx.com/openapi.json', expect.objectContaining({ redirect: 'error' }))

      // The local dev adapter lends its listening origin, so its advertised http:// URIs are readable.
      const local = exchange('POST', { accept: 'application/json', body: { jsonrpc: '2.0', id: 3, method: 'resources/read', params: { uri: 'http://localhost:5173/index.md' } }, headers: { host: 'localhost:5173' } })
      local.req.protocol = 'http'
      local.req.documentOrigin = 'http://127.0.0.1:5173'
      await (handler as unknown as (req: unknown, res: unknown) => Promise<unknown>)(local.req, local.res)
      expect(JSON.parse(local.body()).result.contents[0].uri).toBe('http://localhost:5173/index.md')
      expect(fetchMock).toHaveBeenLastCalledWith('http://127.0.0.1:5173/index.md', expect.objectContaining({ redirect: 'error' }))
    } finally {
      vi.unstubAllGlobals()
    }
  })

  test('a keyed response keeps private, no-store over JSON and SSE', async () => {
    const { secret } = await createApiKey('mcp-cache', 10)
    const headers = { authorization: `Bearer ${secret}` }
    const json = await post({ jsonrpc: '2.0', id: 1, method: 'tools/list' }, headers)
    expect(json.res.getHeader('X-Api-Key-Status')).toBe('valid')
    expect(json.res.getHeader('Cache-Control')).toBe('private, no-store')
    const sse = await post({ jsonrpc: '2.0', id: 1, method: 'tools/list' }, headers, 'application/json, text/event-stream')
    expect(sse.res.getHeader('Content-Type')).toBe('text/event-stream; charset=utf-8')
    expect(sse.res.getHeader('Cache-Control')).toBe('private, no-store, no-transform')
    const anonymous = await post({ jsonrpc: '2.0', id: 1, method: 'tools/list' }, {}, 'application/json, text/event-stream')
    expect(anonymous.res.getHeader('Cache-Control')).toBe('no-store, no-transform')
  })
})
