# Browser-probe runner on Contabo

One Contabo VPS per region. Each runner polls the Cloudflare control plane and records the
location you declare in `RUNNER_REGION`, so pick a real, distinct location per VPS.

## 1. Provision
- Ubuntu 24.04 (22.04 also works), 2 vCPU / 4 GB RAM minimum (Chromium needs headroom).
- Add your SSH public key. Disable password login (`PasswordAuthentication no` in sshd).
- Note the public IP. No inbound ports are needed beyond SSH.

## 2. Configure
```bash
git clone <repo-url> && cd <repo>/adtest-engine/deploy/contabo
cp env.example .env && chmod 600 .env
$EDITOR .env        # CONTROL_PLANE_URL, RUNNER_TOKEN, RUNNER_REGION
```
`RUNNER_TOKEN` must match the control plane secret (`wrangler secret put RUNNER_TOKEN`).

## 3. Deploy
```bash
sudo ./bootstrap.sh
docker compose logs -f probe     # expect "worker" lines polling the control plane
```

## 4. Verify
- In the dashboard, the runner appears with the region from `RUNNER_REGION`.
- Queue a probe; a result is stored with `runner:<RUNNER_REGION>`.

## Operate
- Update: `git pull && docker compose --env-file .env up -d --build`
- Stop: `docker compose down` (profiles persist in the `probe-profiles` volume)
- Remove a runner: stop it, then delete the VPS.

## Notes
- `seccomp=unconfined` is set so Chromium's sandbox works under Docker. Remove it if your Docker
  setup runs Chromium without that need.
- Probes are labelled automation. Only probe sites you are authorised to test, as the project's
  scope requires.
- Contabo has no managed Docker; this bundle installs Docker itself via `get.docker.com`.
