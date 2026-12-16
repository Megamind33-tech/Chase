# Smartlink Intelligence module

This module monitors, analyses and classifies the redirect behaviour of smartlinks you own,
across providers. It is built into the existing control plane:
- D1 migration `0003`
- `src/smartlinks/*`
- the shared Queue and Cron trigger

## Safety contract
Requesting a smartlink usually counts as a visit on the provider's side. The monitor therefore:
- identifies itself in every request (`AdTestEngine-SmartlinkMonitor/1.0`);
- obeys `robots.txt` (cached 24 h per host) and records `blocked_by_robots` instead of checking;
- follows HTTP 3xx and `<meta refresh>` only. It **detects but never executes** JavaScript
  redirects, and never loads images or scripts, clicks or submits forms;
- checks no more often than every 5 minutes per link, with a per-provider hourly cap
  (`settings.smartlink_max_checks_per_provider_hour`, default 60);
- has no IP rotation, proxying, fingerprint spoofing or geo-bypass. A location is wherever the
  check really ran;
- never infers earnings. Revenue comes only from imported provider reports (`revenue_reports`).

## Data
| Table | Purpose |
|---|---|
| `smartlinks` | registry: url, provider, campaign, labels, notes, owner, reporting network, interval (5/15/60/1440), enabled, accepted baseline domain |
| `smartlink_checks` | one row per check: measured location, outcome (`ok/broken/loop/too_many_hops/ssl_error/network_error/timeout/blocked_by_robots`), hops, total latency, final URL/domain/status, TLS, category + signals, reputation, chain signature |
| `smartlink_hops` | every hop: url, domain, status, latency, kind (`http/meta_refresh/js_detected/final`), Location header |
| `alerts` | anomalies with evidence JSON, a recommended action and a resolved timestamp |

## Detection rules
| Alert | Rule |
|---|---|
| `link_failure` | a check is not ok |
| `repeated_failures` (critical) | 3 consecutive failures |
| `destination_change` | final domain differs from the accepted baseline. **Critical** when the new destination is parked, an IP literal, punycode or reputation-flagged. Accepting the new destination resets the baseline |
| `redirect_chain_change` | the number of hops changed by 2 or more |
| `abnormal_latency` | latency above max(3× median, median + 2 s) of the last 20 successful checks (at least 5 samples) |
| `provider_outage` | 2 or more of a provider's links failing, and at least 50% of them, within the last hour (robots-blocked checks ignored) |
| `malicious_destination` | Google Safe Browsing match (needs `SAFE_BROWSING_API_KEY`; otherwise reputation shows `not_checked`) |
| `reporting_discrepancy` | the latest imported provider day is below 40% of the previous 7-day average while that provider's links were at least 95% available |

Alerts are de-duplicated while open. Link failures, latency and outages resolve automatically
on recovery.

Classification is heuristic. It covers app stores, sweepstakes, dating, VPN/utility,
crypto/finance, gaming, e-commerce, software downloads, news and parked domains, and every
result lists the signals that matched.

## Smartlink Analyst
`POST /api/smartlinks/analyst {question}` maps the question to one of seven fixed SQL queries
and returns `answer`, `evidence` (the rows used) and `query_window`. Questions outside that set
are refused rather than answered by guessing. No language model is involved, so it cannot make
up figures.

## Geography
Each check records the Cloudflare data centre that ran it (from `/cdn-cgi/trace`). To compare
regions, add monitoring points in those regions. Planned: let the existing runners take
smartlink jobs. There is no simulated geography.

## Tests
`control-plane/test/smartlink-acceptance.mjs` passes 31/31 against `wrangler dev` and a
controlled provider mock. It covers:
- registration;
- hop-by-hop chains;
- classification;
- broken, loop, meta-refresh, JavaScript and robots cases;
- destination change with history and baseline acceptance;
- repeated failures, provider outage and auto-resolve;
- abnormal latency;
- the Cron → Queue → consumer path;
- the CSV provider report and a genuine discrepancy;
- all seven analyst questions plus a refusal;
- safety checks: no sub-resources, no forms, monitor UA only, robots-blocked paths never requested.
