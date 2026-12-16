# Open-source foundation: evaluation and integration

Inspected on 2026-12-16 (shallow clones of the default branches):

| Project | Commit | Licence | What we reuse | Integration cost |
|---|---|---|---|---|
| [grafana/k6](https://github.com/grafana/k6) | v2.4.0 (pinned submodule) | AGPL-3.0 | Load engine, `k6/http`, `k6/html`, `k6/browser`, REST API (live metrics, stop) | Low. CLI and JSON contract. Distribute source with binaries |
| [microsoft/playwright](https://github.com/microsoft/playwright) | `bc16487`, npm `playwright@1.63.0` | Apache-2.0 | `launchPersistentContext` (cookies and storage persist per link), proxy routing, `request.redirectedFrom()`, `framenavigated`, tracing (`trace.zip`), screenshots | Low. npm dependency |
| [mitmproxy/mitmproxy](https://github.com/mitmproxy/mitmproxy) | `b2d225a`, PyPI `mitmproxy==12.3.2` | MIT | Browser-probe HAR/flow capture and opt-in k6 HTTP/browser diagnostic proxy | Low. Python sidecar process per probe or k6 diagnostic run |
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
detection and the analyst treat them the same way. k6 can optionally run through mitmproxy for request-level
diagnostics; this captures a separate HAR artifact in R2 and is disabled for normal benchmark runs to avoid proxy overhead. A check's `location` is `cf-<colo>` or
`runner:<RUNNER_REGION>`, both real places where the check ran. The scheduler fans each due browser
probe out to one region-specific queue item per healthy registered browser-probe region; runners can
lease only jobs assigned to their own region. Deploy runners in those regions to compare geographies.

## Policy settings (deliberate)
| Component | Setting | Why |
|---|---|---|
| Crawlee | `useFingerprints: false` (default is `true`) | Crawlee's fingerprint injector is not used; discovery stays explicitly labelled |
| Crawlee | `respectRobotsTxtFile: true` (default is `false`) | Permitted crawling only |
| Crawlee | custom `LabelledHttpClient` | The default client impersonates a desktop Firefox when fetching robots.txt. Ours sends the AdTest label |
| Crawlee | `maxRequestsPerCrawl`, `same-hostname` | Bounded crawl of the authorised site only. Smartlinks found are recorded, not visited |
| Playwright | Generated compatibility profile applied via documented context options; UA carries `AdTestEngine-BrowserProbe/1.0`, plus `X-AdTest-Synthetic` | Browser/locale/viewport combinations can be tested while automation remains visible |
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

## Deployment and operational verification
- Browser-probe and k6 Docker images are built from their checked-in Dockerfiles.
- Fly.io templates and `deploy/deploy-runners.sh` create one runner app per region and runner type; browser-probe apps mount persistent profile volumes. D1 stores a requested region per probe, and each active region gets its own probe job.
- The dashboard exposes browser probe reports and HAR downloads under **Smartlink Intelligence → Browser Probe Reports**.
- k6 mitmproxy capture is available with `ADTEST_K6_MITM=1`; it is opt-in because it changes measured latency and throughput.
- Real geographic coverage still requires running the GitHub Actions deployment workflow with configured Fly and Cloudflare secrets, then confirming runner heartbeats in Infrastructure.

## Crawlee fingerprint capability: inspection and decision

Inspected `apify/fingerprint-suite` (`c5992c5`, Apache-2.0): `fingerprint-generator` (realistic
fingerprints) and `fingerprint-injector` (injects them into Playwright/Puppeteer). Crawlee's
`browser-pool` depends on both and defaults `useFingerprints: true`.

**What the injector does** (from its source and README): overrides `navigator.webdriver`, patches
WebGL `getParameter`, canvas and `navigator.plugins`. The README states the purpose plainly —
"allowing you to fly your scrapers under the radar." Hiding `navigator.webdriver` removes the one
property that marks a session as automated.

**Decision.** On a platform that drives traffic to smartlinks and ad networks, injecting those
overrides is the anti-detection evasion the brief's own prohibitions forbid, and it would make
synthetic traffic countable as human — the definition of impression/click fraud. So:

| Capability | Status | Why |
|---|---|---|
| Crawlee session management (`SessionPool`, `Session`: markGood/markBad/retire/isUsable/isExpired/usageCount/userData) | **Used** | Legitimate session lifecycle, retries, error classification |
| Cookie + session persistence (Playwright persistent context) | **Used** | Session continuity across probes |
| Reproducible browser configurations (`capabilities.mjs` `BROWSER_MATRIX`, Playwright emulation) | **Used** | Declared, fixed configs for compatibility testing |
| Live capability measurement (engine, version, OS, viewport, locale, timezone, languages, WebGL, canvas, audio, APIs) | **Used** | Records what each configured browser exposes |
| `fingerprint-generator` (`generateFingerprintProfile`) | **Used in live probes** | Generates browser compatibility profiles; only documented Playwright options (UA, locale, desktop viewport/DPR) are applied. The AdTest label remains in the UA and `navigator.webdriver` remains true |
| `fingerprint-injector` / `useFingerprints: true` | **Not used** | Evasion engine: overrides `navigator.webdriver`, WebGL, canvas, plugins |

Generated profiles vary declared compatibility inputs for reproducible testing; they do not patch JavaScript surfaces or conceal automation. `navigator.webdriver` stays `true` in every run, and the AdTest label remains present, so sessions remain distinguishable from genuine traffic.

### Proof (`browser-probe/social/proof.mjs`, 7/7)
1. Crawlee `SessionPool` initializes. 2. `fingerprint-generator` creates compatibility profiles. 3. Generated profiles are applied only through Playwright's supported context options and independently measured. 4. Crawlee session + Playwright cookie persistence survive a context restart. 5. Playwright executes and measures configured browser profiles. 6. Results are stored to `social/out/`. 7. `navigator.webdriver === true` — distinguishable from genuine traffic.

### Journeys across the configuration matrix (`social/run.mjs`, 32 runs: 4 profiles × 4 configs × 2)
All 32 passed: navigation, redirect chain `302→302→200`, landing available, UTM attribution kept,
session continuity 100%, 0 browser errors, 4 ad requests blocked per run. Measured locale/timezone
matched each declared config (e.g. `de-DE`/`Europe/Berlin`, `ja-JP`/`Asia/Tokyo`); WebGL, canvas
and audio available; `labelled_automation_pct` 100%. Report: `social/out/comparison.html`.
