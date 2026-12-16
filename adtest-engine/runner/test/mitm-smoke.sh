#!/usr/bin/env bash
set -euo pipefail
ROOT="$(cd "$(dirname "$0")/.." && pwd)"
TMP="$(mktemp -d)"
SERVER_PID=""
MITM_PID=""
cleanup() {
  if [ -n "$MITM_PID" ]; then kill -INT "$MITM_PID" 2>/dev/null || true; fi
  if [ -n "$SERVER_PID" ]; then kill "$SERVER_PID" 2>/dev/null || true; fi
  if [ -n "$MITM_PID" ]; then wait "$MITM_PID" 2>/dev/null || true; fi
  if [ -n "$SERVER_PID" ]; then wait "$SERVER_PID" 2>/dev/null || true; fi
  rm -rf "$TMP"
}
trap cleanup EXIT

mkdir -p "$TMP/www" "$TMP/conf"
printf 'AdTest mitmproxy smoke test\n' > "$TMP/www/index.html"
python3 -m http.server 18080 --bind 0.0.0.0 --directory "$TMP/www" >"$TMP/http.log" 2>&1 &
SERVER_PID=$!
"$MITMDUMP" --listen-host 127.0.0.1 --listen-port 18081 -q \
  --set "hardump=$TMP/network.har" --set "confdir=$TMP/conf" \
  -s "$ROOT/mitm_k6.py" --set "adtest_log=$TMP/flows.jsonl" >"$TMP/mitm.log" 2>&1 &
MITM_PID=$!

python3 - "$TMP/conf/mitmproxy-ca-cert.pem" <<'PY'
import socket, sys, time, os
cert = sys.argv[1]
for _ in range(100):
    try:
        with socket.create_connection(("127.0.0.1", 18081), timeout=.2):
            if os.path.exists(cert):
                raise SystemExit(0)
    except OSError:
        pass
    time.sleep(.1)
raise SystemExit("mitmproxy did not become ready")
PY

cat > "$TMP/http-smoke.js" <<'JS'
import http from 'k6/http';
import { check } from 'k6';
export default function () {
  const response = http.get('http://adtest-proxy.test:18080/');
  check(response, { 'HTTP fixture returns 200 through mitmproxy': r => r.status === 200 });
}
JS
HTTP_PROXY=http://127.0.0.1:18081 HTTPS_PROXY=http://127.0.0.1:18081 \
NO_PROXY= no_proxy= SSL_CERT_FILE="$TMP/conf/mitmproxy-ca-cert.pem" \
  "$K6_BIN" run --quiet "$TMP/http-smoke.js"

cat > "$TMP/browser-smoke.js" <<'JS'
import { browser } from 'k6/browser';
import { check } from 'k6';
export const options = {
  scenarios: { browser: { executor: 'shared-iterations', vus: 1, iterations: 1,
    options: { browser: { type: 'chromium' } } } },
};
export default async function () {
  const context = await browser.newContext();
  const page = await context.newPage();
  const response = await page.goto('http://adtest-proxy.test:18080/');
  check(response, { 'browser fixture returns 200 through mitmproxy': r => !!r && r.status() === 200 });
  await context.close();
}
JS
K6_BROWSER_ARGS='no-sandbox,disable-dev-shm-usage,proxy-server=127.0.0.1:18081,proxy-bypass-list=<-loopback>,ignore-certificate-errors' \
  "$K6_BIN" run --quiet "$TMP/browser-smoke.js"

kill -INT "$MITM_PID"
wait "$MITM_PID" || true
MITM_PID=""
test -s "$TMP/network.har"
grep -q 'adtest-proxy.test:18080' "$TMP/flows.jsonl"
echo "PASS k6 HTTP and browser traffic traversed mitmproxy; HAR and flow log were written."
