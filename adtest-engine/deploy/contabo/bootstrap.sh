#!/usr/bin/env bash
# Idempotent setup for a fresh Ubuntu 22.04/24.04 Contabo VPS.
# Run as root from the adtest-engine/deploy/contabo directory:  sudo ./bootstrap.sh
set -euo pipefail
cd "$(dirname "$0")"

[ "$(id -u)" -eq 0 ] || { echo "run as root" >&2; exit 1; }
[ -f .env ] || { echo "missing .env: cp env.example .env and fill it in" >&2; exit 1; }
grep -q '^REPLACE' .env && { echo ".env still has REPLACE placeholders" >&2; exit 1; }

apt-get update -y
apt-get install -y ca-certificates curl ufw
if ! command -v docker >/dev/null; then curl -fsSL https://get.docker.com | sh; fi
systemctl enable --now docker

# Firewall: SSH only. The runner never accepts inbound connections.
ufw default deny incoming
ufw default allow outgoing
ufw allow OpenSSH
ufw --force enable

docker compose --env-file .env up -d --build
docker compose ps
echo "Done. Follow logs with: docker compose logs -f probe"
