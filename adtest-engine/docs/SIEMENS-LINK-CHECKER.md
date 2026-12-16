# Siemens Link Checker Service

Chase runs Siemens as an independent cached HTTP-health signal alongside its native redirect inspector.
The native inspector remains authoritative for hop-by-hop history, JavaScript navigation and browser probes.

## Deploy
Deploy https://github.com/siemens/link-checker-service as a private service. Configure JWT validation or an authenticated private gateway. Restrict egress from the service to public internet destinations; deny loopback, private, link-local, metadata and internal ranges. Set domain blacklists, per-request URL limits, concurrency and CPU/memory limits. Never expose an unauthenticated arbitrary-URL fetcher.

## Cloudflare configuration
Set Worker variables/secrets:
- `SIEMENS_LINK_CHECKER_URL`: private HTTPS base URL.
- `SIEMENS_LINK_CHECKER_TOKEN`: optional bearer token accepted by the gateway (store as a Worker secret).

Apply migration `0009_siemens_checker_results.sql`. When configured, every native Smartlink check calls Siemens concurrently and persists its independent status. Siemens outages are recorded as unavailable and do not discard Chase's result. The endpoint `GET /api/smartlinks/:id/checker-results` exposes the comparison history.

The service's documented request contract is `{ "urls": [{ "url": "...", "context": "..." }] }`; responses return correlated entries in `urls` with `status`, `http_status`, and `error`.
