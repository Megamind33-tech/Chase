#!/usr/bin/env bash
# Deploy the runner fleet across multiple regions on Fly.io.
# One app per region per kind, so each runner reports its real region as the measured location.
#
#   CONTROL_PLANE_URL=https://<worker> RUNNER_TOKEN=<token> \
#     REGIONS="iad lhr fra sin" KINDS="k6 probe" ./deploy/deploy-runners.sh
#
# Requires: flyctl, authenticated (`fly auth login`). Run from the adtest-engine/ directory.
set -euo pipefail
: "${CONTROL_PLANE_URL:?set CONTROL_PLANE_URL}"; : "${RUNNER_TOKEN:?set RUNNER_TOKEN}"
REGIONS=${REGIONS:-"iad lhr fra sin"}
KINDS=${KINDS:-"k6 probe"}
root="$(cd "$(dirname "$0")/.." && pwd)"

deploy_one() {
  local kind="$1" region="$2"
  local app="adtest-${kind}-${region}"
  local cfg df
  if [ "$kind" = "probe" ]; then cfg="$root/deploy/fly-browser-probe.toml"; df="browser-probe/Dockerfile"; else cfg="$root/deploy/fly-k6-runner.toml"; df="runner/Dockerfile"; fi
  echo "==> $app in $region"
  fly apps create "$app" 2>/dev/null || true
  local secrets=(CONTROL_PLANE_URL="$CONTROL_PLANE_URL" RUNNER_TOKEN="$RUNNER_TOKEN" RUNNER_REGION="$region")
  for name in CHASE_TEST_EMAIL_DOMAIN CHASE_INBOX_API_URL CHASE_INBOX_API_TOKEN CHASE_VAULT_KEY; do
    if [ -n "${!name:-}" ]; then secrets+=("$name=${!name}"); fi
  done
  fly secrets set "${secrets[@]}" -a "$app" >/dev/null
  fly deploy -a "$app" -c "$cfg" --dockerfile "$df" --regions "$region" --env RUNNER_REGION="$region" --now
}

for region in $REGIONS; do
  for kind in $KINDS; do
    case "$kind" in k6|probe) deploy_one "$kind" "$region" ;; *) echo "unknown kind $kind" >&2 ;; esac
  done
done
echo "Done. Check the dashboard → Infrastructure for registered runners per region."
