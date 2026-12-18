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
response. Worker events use `origin_backend: cloudflare`. Cache hits carry
`edge_hit: true` and use the cached status, source and `X-Conversion-Degraded`
header so incomplete primary-source posts do not count as full conversions.
On a miss, the in-process origin emits its own conversion event; the edge does
not emit one.

### Legacy cache entries

Pre-release entries in `xmd-production-v1` lack `X-Conversion-Degraded`.
An incomplete FxTwitter result can therefore count as `full` for up to
one hour after rollout with the default TTL (3600 seconds from the last
legacy cache write). The edge uses the origin's `s-maxage` as the entry's
`max-age`, so a `CACHE_TTL_SECONDS` override changes that window.
`CACHE_PERSIST=0` disables disk caching, not this edge cache. Bumping the
production cache version at rollout avoids reusing legacy entries, at the
cost of cold misses.

## Account recovery (owner only)

Check `held` on authenticated `GET /api/admin/pool` before trusting session
counts. Production starts closed even on an empty Redis database. Preview and
staging cannot use the shared accounts. Independent standby reads still work.
Each dispatch records a ticket before contacting the provider. If a completion
write is lost, the next admission or health check after 20 seconds closes the
pool. A hold blocks new admissions. Requests admitted before the hold can
still start or finish. The production Worker checks every five minutes and
retries undelivered suspension and unconfirmed-ticket alerts only.

A direct search 429 does not establish whether the limit is session-specific.
Both backends pause direct search for 60 seconds rather than immediately
retrying on another account. The affected session cools for 15 minutes.
This temporary pause leaves profile reads available.

1. Confirm the provider has restored access. Keep suspended credentials out of
   service. Review the private Worker's startup quarantine and verify that no
   direct caller can bypass shared admission. Verify both production backends
   use the same Redis database. Never copy production credentials to staging.
2. After operator approval, deploy the reviewed Worker and session configuration
   while the shared hold remains in place. Leave individual suspension markers
   intact. They follow credentials, not display names.
3. Drain in-flight requests and background reports on both backends while held.
   Approval clears the account hold only. Source cooldowns, including late
   failure reports, still apply even when `held` is false. Let them expire
   before verifying access. In one Redis transaction, delete
   `xmd:account-pool:v1:outstanding` and set `xmd:account-pool:v1:hold` to
   `reviewed`. Verify `held: false` and a single authorized read. To stop
   dispatch again, set the value to `suspended`. Do not roll back to a build
   without the guard while suspended credentials remain configured.

## Deploying (owner only)

1. Run `bun install --frozen-lockfile`, `bun run test` and `bun run build` at
   the repo root. Wrangler's build hook bundles `origin.ts` with `origin.toml`
   into `workers/mirror/dist/origin.js` before packaging the edge entry point.
   The default target is staging. Production requires `--env production`.
2. Check the Cloudflare account, existing Cloudflare for SaaS routes in
   `pcstyle.dev`, `ASSETS` routing settings, and `FX` service binding. Both Worker
   environments bind `FX` to the `production` environment of `xmd-fx`. Carry over
   the existing Worker secrets for each environment separately:
   `FIRECRAWL_API_KEY`, `KV_REST_API_TOKEN`, `KV_REST_API_URL`, `X_MD_ADMIN_TOKEN`,
   and `X_SEARCH_SESSIONS_JSON`. Production also needs `POSTHOG_PROJECT_TOKEN`
   for the same project as origin. Do not put secrets in the repo or deploy logs.
3. From the repo root, use `bunx wrangler@4.173.1 deploy -c workers/mirror/wrangler.toml --dry-run` to
   check packaging, then remove `--dry-run` for an approved staging deployment on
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
5. With the public `VITE_POSTHOG_KEY` available, run `bun run build:worker:production`
   and repeat the dry run with `--env production`. Review [rollback.md](rollback.md)
   and verify the existing routes separately. After approval, run
   `bun run deploy:worker:production` from the repo root to deploy `x-md-production`.
   Verify the same MISS/HIT sequence on a production
   route and check the PostHog event stream before relying on the daily success
   rate. No Worker deployment is needed to run the Vitest tests.
