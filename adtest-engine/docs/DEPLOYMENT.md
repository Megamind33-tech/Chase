# Deployment

AdTest has a Cloudflare control plane and external runner fleet. Cloudflare hosts the API, dashboard,
D1, R2, Queue, Durable Object and schedules. k6 and Chromium execute on runner containers.

## 1. Cloudflare control plane

From `adtest-engine/`:

```bash
cd control-plane
npm ci
npx wrangler d1 create adtest                 # copy database_id into wrangler.toml
npx wrangler r2 bucket create adtest-reports
npx wrangler queues create adtest-jobs
for s in ADMIN_PASSWORD SESSION_SECRET RUNNER_TOKEN CREDENTIALS_KEY; do npx wrangler secret put "$s"; done
npm run deploy                                # applies all numbered D1 migrations, then deploys the Worker
```

Optional Siemens Link Checker connection:

```bash
npx wrangler secret put SIEMENS_LINK_CHECKER_URL
npx wrangler secret put SIEMENS_LINK_CHECKER_TOKEN
```

The Siemens service must be privately deployed with authentication and public-only egress restrictions.
See [SIEMENS-LINK-CHECKER.md](SIEMENS-LINK-CHECKER.md).

## 2. Local runner fleet

After cloning, initialize the pinned k6 source:

```bash
git submodule update --init --recursive upstream/k6
```

From `adtest-engine/`:

```bash
export CONTROL_PLANE_URL=https://<your-worker-host>
export RUNNER_TOKEN=<the RUNNER_TOKEN secret>
export RUNNER_REGION=local
docker compose up --build
```

The browser-probe container persists per-link Playwright profiles in the `probe-profiles` volume.
It uses the generated compatibility profiles through documented Playwright context options. The
browser's automation state remains visible and requests retain the AdTest automation label.

### k6 mitmproxy diagnostics

k6 traffic inspection is available in both HTTP and browser modes. It is deliberately opt-in because
a proxy adds latency and reduces maximum throughput; do not enable it for benchmark-grade latency
numbers unless proxy overhead is part of the test.

```bash
ADTEST_K6_MITM=1 docker compose up --build
```

When enabled, the runner starts a local mitmproxy process, routes k6 target requests through it,
writes a HAR and JSONL flow log, then uploads the HAR to R2. The run's Performance Analytics row
shows a **HAR** link. The collector host is excluded from HTTP-mode capture. mitmproxy validates
upstream TLS; k6 trusts the local mitmproxy CA for the diagnostic session. Browser mode uses
Chromium's local-proxy certificate exception only while mitmproxy performs upstream verification.

## 3. Multi-region runner fleet (Fly.io)

The deployment script creates one app per region and runner type. Browser-probe apps mount a
persistent Fly volume at `/app/.profiles`, so per-link cookies and storage survive restarts.

### Deploy from GitHub Actions

Add these repository Actions secrets:

- `FLY_API_TOKEN`: Fly.io deploy token.
- `ADTEST_CONTROL_PLANE_URL`: deployed Cloudflare Worker URL.
- `ADTEST_RUNNER_TOKEN`: same value as the Worker `RUNNER_TOKEN` secret.

Set the repository Actions variable `ADTEST_DEPLOY_RUNNERS=true` to deploy automatically after changes to the runner deployment files are merged to `main`. The workflow deploys k6 and browser-probe runners in `sjc iad lhr fra sin nrt`; it requires the three secrets listed above. Keep `ADTEST_DEPLOY_RUNNERS` unset/false until the Fly token and Cloudflare runner credentials are configured. Set `K6_MITM=1` only for diagnostic HAR capture; leave it at `0` for normal performance runs. The script validates every requested region against `fly platform regions` before deploying. Johannesburg (`jnb`) can be added manually while Fly still lists it, but Fly announced that JNB workloads will be consolidated into Frankfurt beginning February 2027. The local Fly command below is also available.

The same deployment can be run locally with `flyctl` authenticated:

```bash
cd adtest-engine
export CONTROL_PLANE_URL=https://<your-worker-host>
export RUNNER_TOKEN=<the RUNNER_TOKEN secret>
REGIONS="jnb iad lhr fra sin" KINDS="k6 probe" K6_MITM=0 ./deploy/deploy-runners.sh
```

The Fly templates are `deploy/fly-k6-runner.toml` and `deploy/fly-browser-probe.toml`. The deployment script creates one 1 GB encrypted volume per browser-probe region; Fly bills provisioned volume capacity separately from compute.
Every runner registers and heartbeats every 60 seconds. The dashboard's **Operations → Infrastructure**
view reports actual registered regions, online/offline state and completed jobs. A region is only
reported when a runner is physically deployed there; it is never simulated.

## 4. Dashboard operations

- **Smartlink Intelligence → Link Registry**: register a link, run a normal check or queue a browser probe.
- **Smartlink Intelligence → Browser Probe Reports**: inspect probe status, region, load/LCP, blocked requests,
  report JSON and HAR downloads.
- **Operations → Infrastructure**: verify runner heartbeats and geographic coverage.
- **Performance analytics**: open the run summary and, when k6 mitmproxy capture was enabled, download its HAR.

## 5. CI validation

The `AdTest Engine CI` workflow type-checks the Cloudflare Worker, applies migrations to local D1,
runs generated browser-profile proofs, builds both runner images, and runs a k6-to-mitmproxy smoke test.
A successful image build is not a substitute for deploying actual regional runners; verify their
heartbeats in Infrastructure after deployment.

## 6. End-to-end checks

- Sign in to the Worker with `ADMIN_PASSWORD`.
- Register an authorised target and complete the configured ownership/permission workflow.
- Create and run a k6 campaign; verify the runner appears online and the run completes.
- Register a Smartlink and queue a browser probe; verify its report and HAR appear in Browser Probe Reports.
- Enable `ADTEST_K6_MITM=1` for a diagnostic run and confirm the k6 HAR link appears in Performance Analytics.
