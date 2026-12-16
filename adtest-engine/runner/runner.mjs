#!/usr/bin/env node
// AdTest runner: leases jobs from the Cloudflare control plane and executes them with an
// UNMODIFIED k6 binary. Live progress + remote stop use k6's built-in REST API.
import { spawn } from 'node:child_process'; import fs from 'node:fs'; import os from 'node:os'; import path from 'node:path'; import net from 'node:net';

const CP = process.env.CONTROL_PLANE_URL || 'http://127.0.0.1:8787';
const TOKEN = process.env.RUNNER_TOKEN; const K6 = process.env.K6_BIN || 'k6';
const ID = process.env.RUNNER_ID || `${os.hostname()}-${process.pid}`;
const REGION = process.env.RUNNER_REGION || 'unspecified';
const ONCE = process.argv.includes('--once');
const ALLOW_HTTP = process.env.ALLOW_HTTP_TARGETS === '1';   // dev only (local lab site)
const here = path.dirname(new URL(import.meta.url).pathname);
const log = (...a) => console.log(new Date().toISOString(), ...a);
const sleep = ms => new Promise(r => setTimeout(r, ms));

// Proxy rotation
const PROXY_FILE = process.env.PROXY_LIST_FILE || path.join(here, 'proxies.txt');
const PROXY_MAX_RETRIES = 3;
function loadProxies() {
  if (!fs.existsSync(PROXY_FILE)) return [];
  const lines = fs.readFileSync(PROXY_FILE, 'utf8').split('\n')
    .map(l => l.trim()).filter(l => l && !l.startsWith('#'));
  // Fisher-Yates shuffle
  for (let i = lines.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    [lines[i], lines[j]] = [lines[j], lines[i]];
  }
  return lines;
}
let proxies = loadProxies();
let proxyIndex = 0;
const badProxies = new Set();
function pickProxy() {
  if (!proxies.length) return null;
  for (let i = 0; i < proxies.length; i++) {
    const p = proxies[(proxyIndex + i) % proxies.length];
    if (!badProxies.has(p)) { proxyIndex = (proxyIndex + i + 1) % proxies.length; return p; }
  }
  // All exhausted — reset bad list and start fresh
  log(`proxy rotation: all ${proxies.length} proxies marked bad, resetting`);
  badProxies.clear(); proxyIndex = 0;
  return proxies[0] || null;
}
if (proxies.length) log(`proxy rotation: loaded ${proxies.length} proxies from ${PROXY_FILE}`);
else log('proxy rotation: disabled (no proxy list found)');

async function cp(p, body) {
  const r = await fetch(CP + p, { method: 'POST', headers: { authorization: `Bearer ${TOKEN}`, 'content-type': 'application/json' }, body: JSON.stringify(body) });
  if (!r.ok) throw new Error(`${p} ${r.status} ${await r.text()}`); return r.json();
}


async function k6api(port, p, init) { try { const r = await fetch(`http://127.0.0.1:${port}${p}`, init); return r.ok ? r.json() : null; } catch { return null; } }
const metric = (m, k = 'count') => m?.data?.attributes?.sample?.[k] ?? 0;
const MITMDUMP = process.env.MITMDUMP || '/app/.venv/bin/mitmdump';
const K6_MITM_ENABLED = process.env.ADTEST_K6_MITM === '1';
const freePort = () => new Promise(resolve => {
  const server = net.createServer().listen(0, '127.0.0.1', () => {
    const port = server.address().port;
    server.close(() => resolve(port));
  });
});
async function startK6Mitm(dir) {
  const port = await freePort();
  const confDir = path.join(dir, '.mitmproxy');
  const harPath = path.join(dir, 'network.har');
  const flowPath = path.join(dir, 'flows.jsonl');
  fs.mkdirSync(confDir, { recursive: true });
  const proc = spawn(MITMDUMP, ['--listen-host', '127.0.0.1', '--listen-port', String(port), '-q',
    '--set', `hardump=${harPath}`, '--set', `confdir=${confDir}`,
    '-s', path.join(here, 'mitm_k6.py'), '--set', `adtest_log=${flowPath}`],
    { stdio: ['ignore', 'ignore', 'pipe'] });
  let stderr = '';
  proc.stderr.on('data', chunk => { stderr += chunk.toString(); });
  const caPath = path.join(confDir, 'mitmproxy-ca-cert.pem');
  for (let attempt = 0; attempt < 100; attempt++) {
    const listening = await new Promise(resolve => {
      const socket = net.connect(port, '127.0.0.1', () => { socket.end(); resolve(true); });
      socket.on('error', () => resolve(false));
    });
    if (proc.exitCode !== null) throw new Error(`mitmproxy exited during startup: ${stderr}`);
    if (listening && fs.existsSync(caPath)) return { port, proc, caPath, harPath, flowPath };
    await sleep(100);
  }
  proc.kill('SIGKILL');
  throw new Error(`mitmproxy failed to become ready: ${stderr}`);
}
async function stopK6Mitm(proxy) {
  if (!proxy || proxy.proc.exitCode !== null || proxy.proc.signalCode !== null) return;
  await new Promise(resolve => {
    const timeout = setTimeout(() => { proxy.proc.kill('SIGKILL'); resolve(); }, 8000);
    proxy.proc.once('exit', () => { clearTimeout(timeout); resolve(); });
    proxy.proc.kill('SIGINT');
  });
}

async function runJob(job, outboundProxy = null) {
  const target = new URL(job.target_url);
  if (target.protocol !== 'https:' && !ALLOW_HTTP) throw new Error('non-https target refused');
  if (target.username || target.password) throw new Error('target URL credentials are not allowed');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'adtest-')); const summary = path.join(dir, 'summary.json');
  const port = 6565 + Math.floor(Math.random() * 1000);
  const script = path.join(here, 'scripts', job.mode === 'browser' ? 'browser-visit.js' : 'http-visit.js');
  const t0 = Date.now(); let stopReason = null;
  const proxy = K6_MITM_ENABLED ? await startK6Mitm(dir) : null;
  const k6Env = { ...process.env, ADTEST_JOB: JSON.stringify(job) };
  // Apply outbound proxy (rotation)
  if (outboundProxy && !proxy) {
    k6Env.HTTP_PROXY = outboundProxy;
    k6Env.HTTPS_PROXY = outboundProxy;
    if (job.mode === 'browser') {
      const baseArgs = process.env.K6_BROWSER_ARGS || 'no-sandbox,disable-dev-shm-usage,disable-blink-features=AutomationControlled';
      k6Env.K6_BROWSER_ARGS = `${baseArgs},proxy-server=${outboundProxy}`;
    }
    log(`using outbound proxy: ${outboundProxy}`);
  }
  if (proxy) {
    const proxyUrl = `http://127.0.0.1:${proxy.port}`;
    const collectorHost = (() => { try { return new URL(job.collector).hostname; } catch { return ''; } })();
    k6Env.HTTP_PROXY = proxyUrl;
    k6Env.HTTPS_PROXY = proxyUrl;
    k6Env.NO_PROXY = [process.env.NO_PROXY, process.env.no_proxy, collectorHost].filter(Boolean).join(',');
    k6Env.no_proxy = k6Env.NO_PROXY;
    k6Env.SSL_CERT_FILE = proxy.caPath;
    if (job.mode === 'browser') {
      k6Env.K6_BROWSER_ARGS = [process.env.K6_BROWSER_ARGS || 'no-sandbox',
        `proxy-server=127.0.0.1:${proxy.port}`, 'proxy-bypass-list=<-loopback>', 'ignore-certificate-errors'].join(',');
    }
    log(`mitmproxy diagnostic capture enabled on 127.0.0.1:${proxy.port}`);
  }
  const k6 = spawn(K6, ['run', '--quiet', '--address', `127.0.0.1:${port}`, '--summary-export', summary, script],
    { env: k6Env, stdio: ['ignore', 'inherit', 'inherit'] });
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
  await stopK6Mitm(proxy);
  let networkHar = null;
  if (proxy && fs.existsSync(proxy.harPath)) {
    try { networkHar = JSON.parse(fs.readFileSync(proxy.harPath, 'utf8')); }
    catch (e) { log('mitmproxy HAR parse failed:', e.message); }
  }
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
  return { status, stop_reason: stopReason, metrics, k6_summary: s, ...(networkHar ? { network_har: networkHar } : {}),
    ...(proxy ? { mitmproxy: { enabled: true, flow_count: fs.existsSync(proxy.flowPath) ? fs.readFileSync(proxy.flowPath, 'utf8').split('\n').filter(Boolean).length : 0 } } : {}) };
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
      let result; let usedProxy = null;
      for (let attempt = 0; attempt <= PROXY_MAX_RETRIES; attempt++) {
        usedProxy = pickProxy();
        try {
          result = await runJob(job, usedProxy);
        } catch (e) {
          result = { status: 'failed', stop_reason: e.message, metrics: {} };
          log('job failed:', e.message);
        }
        // If visits > 0, proxy worked; if 0 visits and proxy was used, mark bad and retry
        if (result.metrics?.visits > 0 || !usedProxy || attempt >= PROXY_MAX_RETRIES) break;
        log(`proxy ${usedProxy} yielded 0 visits (attempt ${attempt + 1}/${PROXY_MAX_RETRIES}), marking bad and retrying`);
        badProxies.add(usedProxy);
      }
      const r = await cp('/api/runner/complete', { runId: job.runId, runnerId: ID, region: REGION, ...result });
      log(`job ${job.runId} ${result.status} visits=${result.metrics.visits ?? 0} cost=$${r.cost_usd}`);
      if (ONCE) return;
    } else { if (ONCE) return log('no job'); await sleep(5000); }
  }
}
main().catch(e => { console.error(e); process.exit(1); });
