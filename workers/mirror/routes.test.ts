import { expect, test } from 'vitest'
import { apiRoute } from './routes.js'

test.each([
  ['/jack/status/20/photo/1/?id=9&handle=other&format=json', '/api/convert', { handle: 'jack', id: '20', format: 'json', via: 'route' }],
  ['/api/v1/posts/20/replies?resource=profile', '/api/browse', { id: '20', resource: 'replies', via: 'route' }],
  ['/api/v1/profiles/ada/posts', '/api/import', { handle: 'ada', via: 'route' }],
  ['/api/convert?via=route&id=20', '/api/convert', { id: '20' }],
  ['/mcp/server-card/', '/api/mcp', { doc: 'server-card' }],
  ['/api/unknown?path=other', '/api/notfound', { path: '/api/unknown' }],
  ['/docs/missing/?path=other', '/api/notfound', { path: '/docs/missing/' }],
  ['/a//b', '/api/notfound', { path: '/a//b' }],
] as const)('mirror resolves %s without query overrides', (path, handler, params) => {
  const target = apiRoute(new URL(path, 'https://mirror.example'))
  expect(target.pathname).toBe(handler)
  expect(Object.fromEntries(target.searchParams)).toEqual(params)
})
