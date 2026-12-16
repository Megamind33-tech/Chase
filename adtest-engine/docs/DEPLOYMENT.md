# Deployment

Two parts: the Cloudflare control plane (Wrangler) and the runner fleet (Docker). Cloudflare
cannot run the k6 Go binary or Chromium, so load generation and browser probes run on the runners.

## 1. Control plane (Cloudflare)
```bash
cd control-plane && npm i
npx wrangler d1 create adtest                 # copy the database_id into wrangler.toml
npx wrangler r2 bucket create adtest-reports
npx wrangler queues create adtest-jobs
for s in ADMIN_PASSWORD SESSION_SECRET RUNNER_TOKEN CREDENTIALS_KEY; do npx wrangler secret put $s; done
# optional:
npx wrangler secret put SAFE_BROWSING_API_KEY
npm run db:migrate        # applies migrations 0001–0004 to the remote D1
npm run deploy
```
After `git clone`, fetch the pinned k6: `git submodule update --init adtest-engine/upstream/k6`.

## 2. Runner fleet (Docker)
From `adtest-engine/`:
```bash
export CONTROL_PLANE_URL=https://<your-worker-host>
export RUNNER_TOKEN=<the RUNNER_TOKEN secret>
export RUNNER_REGION=eu-west        # label for the browser-probe runner's location
docker compose up --build
```
Or build images individually:
```bash
docker build -f runner/Dockerfile          -t adtest-k6-runner .
docker build -f browser-probe/Dockerfile   -t adtest-browser-probe browser-probe
```
For geographic comparison, run the browser-probe (and k6) runners in several regions, each with its
own `RUNNER_REGION`. Each check records the region it ran from; no location is simulated.

### Multi-region fleet (Fly.io)
`deploy/deploy-runners.sh` deploys one Fly app per region × kind, passing each the right
`RUNNER_REGION`. Edit the `REGIONS` and `KINDS` lists at the top of the script, then:
```bash
export CONTROL_PLANE_URL=https://<your-worker-host>
export RUNNER_TOKEN=<the RUNNER_TOKEN secret>
./deploy/deploy-runners.sh          # loops REGIONS x KINDS, one `fly deploy` each
```
The Fly app templates are `deploy/fly-k6-runner.toml` and `deploy/fly-browser-probe.toml`.
On boot each runner calls `POST /api/runner/register` and heartbeats every 60 s; the control
plane lists them under **Operations -> Infrastructure**, grouped by region, with online/offline
status (a runner is online if its last heartbeat was within 120 s) and jobs completed.

## 3. Verify
- Open the Worker URL, sign in with `ADMIN_PASSWORD`.
- Add an authorised target and serve its token at `/.well-known/adtest-verify.txt`.
- Create a campaign and run it — a k6 runner should pick it up.
- Register a smartlink and queue a probe — a browser-probe runner should report it.
- Open a link report from the Link Registry.

## Local end-to-end (no Cloudflare account)
```bash
cd control-plane && npm i && cp .dev.vars.example .dev.vars   # fill in the secrets
npm run db:migrate:local && npm run dev
# in another shell, from adtest-engine/:
(cd upstream/k6 && go build -o /tmp/k6 .)
K6_BIN=/tmp/k6 ./scripts/e2e-local.sh
cd browser-probe && npm i && python3 -m venv .venv && .venv/bin/pip install -r requirements.txt
PLAYWRIGHT_BROWSERS_PATH=$(npm root -g)/.. node test/probe-e2e.mjs
```
