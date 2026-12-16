# AdTest Engine: architecture

AdTest Engine is a lab for testing advertising performance. It load-tests and browser-tests
**websites the operator controls**, checks that ad placements render, and pushes **synthetic**
impression events through our own collector. Real advertising numbers come in only from
authorised reporting sources. The platform never sends traffic, impressions or clicks to a
third-party ad network.

## 1. Pre-implementation review (brief §9)

### 1.1 k6 repository inspection
Checked at upstream `v2.4.0` (commit `dd9395906`, 2026-11-12). It is pinned as a submodule at `upstream/k6`.

| Area | Path | What it means for us |
|---|---|---|
| CLI / entry | `main.go`, `cmd/`, `internal/cmd` | We only call `k6 run`. No changes. |
| Execution engine | `lib/executor`, `internal/execution` | We use `shared-iterations` as it is. Not touched. |
| JS runtime + modules | `js/`, `internal/js/modules/k6/{http,html,browser}` | `k6/http`, `k6/html` and `k6/browser` (built in since v1) cover all our needs. |
| Metrics / outputs | `metrics/`, `output/` | `--summary-export` JSON is the result contract. |
| REST API | `api/` (`--address`) | Used for live progress (`/v1/metrics/adtest_visit`) and remote stop (`PATCH /v1/status`). This is what makes budget auto-stop possible **without changing the engine**. |
| Extensions | `ext/`, xk6 | This is the official extension point if we ever need custom Go code. Prefer it over patching. |
| Toolchain | `go.mod` (`go 1.26`) | Builds with Go auto-toolchain. Full build takes about 30 s. |

**Conclusion:** none of our requirements needs a change to k6 source. All custom logic lives in
the JS scenario scripts, the Node runner and the Cloudflare control plane.

### 1.2 AGPL-3.0 licence and distribution obligations
k6 is AGPL-3.0 (`LICENSE.md`).
- **Running an unmodified k6 binary** (our case) creates no obligation for our own code. Our JS
  test scripts are input to k6, not derivative works of it.
- **Distributing** the runner image means distributing k6. Ship the licence and offer the
  corresponding source. The pinned submodule plus `runner/Dockerfile` already provide this.
- **Modifying k6 and letting users interact with it over a network** triggers AGPL §13: the
  modified source must be offered to those users. That is one more reason not to patch the engine.
- The control plane talks to k6 only through process boundaries (CLI, JSON, HTTP API). It is
  marked `AGPL-3.0-only` in `package.json` for simplicity and consistency. If a different licence
  is wanted for the control plane, get legal review before you change it.
- Grafana trademarks: do not call the product "k6". "Powered by k6" with attribution is fine.

### 1.3 Maintenance burden of a fork
| Option | Cost | Decision |
|---|---|---|
| Hard fork with engine patches | Rebasing on every release (~monthly), carrying Go-version bumps and security fixes, AGPL §13 source offering | **Rejected** |
| Fork kept identical to upstream (mirror) | Low, but adds nothing | Only if org policy requires a GitHub fork |
| **Pinned submodule of upstream + our code beside it** | Bump one SHA per release, rerun the e2e suite | **Chosen** |
| xk6 extension | Moderate (Go). Use only if a native feature is unavoidable | Reserved |

### 1.4 Upstream synchronization strategy
1. `upstream/k6` stays pinned to a **release tag**, never to `master`.
2. Monthly, or on a security advisory:
   `git -C upstream/k6 fetch --tags && git -C upstream/k6 checkout vX.Y.Z`
3. Build (`go build`), then run `scripts/e2e-local.sh` (HTTP and `MODE=browser`) and `scripts/e2e-budget-stop.sh`.
4. Watch for breaking changes in the three contracts we depend on: `--summary-export` JSON
   shape, the REST API (`/v1/metrics`, `/v1/status`), and the `k6/browser` API.
5. If a real GitHub fork named `adtest-engine` is required, keep its `master` byte-identical to
   upstream. Sync it with GitHub "Sync fork" and point the submodule at the fork.

## 2. System architecture

```
 Browser (dashboard) ──HTTPS──▶ Cloudflare Worker  (API, auth, static dashboard)
                                  │  D1  : campaigns, runs, targets, settings, costs,
                                  │        synthetic_events  |  revenue_reports (REAL)
                                  │  R2  : full k6 summary per run (reports/<run>.json)
                                  │  Queue adtest-jobs ──▶ consumer ──▶ Durable Object RunCoordinator
                                  │                                   (pending list, exclusive leases, stop flags)
                                  │  Cron */5: schedule campaigns, expire leases, daily revenue sync
                                  ▼
 Runner fleet (VM/container, any region) ── poll /api/runner/lease (bearer token)
    1. verify target ownership: GET /.well-known/adtest-verify.txt == token
    2. spawn unmodified `k6 run` (http-visit.js | browser-visit.js) with --address for its REST API
    3. heartbeat every 3 s: visits so far → Worker computes cost → {stop:true} if budget exceeded
       → runner PATCHes k6 /v1/status stopped=true (graceful stop, summary still written)
    4. POST /api/runner/complete with metrics + full summary → D1 + R2 + costs ledger
 Authorised site + LAB ad tag ──synthetic events──▶ Worker /e/event (per-run ingest key)
```

Cloudflare Workers cannot run the k6 Go binary, so load is always generated by separate runners.
Cloudflare Browser Rendering can be added later as a runner type for small browser checks.
Heavy browser work stays on runners, where k6 browser drives Chromium.

### 2.1 Safety model (not a fake-traffic generator)
- **Target authorisation:** a campaign can only point at a host in `authorized_targets`. The
  runner refuses to start unless that host serves its verification token, so only people who
  control the site can enable traffic to it.
- **No third-party ad interaction:** HTTP mode fetches the page and the *lab* tag and posts
  synthetic events to our collector only. Browser mode runs on pages carrying the lab tag. The
  k6 UA labels itself `AdTestEngine-k6 (synthetic)`.
- **Labelled, separated data:** `synthetic_events` and `revenue_reports` are separate tables,
  separate API routes, and carry separate UI badges (SYNTHETIC / REAL). Nothing sums them.
- **Revenue:** only imported numbers (API or CSV export) are shown. There are no projections.

### 2.2 Financial controls
- Cost model (wrangler vars): `cost = visits/1000 × rate(mode) + runtime_h × runner_hourly`.
  Tune the rates to the real runner host. Cloudflare's own usage is negligible at this scale and
  is not metered here.
- Before a run is queued, it is **blocked** if the estimate is above the remaining daily or
  monthly budget, or above the campaign's daily visit cap.
- During a run, each heartbeat recomputes spend (closed costs plus in-flight runs). Once either
  limit is reached, the run is **stopped**, new leases return `{job:null, reason:'budget'}`, and
  the dashboard shows "testing suspended".
- Global caps in settings: `max_vus`, `max_visits_per_run`.
- Cost per 1,000 visits is reported per mode from actual run data.

### 2.3 Network adapter architecture
`control-plane/src/adapters/types.ts` defines `NetworkAdapter { id, capabilities, configFields, fetchDaily? }`.
To add a network, write one object and add it to `ADAPTERS`. Each network declares its reporting
API status honestly:

| Network | Reporting API | Status in code |
|---|---|---|
| Google AdSense | AdSense Management API v2 `reports:generate` (OAuth) | Implemented; not yet exercised against a live account |
| Google Ad Manager | Ad Manager API v1 (REST): `reports.create` → `:run` → `operations.get` → `:fetchRows`, service-account JWT | Implemented (`adapters/admanager.ts`); passes the contract test against a mock of the documented API; **not yet run against a live network** |
| Monetag | Not publicly verified | CSV import; confirm the API with the account manager |
| Ezoic | No public reporting API identified | CSV import |
| PropellerAds | Not publicly verified | CSV import |

None of these networks is assumed to offer a testing sandbox. Ad-network tests use the lab tag;
network tags must not be loaded under synthetic traffic. For AdSense during development, use
`data-adtest="on"` on real pages that people view.

### 2.4 Fraud / IVT laboratory
Each synthetic event is classified with `ua_automation`, `navigator_webdriver` and `session_rate`.
Every lab event is known bot traffic, so the detection rate is the share of our own synthetic
traffic the classifier catches. To benchmark detection, add evasive browser profiles. This
measures *our* classifier and must never be used to tune evasion against a network.

### 2.5 Integration credentials, status and history
- Credentials are encrypted with AES-256-GCM (`CREDENTIALS_KEY` secret) before they are written
  to D1. Saves are merged so you can toggle a network without re-sending secrets. The API never
  returns credentials.
- `integrations.status` is one of `not_configured | configured | ok | error`. It is stored with
  `last_sync_at`, `last_success_at` and `last_error`. Every API sync and CSV import writes a row to
  `integration_syncs` (rows, date range, error). The dashboard shows this history.
- Ad Manager revenue (`AD_SERVER_CPM_AND_CPC_REVENUE`, in micros) is stored in the **network's
  currency**, and `revenue_reports.currency` records it. Nothing is converted. The Overview
  refuses to add up different currencies.
- Ad Manager setup: create a service account in Google Cloud, enable the Ad Manager API, add the
  service-account email as an API user in Ad Manager (Admin → Global settings → API access),
  then paste `network_code`, the key JSON and the network currency into Network integrations.

## 3. Proof-of-concept results
See `docs/POC-RESULTS.md`.

## 4. Not yet done / next steps
- Deploy to a real Cloudflare account: create D1, R2 and the Queue, set secrets, then `wrangler deploy`.
- Deploy runners in one or more regions (Fly.io, Hetzner, ECS, …) from `runner/Dockerfile`.
- Live verification of the Ad Manager and AdSense adapters with real accounts. Reporting reconciliation view: lab-tag impressions vs
  network-reported impressions on real staging units with `adtest` mode.
- Multi-user auth (Cloudflare Access recommended in front of the Worker), audit log.
- Per-runner-host cost import (actual cloud bills) to replace the rate model.
