#!/usr/bin/env node
// AdTest runner: leases jobs from the Cloudflare control plane and executes them with an
// UNMODIFIED k6 binary. Live progress + remote stop use k6's built-in REST API.
import { spawn } from 'node:child_process'; import fs from 'node:fs'; import os from 'node:os'; import path from 'node:path';

const CP = process.env.CONTROL_PLANE_URL || 'http://127.0.0.1:8787';
const TOKEN = process.env.RUNNER_TOKEN; const K6 = process.env.K6_BIN || 'k6';
const ID = process.env.RUNNER_ID || `${os.hostname()}-${process.pid}`;
const REGION = process.env.RUNNER_REGION || 'unspecified';
const ONCE = process.argv.includes('--once');
const ALLOW_HTTP = process.env.ALLOW_HTTP_TARGETS === '1';   // dev only (local lab site)
const here = path.dirname(new URL(import.meta.url).pathname);
const log = (...a) => console.log(new Date().toISOString(), ...a);
const sleep = ms => new Promise(r => setTimeout(r, ms));

async function cp(p, body) {
  const r = await fetch(CP + p, { method: 'POST', headers: { authorization: `Bearer ${TOKEN}`, 'content-type': 'application/json' }, body: JSON.stringify(body) });
  if (!r.ok) throw new Error(`${p} ${r.status} ${await r.text()}`); return r.json();
}

async function verifyTarget(job) {
  const u = new URL(job.target_url);
  if (u.protocol !== 'https:' && !ALLOW_HTTP) throw new Error('non-https target refused');
  if (!job.verify_token) throw new Error('target not authorised');
  const r = await fetch(`${u.origin}/.well-known/adtest-verify.txt`, { redirect: 'manual' });
  if (!r.ok || (await r.text()).trim() !== job.verify_token) throw new Error(`ownership verification failed for ${u.host}`);
}

async function k6api(port, p, init) { try { const r = await fetch(`http://127.0.0.1:${port}${p}`, init); return r.ok ? r.json() : null; } catch { return null; } }
const metric = (m, k = 'count') => m?.data?.attributes?.sample?.[k] ?? 0;

async function runJob(job) {
  await verifyTarget(job);
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'adtest-')); const summary = path.join(dir, 'summary.json');
  const port = 6565 + Math.floor(Math.random() * 1000);
  const script = path.join(here, 'scripts', job.mode === 'browser' ? 'browser-visit.js' : 'http-visit.js');
  // Generate unique visitor identities for this run
  const { generateVisitorPool } = await import('./identity.mjs');
  const visitorPool = generateVisitorPool(job.runId, Math.min(job.vus * 3, 500)); // 3x VUs for rotation
  const poolFile = path.join(dir, 'visitors.json');
  fs.writeFileSync(poolFile, JSON.stringify(visitorPool));
  const t0 = Date.now(); let stopReason = null;
  const k6 = spawn(K6, ['run', '--quiet', '--address', `127.0.0.1:${port}`, '--summary-export', summary, script],
    { env: { ...process.env, ADTEST_JOB: JSON.stringify(job), ADTEST_VISITORS: poolFile }, stdio: ['ignore', 'inherit', 'inherit'] });
  const done = new Promise(r => k6.on('exit', code => r(code)));
  const hb = setInterval(async () => {
    const it = await k6api(port, '/v1/metrics/adtest_visit');
    try {
      const res = await cp('/api/runner/heartbeat', { runId: job.runId, visits: metric(it), elapsed_s: (Date.now() - t0) / 1000 });
      if (res.stop && !stopReason) {
        stopReason = res.reason || 'stop requested'; log('STOP:', stopReason);
        await k6api(port, '/v1/status', { method: 'PATCH', headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ data: { type: 'status', id: 'default', attributes: { stopped: true } } }) });
      }
    } catch (e) { log('heartbeat error', e.message); }
  }, 3000);
  const code = await done; clearInterval(hb);
  const s = fs.existsSync(summary) ? JSON.parse(fs.readFileSync(summary, 'utf8')) : { metrics: {} };
  const M = s.metrics, c = n => M[n]?.count ?? 0;
  const metrics = {
    visits: c('adtest_visit'), iterations: c('iterations'), http_reqs: c('http_reqs'), http_failed: Math.round((M.http_req_failed?.value ?? 0) * c('http_reqs')),
    p95_ms: M.http_req_duration?.['p(95)'] ?? null, page_ok: c('adtest_page_ok'), page_fail: c('adtest_page_fail'),
    ad_containers_rendered: c('adtest_ad_rendered') || c('adtest_ad_containers'), ad_request_failures: c('adtest_ad_request_failures'),
    synthetic_impressions_sent: c('adtest_synthetic_impressions'), lcp_p90_ms: M.browser_web_vital_lcp?.['p(90)'] ?? M.browser_web_vital_lcp?.avg ?? null,
    elapsed_s: (Date.now() - t0) / 1000, k6_exit_code: code,
  };
  // 99 = thresholds crossed (still a completed test). Zero successful visits = failed.
  const status = stopReason ? 'stopped' : (code === 0 || code === 99) && metrics.visits > 0 ? 'succeeded' : 'failed';
  return { status, stop_reason: stopReason, metrics, k6_summary: s };
}

async function main() {
  if (!TOKEN) throw new Error('RUNNER_TOKEN required');
  log(`runner ${ID} (${REGION}) → ${CP}`);
  await cp('/api/runner/register', { runnerId: ID, kind: 'k6', region: REGION, version: '1.0' }).catch(() => {});
  const beat = setInterval(() => cp('/api/runner/register', { runnerId: ID, kind: 'k6', region: REGION }).catch(() => {}), 60000);
  if (ONCE) clearInterval(beat);
  for (;;) {
    let job = null;
    try { ({ job } = await cp('/api/runner/lease', { runnerId: ID, region: REGION })); } catch (e) { log('lease error', e.message); }
    if (job) {
      log(`job ${job.runId} ${job.mode} ${job.visits_target} visits @ ${job.vus} VUs → ${job.target_url}`);
      let result;
      try { result = await runJob(job); } catch (e) { result = { status: 'failed', stop_reason: e.message, metrics: {} }; log('job failed:', e.message); }
      const r = await cp('/api/runner/complete', { runId: job.runId, runnerId: ID, region: REGION, ...result });
      log(`job ${job.runId} ${result.status} visits=${result.metrics.visits ?? 0} cost=$${r.cost_usd}`);
      if (ONCE) return;
    } else { if (ONCE) return log('no job'); await sleep(5000); }
  }
}
main().catch(e => { console.error(e); process.exit(1); });
