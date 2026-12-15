# Returning traffic to Vercel

Keep `mdfromx.com` and `fast.mdfromx.com` assigned to Vercel. The `workers.dev` mirror and both SaaS staging hosts use isolated data. Never send production traffic to them.

## Cloudflare for SaaS with Vercel DNS

The DNS target `xmd-edge.pcstyle.dev` and the SaaS fallback `xmd-vercel.pcstyle.dev` serve different purposes. The first brings traffic into Cloudflare. The second is a proxied CNAME to Vercel's assigned origin. Cloudflare keeps the original Host and TLS server name when forwarding to this default fallback. Never change the fallback back to `100::`.

Before changing production DNS, require approval and confirm the production certificates, strict origin TLS, cache bypass and current Vercel deployment. Test each hostname against Cloudflare IPs with `curl --resolve` before switching DNS. With the script unassigned, check Vercel IDs, client IP handling, authenticated requests and streaming. With the script assigned, check the same requests for `X-Xmd-Backend: cloudflare` and no mirror marker. Do not use a custom origin override: it changes TLS SNI.

Record the live DNS answers and Vercel record IDs immediately before switching. The December 15 baseline was an apex ALIAS to `993491669210cff0.vercel-dns-017.com` and a wildcard ALIAS to `cname.vercel-dns-016.com`. `fast` inherited the wildcard. Recursive resolvers returned TTLs up to 1,800 seconds despite 60 seconds in the Vercel API.

Before adding validation records under `fast`, create an explicit `fast` ALIAS to the current Vercel wildcard target and verify both authorities. A child TXT record can suppress wildcard synthesis for its parent. Update the explicit record in place for cutover and rollback. Never delete a working record to make room for its replacement. Keep Vercel's system-managed apex and wildcard records; use a manual override for the apex.

On an authorized rollback, use `CLOUDFLARE_ZONE_ID` for **pcstyle.dev** and a token with zone, DNS and custom hostname read and Workers Routes edit. Run only for affected hosts, first without `--apply` to verify the route and fallback:

```sh
node workers/mirror/rollback-saas.mjs fast.mdfromx.com
node workers/mirror/rollback-saas.mjs fast.mdfromx.com --apply
node workers/mirror/rollback-saas.mjs mdfromx.com
node workers/mirror/rollback-saas.mjs mdfromx.com --apply
```

With the connected Cloudflare API instead, PUT the exact existing route pattern without `script` at `/zones/{zone_id}/workers/routes/{route_id}` after the same checks. Confirm the pattern remains and the script is absent. This leaves DNS and TLS intact and routes cached clients to Vercel. Never disable all Workers on the zone.

Confirm sustained Vercel responses, then update only the affected manual ALIAS after verifying its ID and current target `xmd-edge.pcstyle.dev`. Restore the original target listed above for that host. Leave the system records, wildcard, certificates, Worker routes and shared Redis intact. Probe both paths until old DNS answers have expired and Vercel consistently serves both hosts. Never replay writes.

The December 15 SaaS drill used the protected static Vercel preview on `xmd-stage-alias.mdfromx.com`. All 30 authorized reads matched the direct fixture; anonymous requests still received the expected SSO redirect. Across 241 transition probes the last mirror response came 38.4 seconds after the API acknowledged failover, followed by 60 consecutive preview responses. This measures route propagation, not production authentication or streaming.

## Historical test: proxied Vercel origin only

### Before approving traffic

1. Record the active Vercel deployment, all affected hostnames, Vercel's current origin addresses, and the Cloudflare route IDs and patterns. Verify that no other matching Worker will intercept requests after route removal. Keep the deployment that uses the rotated Redis credential. Older deployments may no longer authenticate.
2. Verify the production Worker and Vercel use the same authoritative store, keys and revocation state. Never restore the mirror snapshot over live writes. Check both TLS certificates, use Full (strict), and bypass proxy caching for API and authenticated requests. Verify Vercel receives the right client IP for quotas.
3. Run the direct-origin rehearsal below. Separately rehearse attaching and removing the equivalent route on an approved test hostname with continuous probes. Confirm traffic reaches Vercel through Cloudflare after removal. Record propagation time and errors. Do not proceed without this test and explicit cutover approval.

### Direct-origin rehearsal

Run from the repository root with `X_MD_ADMIN_TOKEN` and `MONID_MDFROMX_API_KEY` supplied through the environment. Pass the verified Vercel IPv4 addresses, not the Cloudflare proxy addresses. The December 15 rehearsal used:

```sh
node workers/mirror/rehearse-rollback.mjs 216.150.1.65 216.150.16.193
```

The script switches only its own requests from Vercel to the public production Worker and back to each Vercel address. It keeps the production hostname and verifies TLS on the direct connections. It checks Markdown, valid and invalid credentials, and key configuration. Valid requests can consume quota and update last-use timestamps. It does not measure route propagation.

### December 15 staging rehearsal

The temporary proxied hostname initially returned 525 during certificate issuance. Wait for both direct and proxied TLS checks before adding a route. The first test Worker also returned one 502 because it rejected a valid cold response. Serve valid misses even when they cannot be cached.

After that fix, 415 probes of one anonymous Markdown permalink matched Vercel across Seattle, Chicago and Frankfurt. Cloudflare acknowledged route removal at 12:15:52.200 UTC. Chicago first returned Vercel after 1.05 seconds, Frankfurt after 1.61 seconds and Seattle after 1.85 seconds. The next sequence of Vercel responses included 25, 25 and 60 consecutive successes respectively. During the earlier attempt Seattle still saw the Worker 36 seconds after removal. Keep both paths healthy and verify sustained recovery rather than treating the first Vercel hit as completion.

The temporary route, Worker and DNS record were removed. This rehearsal did not exercise the production hostname, writes, authenticated traffic through the proxy or a DNS failover.

### If the proxied-origin rollout fails (not SaaS)

Stop the rollout on auth failures, content loss, elevated errors or sustained p99 regression. With rollback authorized, remove only the recorded production Worker route in Cloudflare's zone under Workers Routes. Leave DNS, certificates, Vercel aliases and Redis alone. Do not redeploy or replay writes.

Probe `https://mdfromx.com` through normal DNS from each region. Confirm Vercel request IDs, no Worker marker, valid client and admin access, rejection of invalid keys, complete threads and recovering p99. Verify new writes and revocations still appear. If the proxy itself fails, route removal cannot bypass Cloudflare: use the separately approved DNS-only Vercel fallback and account for DNS caching. Keep the Worker off until the failure is understood.
