# AdTest Engine

A lab for testing advertising performance on **authorised** websites, built on unmodified
[k6](https://github.com/grafana/k6) (AGPL-3.0), with a Cloudflare control plane.

```
upstream/k6      pinned upstream k6 (submodule, release tag) — never modified
control-plane/   Cloudflare Worker: API, auth, dashboard, D1, R2, Queue, Durable Object, Cron
runner/          k6 runner (Node orchestrator + k6 scenario scripts + Dockerfile)
lab-site/        controlled test site with placeholder ad slots and a synthetic LAB ad tag
scripts/         end-to-end proofs (1k-visit load test, browser test, budget auto-stop)
docs/            ARCHITECTURE.md (licence, fork strategy, design), POC-RESULTS.md
```

It never generates monetizable impressions or clicks on third-party networks. Synthetic events
go only to the platform's own collector and stay in separate storage from imported real revenue.

## Deploy to Cloudflare
```bash
cd control-plane && npm i
npx wrangler d1 create adtest            # put the id into wrangler.toml
npx wrangler r2 bucket create adtest-reports
npx wrangler queues create adtest-jobs
for s in ADMIN_PASSWORD SESSION_SECRET RUNNER_TOKEN CREDENTIALS_KEY; do npx wrangler secret put $s; done
npm run db:migrate && npm run deploy
```
Runner: `docker build -f runner/Dockerfile -t adtest-runner .` and run it with
`CONTROL_PLANE_URL=https://<worker> RUNNER_TOKEN=...`.

After cloning: `git submodule update --init adtest-engine/upstream/k6`.
