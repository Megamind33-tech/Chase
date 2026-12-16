#!/usr/bin/env bash
# End-to-end proof of concept against a locally emulated Cloudflare stack (wrangler dev)
# Prereqs: wrangler dev on :8787, k6 binary at $K6_BIN. Starts the lab site itself.
set -euo pipefail
CP=${CP:-http://localhost:8787}; J=$(mktemp); C=$(mktemp)
VISITS=${VISITS:-1000}; VUS=${VUS:-50}; MODE=${MODE:-http}
call(){ curl -sf -b "$C" -c "$C" -H 'content-type: application/json' "$@"; }
call -X POST $CP/api/login -d "{\"password\":\"${ADMIN_PASSWORD:-dev-password}\"}" >/dev/null
TOKEN=$(call -X POST $CP/api/targets -d '{"host":"127.0.0.1:8788","note":"local lab"}' | node -pe 'JSON.parse(require("fs").readFileSync(0)).verify_token')
pkill -f lab-site/server.mjs || true; VERIFY_TOKEN=$TOKEN node "$(dirname "$0")/../lab-site/server.mjs" >/dev/null 2>&1 & sleep 1
call -X POST "$CP/api/targets/127.0.0.1%3A8788/verify"; echo
CID=$(call -X POST $CP/api/campaigns -d "{\"name\":\"PoC $MODE $VISITS\",\"target_url\":\"http://127.0.0.1:8788/\",\"mode\":\"$MODE\",\"vus\":$VUS,\"visits_target\":$VISITS,\"duration_s\":600,
  \"profile\":{\"pages\":[\"/\"],\"think_time_s\":${THINK:-0.2},\"viewport\":\"${VIEWPORT:-desktop}\",\"ad_request_pattern\":\"lab-adtag\"}}" | node -pe 'JSON.parse(require("fs").readFileSync(0)).id')
call -X POST $CP/api/campaigns/$CID/run; echo
sleep 3   # let the Queue consumer hand the run to the Durable Object
CONTROL_PLANE_URL=$CP RUNNER_TOKEN=${RUNNER_TOKEN:-dev-runner-token} ALLOW_HTTP_TARGETS=1 node "$(dirname "$0")/../runner/runner.mjs" --once
echo "--- run record (D1)"; call $CP/api/runs | node -pe 'const r=JSON.parse(require("fs").readFileSync(0))[0]; JSON.stringify(r,null,1)'
echo "--- synthetic events (D1)"; call $CP/api/runs/$(call $CP/api/runs | node -pe 'JSON.parse(require("fs").readFileSync(0))[0].id')/events; echo
echo "--- lab site requests served: $(curl -s http://127.0.0.1:8788/__stats)"
