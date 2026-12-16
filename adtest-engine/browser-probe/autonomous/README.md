# Autonomous authorised browser agent — Mode A

This module executes predefined customer-journey QA workflows autonomously inside a time-limited, origin-allowlisted written authorisation scope. It is not a synthetic-ad-traffic generator. Automation is disclosed and navigator.webdriver is not altered.

## Environment
- CHASE_TEST_EMAIL_DOMAIN: a domain you control for test aliases.
- CHASE_VAULT_KEY: base64-encoded random 32-byte AES-256-GCM key.
- CHASE_INBOX_API_URL and CHASE_INBOX_API_TOKEN: authenticated inbox API for that domain. Expected response: { "messages": [{ "id", "subject", "text", "html", "received_at" }] }.
- CHASE_HEADLESS=0 runs headed where a display exists; unattended workers default to headless.
- Generate a vault key with openssl rand -base64 32.

## Journey configuration
A JSON file contains runId, scope and journey. Scope requires authorised=true, an authorization_ref, future expires_at, exact allowed_origins and limits for max_steps, max_runtime_seconds and max_accounts. Journey steps support goto, click, fill, select, check, wait, assertText, assertVisible and screenshot. Use $TEST_EMAIL and $TEST_PASSWORD in fill values after enabling create_test_account.

Run with npm run autonomous -- ./journey.json. Evidence and encrypted identity vault are written under artifacts/<runId>/.

## Guardrails
CAPTCHA and third-party verification challenges return verification_required; no bypass, token injection or solving is attempted. Email verification reads only the configured owned-domain inbox and follows only links on authorised origins. Out-of-scope navigation is refused. The agent never clicks ads, manufactures impressions or reports synthetic activity as genuine users or revenue.
