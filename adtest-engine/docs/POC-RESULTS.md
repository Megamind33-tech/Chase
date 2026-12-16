# Proof-of-concept results — 2026-12-16

Environment: Cloudflare stack emulated locally with `wrangler dev --local` (workerd + local D1,
R2, Queue, Durable Object, cron via `/__scheduled`). Runner: `runner/runner.mjs` driving k6
**v2.4.0 built unmodified from `upstream/k6`**. Target: `lab-site/` on 127.0.0.1:8788 (ownership
verified via `/.well-known/adtest-verify.txt`). Not yet deployed to a Cloudflare account.

| Test | Script | Result |
|---|---|---|
| Staged HTTP load test, 1,000 visits, 50 VUs | `scripts/e2e-local.sh` | **succeeded** — 1,000 visits, 5,000 HTTP requests, 0 failed, p95 86 ms, 3,000 ad containers found, 0 ad-request failures, 3,000 synthetic impressions stored in D1; lab server log confirms 2,003 requests served. Cost $0.0021 (≈ $0.0021 / 1k visits) |
| Browser test, 20 visits, 4 VUs, Chromium | `MODE=browser VISITS=20 VUS=4 scripts/e2e-local.sh` | **succeeded** — 20/20 pages, 60/60 ad slots rendered, 60 impressions fired by the lab tag from a real browser, LCP p90 113 ms (12.5% `browser_http_req_failed` = favicon 404s on the lab site) |
| Budget auto-stop | `scripts/e2e-budget-stop.sh` | Run of 50,000 visits **stopped** at 2,268 visits when spend hit the $0.0099 daily limit; next run **blocked** (`budget: estimate > remaining`) |
| Scheduled campaign | cron `*/5` tick ×2 | exactly one `schedule`-triggered run created (second tick deduplicated), runner executed 100 visits |
| Auth | Playwright | wrong password rejected; all 10 dashboard views load with session cookie, API returns 401 without it |
| IVT lab | — | 100% of synthetic events flagged (`ua_automation`) — expected; the browser run is the more interesting baseline for future evasive-profile benchmarks |

| Ad Manager adapter contract | `control-plane/test/admanager-contract.sh` | **9/9 pass**. The mock checks the RS256 service-account JWT and the report definition. Run: 3 rows over 2 pages; micros converted; credentials encrypted in D1 and absent from API responses; a 403 is recorded as status `error` with `last_success_at` kept; sync history holds 1 ok + 1 failed. Mock only; no live network tested |

| Smartlink Intelligence acceptance | `control-plane/test/smartlink-acceptance.mjs` | **31/31 pass**. See `docs/SMARTLINKS.md` |

| Social-origin journeys across browser-config matrix | `browser-probe/social/run.mjs` | **32/32** (4 profiles × 4 reproducible configs × 2 runs). Compatibility measured per config; see `docs/OPEN-SOURCE-FOUNDATION.md` |
| Crawlee + Fingerprint Suite proof | `browser-probe/social/proof.mjs` | **7/7**: session mgmt, cookie persistence, fingerprint config inspected (not injected), labelled automation |

Screenshots: `docs/dash-*.png`.

Reproduce:
```bash
cd control-plane && npm i && cp .dev.vars.example .dev.vars && npm run db:migrate:local && npm run dev &
(cd ../upstream/k6 && go build -o /tmp/k6 .)
cd .. && K6_BIN=/tmp/k6 ./scripts/e2e-local.sh
K6_BIN=/tmp/k6 K6_BROWSER_EXECUTABLE_PATH=$(which chromium) MODE=browser VISITS=20 VUS=4 ./scripts/e2e-local.sh
K6_BIN=/tmp/k6 ./scripts/e2e-budget-stop.sh
```
