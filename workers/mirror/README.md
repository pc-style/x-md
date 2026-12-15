# mdfromx.com edge Worker

`index.ts` reconstructs the edge entry point from `x-md-production` version
`cd4a9cc2-ccdd-46fa-a615-9ae53f30d5df`. [deployed/index.js](deployed/index.js)
is the byte-for-byte deployed entry point, not a build input. Its source map was
not available. The reconstruction uses the repo middleware, route table, and
asset helpers; it retains the original cache keys, eligibility, headers, TTLs,
and in-process call to the separate `dist/origin.js` module.

Only a cached Markdown response routed to `/api/convert` emits
`markdown_conversion_completed` at the edge, after a lookup but before any
origin dispatch. Delivery runs in `ctx.waitUntil` and cannot delay the
response. The event uses the cached status and source and keeps PR #199's
`origin_backend: vercel` dimension for compatibility with the origin event.
On a miss, the in-process origin emits its own conversion event; the edge does
not emit one.

The edge uses PR #199's source-based classification. On current `main`,
PR #200 can also mark incomplete FxTwitter conversions as degraded. The origin
does not expose that flag in cached response headers, so such edge hits still
count as full until the origin provides that metadata.

## Deploying (owner only)

1. From current `main` including PR #199, run `bun run build` at the repo root to
   produce the static assets in `dist/`. Build the separate Worker origin
   bundle and place it at `workers/mirror/dist/origin.js`. **There is no
   checked-in script for this bundle** and the site build does not create it.
   Use the existing Cloudflare origin build/adapter (or recover it before
   deploying). The bundle must export a default Worker handler with
   `fetch(request)` and a named `digestOf` export, and must run the current
   `api/convert.ts` and its finish-time telemetry inside the Worker. The deployed
   origin bundle predates PR #199; reusing it would leave cache misses out of
   the success rate.
2. Check the Cloudflare account, existing Cloudflare for SaaS routes in
   `pcstyle.dev`, `ASSETS` routing settings, and `FX` service binding. Carry over
   the existing Worker secrets listed in [wrangler.toml](wrangler.toml):
   `FIRECRAWL_API_KEY`, `KV_REST_API_TOKEN`, `KV_REST_API_URL`, `X_MD_ADMIN_TOKEN`,
   and `X_SEARCH_SESSIONS_JSON`. Production also needs `POSTHOG_PROJECT_TOKEN`
   for the same project as origin. Do not put secrets in the repo or deploy logs.
3. From this directory, use `bunx wrangler@4 deploy --dry-run --env mirror` to
   check packaging, then `bunx wrangler@4 deploy --env mirror` to stage on
   `x-md-mirror`. Request the same public Markdown status twice with an identical
   `Accept` header, allowing the background cache write to finish between the
   requests. Check that the second response is an `X-Xmd-Edge: HIT` and the
   body and headers are unchanged. Staging deliberately has no
   `VERCEL_ENV=production` binding and sends no analytics.
4. Before promoting, verify a HIT event in an isolated PostHog project using the
   staged code under local Wrangler with production bindings (set
   `VERCEL_ENV=production`, use the test project's host and key, and use
   `mdfromx.com` as the request hostname **only against the local server**).
   Check that the HIT adds one event with `cache=hit` and that the edge does not
   add an event for the MISS. Do not point staging or this local smoke test at
   the production PostHog project.
5. After approval, run `bunx wrangler@4 deploy` without an environment to
   deploy `x-md-production`. Verify the same MISS/HIT sequence on a production
   route and check the PostHog event stream before relying on the daily success
   rate. No Worker deployment is needed to run the Vitest tests.
