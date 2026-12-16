#!/usr/bin/env bash
# Contract test: the Worker's Ad Manager adapter runs against test/admanager-mock.mjs
# through the real API path (encrypted credentials in D1 -> sync -> revenue_reports + sync log).
# Prereq: `npm run dev` on :8787 with CREDENTIALS_KEY in .dev.vars.
set -euo pipefail
cd "$(dirname "$0")"
CP=${CP:-http://localhost:8787}
T=$(mktemp -d)
C="$T/cookies"
openssl genpkey -algorithm RSA -pkeyopt rsa_keygen_bits:2048 -out "$T/key.pem" 2>/dev/null
openssl pkey -in "$T/key.pem" -pubout -out "$T/pub.pem"
SA=$(node -e 'const fs=require("fs");console.log(JSON.stringify(JSON.stringify({type:"service_account",client_email:"adtest@test.iam.gserviceaccount.com",private_key:fs.readFileSync(process.argv[1],"utf8")})))' "$T/key.pem")
PUBKEY="$T/pub.pem" node admanager-mock.mjs > "$T/mock.log" 2>&1 &
MOCK=$!
trap 'kill $MOCK 2>/dev/null' EXIT
sleep 1
call(){ curl -s -b "$C" -c "$C" -H 'content-type: application/json' "$@"; }
pass=0; failn=0
check(){ if node -e "process.exit(($2)?0:1)"; then echo "PASS $1"; pass=$((pass+1)); else echo "FAIL $1"; failn=$((failn+1)); fi; }

call -X POST "$CP/api/login" -d '{"password":"dev-password"}' >/dev/null
R=$(call -X PUT "$CP/api/integrations/admanager" -d "{\"enabled\":true,\"config\":{\"network_code\":\"123456\",\"currency\":\"USD\",\"service_account_json\":$SA,\"api_base\":\"http://127.0.0.1:8790\",\"token_url\":\"http://127.0.0.1:8790/token\"}}")
check "config saved and marked configured" "JSON.parse('$R').configured===true"

R=$(call -X POST "$CP/api/integrations/admanager/sync" -d '{"start":"2026-12-10","end":"2026-12-12"}')
echo "  sync -> $R"
check "sync imported 3 rows across 2 pages" "JSON.parse('$R').imported===3"

REV=$(call "$CP/api/revenue")
check "revenue rows stored with micros converted" "(()=>{const r=$REV.filter(x=>x.network==='admanager');const d=r.find(x=>x.date==='2026-12-11');return r.length===3&&d.impressions===16011&&d.clicks===38&&Math.abs(d.revenue_usd-19.1055)<1e-9&&d.source==='admanager_api'})()"

ST=$(call "$CP/api/integrations")
check "status ok with last_success_at" "(()=>{const a=$ST.find(x=>x.id==='admanager');return a.status==='ok'&&!!a.last_success_at&&a.last_error===null})()"

# Credentials must not be readable in D1 or returned by the API.
DBV=$(cd .. && npx wrangler d1 execute adtest --local --json --command "SELECT config FROM integrations WHERE network='admanager'" 2>/dev/null)
check "credentials encrypted at rest" "$DBV[0].results[0].config.startsWith('enc:v1:') && !JSON.stringify($DBV).includes('PRIVATE KEY')"
check "API never returns credentials" "!JSON.stringify($ST).includes('PRIVATE KEY') && !JSON.stringify($ST).includes('123456')"

# Error path: wrong network code -> 403 from the API -> error recorded, last_success_at kept.
call -X PUT "$CP/api/integrations/admanager" -d '{"enabled":true,"config":{"network_code":"999"}}' >/dev/null
R=$(call -X POST "$CP/api/integrations/admanager/sync" -d '{"start":"2026-12-10","end":"2026-12-12"}')
echo "  sync -> $R"
check "permission error surfaced" "$R.error.includes('403')"
ST=$(call "$CP/api/integrations")
check "status error, last success preserved" "(()=>{const a=$ST.find(x=>x.id==='admanager');return a.status==='error'&&a.last_error.includes('403')&&!!a.last_success_at})()"
H=$(call "$CP/api/integrations/admanager/history")
check "sync history has 1 ok + 1 failed" "$H.length===2&&$H[0].ok===0&&$H[1].ok===1&&$H[1].rows===3"

echo "mock saw: $(curl -s http://127.0.0.1:8790/__log)"
echo "$pass passed, $failn failed"
[ "$failn" = 0 ]
