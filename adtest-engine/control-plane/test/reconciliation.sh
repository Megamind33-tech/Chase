#!/usr/bin/env bash
# Reconciliation: import provider reports + first-party analytics, then check the variance/flags.
set -euo pipefail
CP=${CP:-http://localhost:8787}; C=$(mktemp)
call(){ curl -s -b "$C" -c "$C" -H 'content-type: application/json' "$@"; }
pass=0; failn=0
chk(){ if node -e "process.exit(($2)?0:1)"; then echo "PASS $1"; pass=$((pass+1)); else echo "FAIL $1 -> $3"; failn=$((failn+1)); fi; }
call -X POST "$CP/api/login" -d '{"password":"dev-password"}' >/dev/null
D1=$(date -u -d '-1 day' +%F); D2=$(date -u -d '-2 day' +%F); D3=$(date -u -d '-3 day' +%F)
# Provider reports: D1 healthy, D2 a leak (reported far below first-party), D3 provider reported but no first-party
call -X POST "$CP/api/integrations/propellerads/import-csv" --data-binary "date,impressions,clicks,revenue_usd
$D1,10000,100,10
$D2,4000,40,4
$D3,8000,80,8" >/dev/null
# First-party: use publisher-measured impressions, not ad requests. D1 matches, D2 has a 60% discrepancy, D4 has activity but no provider report.
D4=$(date -u -d '-4 day' +%F)
FP=$(call -X POST "$CP/api/firstparty/propellerads/import-csv" --data-binary "date,sessions,ad_requests,impressions,clicks
$D1,9500,10200,10000,105
$D2,9000,10000,10000,95
$D4,5000,5200,5200,50")
chk "first-party CSV imported (3 rows)" "JSON.parse('$FP').imported===3" "$FP"
R=$(call "$CP/api/reconciliation?network=propellerads&days=10")
echo "$R" | node -e 'const r=JSON.parse(require("fs").readFileSync(0));console.log("  rows:",r.rows.map(x=>x.date+" "+x.status+" impDelta="+x.impDelta).join(" | "))'
chk "healthy day reconciled" "$R.rows.find(x=>x.date==='$D1').status==='reconciled'" "$R"
chk "leak day flagged under_reported (critical)" "(()=>{const x=$R.rows.find(r=>r.date==='$D2');return x.status==='under_reported'&&x.severity==='critical'&&x.impDelta<=-25})()" "$R"
chk "provider-only day flagged no_first_party" "$R.rows.find(x=>x.date==='$D3').status==='no_first_party'" "$R"
chk "first-party-only day flagged no_report (warning)" "(()=>{const x=$R.rows.find(r=>r.date==='$D4');return x.status==='no_report'&&x.severity==='warning'})()" "$R"
chk "summary counts a leak" "$R.totals.leaks>=1 && $R.summary[0].impression_variance_pct<0" "$R"
chk "revenue kept per currency, not summed across" "typeof $R.summary[0].revenue_by_currency==='object'" "$R"
echo "$pass passed, $failn failed"; [ "$failn" = 0 ]
