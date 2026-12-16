#!/usr/bin/env bash
# Deploy the runner fleet across multiple regions on Fly.io.
# One app per region per kind, so each runner reports its real region as the measured location.
#
#   CONTROL_PLANE_URL=https://<worker> RUNNER_TOKEN=<token> \
#     REGIONS="sjc iad lhr fra sin nrt" KINDS="k6 probe" ./deploy/deploy-runners.sh
#
# Requires: flyctl, authenticated (`fly auth login`). Run from the adtest-engine/ directory.
set -euo pipefail
: "${CONTROL_PLANE_URL:?set CONTROL_PLANE_URL}"; : "${RUNNER_TOKEN:?set RUNNER_TOKEN}"
REGIONS=${REGIONS:-"sjc iad lhr fra sin nrt"}
KINDS=${KINDS:-"k6 probe"}
K6_MITM=${K6_MITM:-0} # 1 enables diagnostic proxy capture; it adds overhead and is not a benchmark default
root="$(cd "$(dirname "$0")/.." && pwd)"
available_regions="$(fly platform regions | awk 'length($1)==3 {print $1}')"
for region in $REGIONS; do
  if ! printf '%s\n' "$available_regions" | grep -Fxq "$region"; then
    echo "Fly region $region is not currently deployable. Available regions: $available_regions" >&2
    exit 1
  fi
done

deploy_one() {
  local kind="$1" region="$2"
  local app="adtest-${kind}-${region}"
  local cfg df context
  if [ "$kind" = "probe" ]; then cfg="$root/deploy/fly-browser-probe.toml"; context="$root/browser-probe"; df="$context/Dockerfile"; else cfg="$root/deploy/fly-k6-runner.toml"; context="$root"; df="$root/runner/Dockerfile"; fi
  echo "==> $app in $region"
  fly apps create "$app" 2>/dev/null || true
  if [ "$kind" = "probe" ]; then
    if ! fly volumes list -a "$app" --json 2>/dev/null | grep -q '"name"[[:space:]]*:[[:space:]]*"probe_profiles"'; then
      fly volumes create probe_profiles --region "$region" --size 1 -a "$app" --yes
    fi
  fi
  local secrets=(CONTROL_PLANE_URL="$CONTROL_PLANE_URL" RUNNER_TOKEN="$RUNNER_TOKEN" RUNNER_REGION="$region")
  for name in CHASE_TEST_EMAIL_DOMAIN CHASE_INBOX_API_URL CHASE_INBOX_API_TOKEN CHASE_VAULT_KEY; do
    if [ -n "${!name:-}" ]; then secrets+=("$name=${!name}"); fi
  done
  fly secrets set "${secrets[@]}" -a "$app" >/dev/null
  fly deploy "$context" -a "$app" -c "$cfg" --dockerfile "$df" --regions "$region" --env RUNNER_REGION="$region" --env ADTEST_K6_MITM="$K6_MITM" --now
}

for region in $REGIONS; do
  for kind in $KINDS; do
    case "$kind" in k6|probe) deploy_one "$kind" "$region" ;; *) echo "unknown kind $kind" >&2 ;; esac
  done
done
echo "Done. Check the dashboard → Infrastructure for registered runners per region."
