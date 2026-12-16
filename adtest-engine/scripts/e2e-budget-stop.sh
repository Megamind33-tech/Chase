#!/usr/bin/env bash
# Proves automatic suspension: a large run is started, then the daily budget is lowered to just
# above today's spend. The control plane must stop the run mid-flight and block new runs.
set -euo pipefail
CP=${CP:-http://localhost:8787}
C=$(mktemp)
call(){ curl -sf -b "$C" -c "$C" -H 'content-type: application/json' "$@"; }
jget(){ node -e 'let s="";process.stdin.on("data",d=>s+=d).on("end",()=>{const o=JSON.parse(s);console.log(eval("o"+process.argv[1]))})' "$1"; }

call -X POST "$CP/api/login" -d "{\"password\":\"${ADMIN_PASSWORD:-dev-password}\"}" >/dev/null
SPENT=$(call "$CP/api/costs" | jget '.budget.spentToday')
LIMIT=$(node -e "console.log(($SPENT+0.004).toFixed(4))")
echo "spent today=$SPENT; limit will be lowered to $LIMIT once the run starts"
CID=$(call -X POST "$CP/api/campaigns" -d '{"name":"Budget stop test","target_url":"http://127.0.0.1:8788/","mode":"http","vus":40,"visits_target":50000,"duration_s":600,"daily_visit_cap":100000,"profile":{"think_time_s":0.1}}' | jget '.id')
call -X PUT "$CP/api/settings" -d '{"daily_budget_usd":"100"}' >/dev/null
call -X POST "$CP/api/campaigns/$CID/run"; echo
sleep 3
call -X PUT "$CP/api/settings" -d "{\"daily_budget_usd\":\"$LIMIT\"}" >/dev/null
CONTROL_PLANE_URL=$CP RUNNER_TOKEN=${RUNNER_TOKEN:-dev-runner-token} ALLOW_HTTP_TARGETS=1 node runner/runner.mjs --once 2>&1 | grep -E 'job|STOP' || true
call "$CP/api/runs" | node -e 'let s="";process.stdin.on("data",d=>s+=d).on("end",()=>{const r=JSON.parse(s)[0];console.log(`run: status=${r.status} visits=${r.visits}/50000 cost=$${r.cost_usd} reason=${r.stop_reason}`)})'
echo "next run attempt:"
call -X POST "$CP/api/campaigns/$CID/run"; echo
call "$CP/api/costs"; echo
