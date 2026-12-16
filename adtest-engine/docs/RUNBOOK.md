# Operational runbook

## Daily
- **Overview**: active campaigns, simulated visits today, success/fail, spend vs budget.
- **Anomaly Detection**: work the open alerts (critical first). Each carries a recommended action.
- **Infrastructure costs**: confirm spend is under the daily budget; investigate if testing is suspended.

## Common tasks
| Task | Where |
|---|---|
| Authorise a domain for load testing | Traffic simulator → add host → serve the token at `/.well-known/adtest-verify.txt` → Verify |
| Create / schedule a campaign | Test campaigns |
| Stop a running campaign | Execution history → Stop |
| Register / pause a smartlink | Link Registry |
| Run an on-demand check or browser probe | Link Registry → Check now / (probe via API) |
| Hand a client a link report | Link Registry → Report |
| Connect a reporting integration | Network integrations → configure → Sync / Import CSV |
| Change budgets / limits | Settings |

## Alerts and responses
| Alert | Meaning | Action |
|---|---|---|
| `link_failure` / `repeated_failures` | Link failing checks | Check the redirect chain in Redirect Explorer; pause the link; contact the provider |
| `destination_change` | Final domain changed from baseline | If expected, Accept destination; if suspicious (parked/IP/flagged), disable the link |
| `malicious_destination` | Safe Browsing match | Disable immediately; report to the provider |
| `abnormal_latency` | Slow vs its own median | Find the slow hop; compare across regions |
| `provider_outage` | ≥2 of a provider's links failing | Provider-side outage; shift traffic; check their status page |
| `reporting_discrepancy` | Reported numbers low while links healthy | Compare with first-party analytics; open a provider ticket |

## Budget suspension
When daily or monthly spend hits the limit, new runs are **blocked** and in-flight runs **stopped**
at the next heartbeat. To resume: raise the limit in Settings or wait for the next period.

## Runner health
- k6 runner and browser-probe runner poll the control plane. If jobs queue but nothing runs, check
  the runner containers and that `RUNNER_TOKEN` matches the Worker secret.
- Browser-probe leases expire after 10 min and return to the queue, so a dead runner self-heals.
- k6 run leases expire after 3 h (`scheduled` handler marks them failed).

## Integrity guarantees (do not disable)
- All synthetic traffic is labelled (`AdTestEngine-*` UA, `X-AdTest-Synthetic`, `navigator.webdriver` true).
- Ad/beacon hosts are blocked during browser probes; no monetizable ad events are generated.
- Synthetic metrics (`synthetic_events`, checks) and real revenue (`revenue_reports`) are stored and
  displayed separately and are never summed. Revenue is imported only, never inferred.
