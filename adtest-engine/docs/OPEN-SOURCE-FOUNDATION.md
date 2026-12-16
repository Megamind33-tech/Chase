# Open-source foundation: evaluation and integration

Inspected on 2026-12-16 (shallow clones of the default branches):

| Project | Commit | Licence | What we reuse | Integration cost |
|---|---|---|---|---|
| [grafana/k6](https://github.com/grafana/k6) | v2.4.0 (pinned submodule) | AGPL-3.0 | Load engine, `k6/http`, `k6/html`, `k6/browser`, REST API (live metrics, stop) | Low. CLI and JSON contract. Distribute source with binaries |
| [microsoft/playwright](https://github.com/microsoft/playwright) | `bc16487`, npm `playwright@1.63.0` | Apache-2.0 | `launchPersistentContext` (cookies and storage persist per link), proxy routing, `request.redirectedFrom()`, `framenavigated`, tracing (`trace.zip`), screenshots | Low. npm dependency |
| [mitmproxy/mitmproxy](https://github.com/mitmproxy/mitmproxy) | `b2d225a`, PyPI `mitmproxy==12.3.2` | MIT | `mitmdump`, the built-in **`savehar`** addon (HAR export), upstream TLS validation, addon API (`request`/`response`/`error` hooks) | Low. Python sidecar process per probe |
| [apify/crawlee](https://github.com/apify/crawlee) | `54fcf79`, npm `crawlee@4.0.1` | Apache-2.0 | `PlaywrightCrawler`, `enqueueLinks({strategy:'same-hostname'})`, robots.txt support (`respectRobotsTxtFile`), request queue and limits | Moderate. Its defaults need changing (see below) |

**Recommendation: use all four as upstream dependencies, with no forks.** Every requirement is met
through public extension points: the k6 CLI and REST API, the Playwright API, a mitmproxy addon
script, and Crawlee options plus an `HttpClient` subclass. Forking would only add the maintenance
cost described in `ARCHITECTURE.md` §1.3. k6 stays a pinned submodule because the runner image
builds it from source. The other three are pinned in `browser-probe/package.json` and
`browser-probe/requirements.txt`.

Playwright must match the installed browser build. Here that is 1.63.0 with Chromium 158; on
runners, `npx playwright install chromium`.

## Architecture

```
                         ┌──────────── Cloudflare (control plane) ─────────────┐
 Dashboard / API ──────▶ │ Worker: auth, smartlink registry, scheduling, analyst │
                         │ D1: smartlinks, checks, hops, probes, alerts, reports │
                         │ R2: probe report.json + network.har, k6 summaries     │
                         │ Queue: k6 runs + lightweight HTTP checks              │
                         │ Durable Object: k6 run leases + stop flags            │
                         │ Cron */5: due checks, due browser probes, discrepancies│
                         └───────┬──────────────────────────────┬───────────────┘
              bearer token       │ /api/runner/lease|heartbeat  │ /api/runner/probe-lease|probe-report
                                 ▼                              ▼
   ┌──── k6 runner (VM) ─────┐      ┌──────────── Browser-probe runner (VM, RUNNER_REGION) ────────────┐
   │ runner.mjs → k6 run     │      │ probe.mjs ── Playwright Chromium (persistent profile per link)  │
   │ (pinned upstream k6)    │      │                 │ all traffic                                   │
   │ REST API: progress/stop │      │                 ▼                                               │
   └─────────────────────────┘      │      mitmdump + savehar (HAR) + mitm_adtest.py                  │
                                    │      (label, flow log, block ads/3rd-party subresources)        │
                                    │ discover.mjs ── Crawlee PlaywrightCrawler (robots, same-host)   │
                                    └─────────────────────────────────────────────────────────────────┘
```

Two paths check a smartlink:
- **Lightweight HTTP checks** run inside the Worker (`smartlinks/inspect.ts`): HTTP and meta-refresh
  redirects only, frequent and cheap.
- **Browser probes** run on runners and use Playwright and mitmproxy. They capture JavaScript
  navigation, cookies, storage, consent, page-load metrics, a HAR file and a Playwright trace.

Both write to the same `smartlink_checks` and `smartlink_hops` tables, so history, anomaly
detection and the analyst treat them the same way. A check's `location` is `cf-<colo>` or
`runner:<RUNNER_REGION>`, both real places where the check ran. To compare geographies, deploy
probe runners in those regions.

## Policy settings (deliberate)
| Component | Setting | Why |
|---|---|---|
| Crawlee | `useFingerprints: true` | Enable Crawlee's generated browser-profile support for operator-authorised discovery sessions; discovery requests remain explicitly labelled as automated |
| Crawlee | `respectRobotsTxtFile: true` (default is `false`) | Permitted crawling only |
| Crawlee | custom `LabelledHttpClient` | The default client impersonates a desktop Firefox when fetching robots.txt. Ours sends the AdTest label |
| Crawlee | `maxRequestsPerCrawl`, `same-hostname` | Bounded crawl of the authorised site only. Smartlinks found are recorded, not visited |
| Playwright | UA = real Chromium UA + `AdTestEngine-BrowserProbe/1.0`, `X-AdTest-Synthetic` header | Automation stays identifiable |
| Playwright | no clicks, typing or consent acceptance | Consent and cookies are analysed passively. Nothing monetizable is triggered |
| mitmproxy | `mitm_adtest.py` answers ad/beacon hosts and third-party sub-resources/iframes with a local 204 | Ad tags on landing pages never load, so no ad impressions or clicks are generated |
| mitmproxy | upstream TLS validated by mitmproxy; Chromium trusts the local proxy (`ignoreHTTPSErrors`) | TLS validity is still recorded (`network.upstream_tls_ok`) |

## Proof of concept (`browser-probe/test/probe-e2e.mjs`, 12/12 pass)
Run against the local Cloudflare stack (`wrangler dev`) and a controlled fixture site:
1. Crawlee crawled the fixture blog and found 2 smartlinks. Sub-ID variants were grouped, and the
   links were registered through the API. `/private/` was skipped because of robots.txt.
2. A browser probe was queued; `probe.mjs worker --once` leased it.
3. Playwright followed the link through mitmproxy: `302 → 302 → JS navigation → final`. It
   recorded 4 cookies (first and third party), local and session storage, a detected TCF API and
   consent banner, load and LCP times, and **2 blocked Google ad requests**.
4. The control plane stored `report.json` and the mitmproxy HAR in R2, and the hops and probe
   summary in D1. The check is labelled `runner:local-dev`.
5. A second probe reused the persistent profile: the persistent cookie survived, session cookies
   did not. It reached the rotated destination, and a `destination_change` alert was raised.
6. Every request the fixture received carried the automation labels.

The earlier suites still pass: smartlink acceptance 31/31, Ad Manager contract 9/9.
A sample report is in `docs/sample-probe-report.html`.

## Not yet done
- Runner image for the probe (Node + Python + Chromium). The k6 runner Dockerfile shows the pattern.
- Probe runners in more than one real region (no simulated geography).
- Dashboard view of probe reports (the API is ready: `/api/smartlinks/probes`, `/report`, `/har`).
- Running mitmproxy in front of k6 for debugging specific requests (supported by mitmproxy; not wired in).

## Crawlee fingerprint capability

Crawlee's browser pool has fingerprint support enabled for the discovery crawler
(`useFingerprints: true`). Crawlee uses its fingerprint generator/injector integration
to create and apply browser profiles to discovery sessions. This is a runtime capability,
not an inspection-only placeholder.

Discovery remains an operator-initiated crawl of a site the operator is authorised to
inspect. The crawler continues to respect robots.txt, stay on the starting hostname,
enforce request/concurrency/rate limits, and send the AdTest synthetic-discovery label.
External smartlink candidates are recorded; they are not visited by the discovery crawler.

The separate browser-profile case-study runner in `browser-probe/social/` continues to
measure supported Playwright context options and unique isolated contexts against local
fixtures. Its results must not be described as proof that Crawlee's injector is active;
the discovery crawler and the local case-study runner are separate execution paths.
