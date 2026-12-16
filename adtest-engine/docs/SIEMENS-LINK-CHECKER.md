# Siemens Link Checker integration

Chase can run Siemens Link Checker Service as an independent, cached HTTP-health signal while
retaining its native redirect inspector as the source of hop-by-hop evidence. Siemens does not
replace Playwright browser probes, JavaScript-navigation detection, or mitmproxy HAR capture.

## Deploy the service

Deploy [siemens/link-checker-service](https://github.com/siemens/link-checker-service) as a
separate, private service. Use its official container/compose setup or build from its source.
Do not expose an unauthenticated arbitrary-URL fetch service to the public internet.

Configure its egress policy to deny loopback, private, link-local, metadata and internal service
ranges; configure domain blacklists, request-size limits, concurrency limits and a short timeout.
Enable its JWT validation or put it behind an authenticated private gateway. Use HTTPS between
Cloudflare and the service.

## Connect Cloudflare

Set the Worker environment variables/secrets:

- `SIEMENS_LINK_CHECKER_URL`: base URL of the private HTTPS service, for example
  `https://link-checker.internal.example`.
- `SIEMENS_LINK_CHECKER_TOKEN`: optional bearer token accepted by the service's authentication
  gateway. Store it as a Worker secret, never in `wrangler.toml`.

Apply the D1 migration `0099_siemens_checker_results.sql` before deploying the Worker.

## Runtime behavior

Each native Smartlink check runs concurrently with one Siemens check. Siemens results are stored
in `smartlink_checker_results` and exposed at
`GET /api/smartlinks/:id/checker-results`. Siemens failures are recorded as
`unavailable` and do not discard Chase's native result. A Siemens disagreement is evidence for
investigation, not an automatic override: its checker and Chase may observe different network
paths, caches, and transient responses.

If `SIEMENS_LINK_CHECKER_URL` is not configured, Chase continues using its native checker and
reports no Siemens result. This keeps local development and existing deployments backward
compatible.
