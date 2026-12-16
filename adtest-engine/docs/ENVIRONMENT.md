# Environment variables and secrets

## Control plane (Cloudflare Worker — `control-plane/`)
Set with `wrangler secret put <NAME>` (secrets) or in `wrangler.toml` `[vars]` (non-secret).

| Name | Kind | Purpose |
|---|---|---|
| `ADMIN_PASSWORD` | secret | Dashboard login password |
| `SESSION_SECRET` | secret | HMAC key for the admin session cookie (`openssl rand -base64 32`) |
| `RUNNER_TOKEN` | secret | Bearer token both runner types present to lease jobs |
| `CREDENTIALS_KEY` | secret | AES-256-GCM key for integration credentials at rest — 32 bytes base64 (`openssl rand -base64 32`) |
| `SAFE_BROWSING_API_KEY` | secret (optional) | Google Safe Browsing v4; without it destination reputation shows `not_checked` |
| `RUNNER_COST_PER_HOUR_USD` | var | Cost model: runner hourly rate |
| `COST_PER_1K_HTTP_VISITS_USD` | var | Cost model: per 1k HTTP visits |
| `COST_PER_1K_BROWSER_VISITS_USD` | var | Cost model: per 1k browser visits |

Bindings (in `wrangler.toml`): `DB` (D1), `REPORTS` (R2), `JOBS` (Queue), `COORDINATOR` (Durable Object), `ASSETS`.

Local dev reads `control-plane/.dev.vars` (see `.dev.vars.example`).

## k6 runner (`runner/`)
| Name | Purpose |
|---|---|
| `CONTROL_PLANE_URL` | Worker base URL |
| `RUNNER_TOKEN` | Must match the Worker secret |
| `RUNNER_ID` | Optional label for this runner |
| `K6_BIN` | Path to the k6 binary (image sets `/usr/local/bin/k6`) |
| `ALLOW_HTTP_TARGETS` | `1` only for local http fixtures; never in production |

## Browser-probe runner (`browser-probe/`)
| Name | Purpose |
|---|---|
| `CONTROL_PLANE_URL` | Worker base URL |
| `RUNNER_TOKEN` | Must match the Worker secret |
| `RUNNER_REGION` | Declared physical location; becomes the check's measured location (`runner:<region>`) |
| `MITMDUMP` | Path to mitmdump (image sets `/app/.venv/bin/mitmdump`) |
| `PLAYWRIGHT_BROWSERS_PATH` | Chromium location (image sets `/ms-playwright`) |
| `SOCIAL_PORT` / fixtures | Test-only |

No secret is ever written to a repository, a commit, an R2 report or an API response. Integration
credentials are encrypted with `CREDENTIALS_KEY`; the API returns only their presence and status.
