# Mode A — control-plane integration and deployment

The autonomous browser agent now shares the existing browser-probe worker fleet. It is no longer a standalone CLI-only path.

## Deploy sequence

1. Apply the D1 migration with the other control-plane migrations:
   `cd adtest-engine/control-plane && npm run db:migrate`
2. Deploy the control plane.
3. Deploy/redeploy the browser-probe runner image. The existing worker loop polls autonomous jobs first, then continues to poll smartlink probe jobs.
4. In the Chase dashboard, open **Autonomous agents**.

The browser runner uses its existing `CONTROL_PLANE_URL` and `RUNNER_TOKEN`. Account-creation journeys additionally need:
- `CHASE_TEST_EMAIL_DOMAIN` — a domain you operate and have configured for aliases/catch-all.
- `CHASE_INBOX_API_URL` and `CHASE_INBOX_API_TOKEN` — authenticated inbox API returning `{ "messages": [{ "id", "subject", "text", "html", "received_at" }] }`.
- `CHASE_VAULT_KEY` — base64-encoded random 32-byte key used for AES-256-GCM credential encryption.

Generate a vault key using `openssl rand -base64 32`. Keep it in Fly secrets or another secret manager; never put it in source control. `deploy/deploy-runners.sh` passes these optional environment values to probe runners when supplied. If they are not configured, non-account journeys can still run, while account creation fails closed.

## Dashboard workflow

- Register a target under **Traffic simulator**.
- Serve the generated token at `/.well-known/adtest-verify.txt` and use **Verify**.
- Open **Autonomous agents**.
- Supply the written authorisation reference, expiry, exact verified origins, limits and journey JSON.
- Queue the run. The browser runner leases it, executes it, uploads evidence and screenshots to R2, and marks the run complete.
- Review JSON evidence and screenshot links in the run history. The Stop control sets a coordinator stop flag checked by the agent between journey steps.

## API surface

Admin session:
- `POST /api/autonomous/runs` — validate scope against verified targets and queue a journey.
- `GET /api/autonomous/runs` — list recent jobs.
- `GET /api/autonomous/runs/:id/report` — read JSON evidence.
- `GET /api/autonomous/runs/:id/artifacts/:name` — read evidence or screenshot.
- `POST /api/autonomous/runs/:id/stop` — request stop.

Runner bearer token:
- `POST /api/runner/autonomous-lease`
- `POST /api/runner/autonomous-heartbeat`
- `PUT /api/runner/autonomous-artifact/:id/:name`
- `POST /api/runner/autonomous-complete`

The coordinator maintains a separate autonomous queue from the existing k6 run queue. Autonomous runs do not enter the k6 visit/cost pipeline and cannot create ad impressions or clicks. All evidence identifies automation and synthetic activity.

## Scope and challenge handling

The control plane requires exact HTTPS origins (HTTP is allowed only for localhost labs), each already verified in Chase's authorised-target registry. Run scopes expire and cap steps, runtime and test-account count. The runner independently validates the same scope and intercepts cross-origin requests.

CAPTCHA/verification detection returns `verification_required`; it does not bypass or solve the challenge. Email verification reads only the configured owned-domain inbox and follows only links on an authorised origin. No stealth or webdriver hiding is used.
