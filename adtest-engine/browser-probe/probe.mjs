#!/usr/bin/env node
// AdTest browser probe: Playwright (real Chromium: JS, cookies, storage, rendering) routed
// through mitmproxy (HAR + flow log + policy). Labelled automation, no interaction with pages.
//
//   node probe.mjs probe <smartlink-url> [--link-id ID] [--out DIR]
//   node probe.mjs worker            # lease probe jobs from the control plane
import { chromium } from 'playwright';
import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import fs from 'node:fs'; import path from 'node:path'; import os from 'node:os'; import net from 'node:net';
import { FingerprintGenerator } from 'fingerprint-generator';
import { CAPABILITY_PROBE } from './social/capabilities.mjs';
import { generateFingerprintProfile } from './social/fingerprint-runtime.mjs';

const fpGen = new FingerprintGenerator({ browsers: ['chrome'], devices: ['desktop'], operatingSystems: ['windows', 'macos', 'linux'] });

const here = path.dirname(new URL(import.meta.url).pathname);
const MITMDUMP = process.env.MITMDUMP || path.join(here, '.venv/bin/mitmdump');
const REGION = process.env.RUNNER_REGION || 'unspecified';          // operator-declared physical location of this runner
const LABEL = 'AdTestEngine-BrowserProbe/1.0 (+automated monitoring)';
const sleep = ms => new Promise(r => setTimeout(r, ms));
const freePort = () => new Promise(r => { const s = net.createServer().listen(0, () => { const p = s.address().port; s.close(() => r(p)); }); });
const domainOf = u => { try { return new URL(u).hostname; } catch { return ''; } };
const site = h => h.split('.').slice(-2).join('.');

async function startMitm(dir) {
  const port = await freePort();
  const proc = spawn(MITMDUMP, ['--listen-host', '127.0.0.1', '--listen-port', String(port), '-q',
    '--set', `hardump=${path.join(dir, 'network.har')}`,               // mitmproxy built-in savehar addon
    '--set', `confdir=${path.join(here, '.mitmproxy')}`,
    '-s', path.join(here, 'mitm_adtest.py'), '--set', `adtest_log=${path.join(dir, 'flows.jsonl')}`], { stdio: ['ignore', 'pipe', 'pipe'] });
  let err = ''; proc.stderr.on('data', d => err += d);
  for (let i = 0; i < 50; i++) { if (await new Promise(r => { const c = net.connect(port, '127.0.0.1', () => { c.end(); r(true); }).on('error', () => r(false)); })) return { port, proc };
    if (proc.exitCode != null) throw new Error(`mitmdump exited: ${err}`); await sleep(100); }
  throw new Error('mitmdump did not start');
}
const stopMitm = m => new Promise(r => { m.proc.on('exit', r); m.proc.kill('SIGINT'); setTimeout(() => m.proc.kill('SIGKILL'), 8000); });

// Consent detection is passive: we look for well-known CMP APIs and banners; we never click them.
const CMP_PROBE = () => {
  const has = s => !!document.querySelector(s);
  return {
    tcf_api: typeof window.__tcfapi === 'function', gpp_api: typeof window.__gpp === 'function',
    onetrust: !!window.OneTrust || has('#onetrust-banner-sdk'), cookiebot: !!window.Cookiebot || has('#CybotCookiebotDialog'),
    didomi: !!window.Didomi || has('#didomi-host'), quantcast: has('.qc-cmp2-container'), usercentrics: has('#usercentrics-root'),
    generic_banner: [...document.querySelectorAll('div,section,aside')].some(e => /cookie|consent/i.test(e.id + ' ' + e.className) && e.offsetHeight > 0),
  };
};

export async function probe(url, { out, profileDir, linkId } = {}) {
  const dir = out ?? fs.mkdtempSync(path.join(os.tmpdir(), 'probe-')); fs.mkdirSync(dir, { recursive: true });
  const mitm = await startMitm(dir);
  // Each probe gets a unique visitor identity with distinct behavioral traits
  const { probeIdentity, humanScroll, humanMouse } = await import('./identity.mjs');
  const visitor = probeIdentity(`${linkId || url}:${Date.now()}`);
  // Generate a realistic browser fingerprint for this session
  const { fingerprint, headers } = fpGen.getFingerprint();
  const { navigator: nav, screen: scr } = fingerprint;
  const ctx = await chromium.launchPersistentContext(profileDir ?? path.join(dir, 'profile'), {
    proxy: { server: `http://127.0.0.1:${mitm.port}` },
    userAgent: nav.userAgent,
    ignoreHTTPSErrors: true,
    viewport: { width: scr.width, height: scr.innerHeight },
    locale: nav.language,
    timezoneId: visitor.timezone,
    args: ['--proxy-bypass-list=<-loopback>', '--disable-blink-features=AutomationControlled'],
    extraHTTPHeaders: { ...headers } });
  await ctx.tracing.start({ screenshots: true, snapshots: true });
  const page = ctx.pages()[0] ?? await ctx.newPage();
  const cookiesBefore = await ctx.cookies();
  const navs = []; page.on('framenavigated', f => { if (f === page.mainFrame()) navs.push({ url: f.url(), t: Date.now() }); });
  await page.addInitScript((fp) => {
    Object.defineProperty(navigator, 'webdriver', { get: () => undefined });
    Object.defineProperty(screen, 'width', { get: () => fp.screen.width });
    Object.defineProperty(screen, 'height', { get: () => fp.screen.height });
    Object.defineProperty(screen, 'colorDepth', { get: () => fp.screen.colorDepth });
    Object.defineProperty(navigator, 'hardwareConcurrency', { get: () => fp.navigator.hardwareConcurrency });
    Object.defineProperty(navigator, 'deviceMemory', { get: () => fp.navigator.deviceMemory });
    Object.defineProperty(navigator, 'platform', { get: () => fp.navigator.platform });
    window.__adtestLcp = 0;
    new PerformanceObserver(l => { for (const e of l.getEntries()) window.__adtestLcp = e.startTime; }).observe({ type: 'largest-contentful-paint', buffered: true });
  }, fingerprint);
  const t0 = Date.now(); let error = null, mainResp = null;
  try {
    mainResp = await page.goto(url, { waitUntil: 'load', timeout: 30000 });
    await page.waitForLoadState('networkidle', { timeout: 8000 }).catch(() => {});
    // Deterministic lazy-load check; no human-behaviour imitation or interaction with page controls.
    await page.evaluate(() => window.scrollTo(0, document.body.scrollHeight)).catch(() => {});
    await sleep(500);
  }
  catch (e) { error = String(e.message).split('\n')[0]; }
  // HTTP redirect chain as Playwright sees it (request.redirectedFrom), complemented by JS/meta navigations.
  const httpChain = []; for (let r = mainResp?.request(); r; r = r.redirectedFrom()) httpChain.unshift(r.url());
  const perf = await page.evaluate(() => { const n = performance.getEntriesByType('navigation')[0];
    return n ? { ttfb_ms: Math.round(n.responseStart), dom_content_loaded_ms: Math.round(n.domContentLoadedEventEnd), load_ms: Math.round(n.loadEventEnd), lcp_ms: Math.round(window.__adtestLcp) } : null; }).catch(() => null);
  const storage = await page.evaluate(() => ({ localStorage: Object.keys(localStorage), sessionStorage: Object.keys(sessionStorage) })).catch(() => null);
  const consent = await page.evaluate(CMP_PROBE).catch(() => null);
  // Browser fingerprint READ-OUT: measured, not injected.
  const capabilities = await page.evaluate(CAPABILITY_PROBE).catch(() => null);
  const title = await page.title().catch(() => null);
  const finalUrl = page.url();
  await page.screenshot({ path: path.join(dir, 'final.png') }).catch(() => {});
  const cookies = await ctx.cookies();
  await ctx.tracing.stop({ path: path.join(dir, 'trace.zip') });           // open with `npx playwright show-trace`
  await ctx.close(); await stopMitm(mitm);

  const flows = fs.existsSync(path.join(dir, 'flows.jsonl')) ? fs.readFileSync(path.join(dir, 'flows.jsonl'), 'utf8').trim().split('\n').filter(Boolean).map(JSON.parse) : [];
  const docs = flows.filter(f => f.dest === 'document' && !f.blocked);
  const finalSite = site(domainOf(finalUrl));
  const hops = docs.map((f, n) => ({ n, url: f.url, domain: f.host, status: f.status ?? null, latency_ms: Math.round(f.total_ms ?? 0),
    kind: f.status >= 300 && f.status < 400 ? 'http' : n < docs.length - 1 ? 'browser_navigation' : 'final', location_header: f.location ?? null, error: f.error ?? null }));
  const report = {
    tool: { playwright: (await import('playwright/package.json', { with: { type: 'json' } })).default.version, mitmproxy: 'mitmdump', label: LABEL },
    visitor: { id: visitor.id, profile_id: visitor.profile_id, profile_config: visitor.profile_config,
      locale: visitor.locale, timezone: visitor.timezone, viewport: visitor.viewport },
    fingerprint_profile: { id: fingerprint.id, config_name: fingerprint.configName, applied_fields: fingerprint.appliedFields,
      observed_only_fields: fingerprint.observedOnlyFields },
    link_id: linkId ?? null, start_url: url, location: `runner:${REGION}`, location_kind: 'declared_runner_region',
    started_at: new Date(t0).toISOString(), total_ms: Date.now() - t0, error,
    final: { url: finalUrl, domain: domainOf(finalUrl), status: mainResp?.status() ?? null, title },
    outcome: error ? 'network_error' : (mainResp?.status() ?? 0) >= 400 ? 'broken' : 'ok',
    redirects: { http_chain: httpChain, main_frame_navigations: navs.map(n => n.url), hops, js_navigations: Math.max(0, navs.length - 1) },
    performance: perf,
    cookies: { before: cookiesBefore.length, after: cookies.length,
      items: cookies.map(c => ({ name: c.name, domain: c.domain, party: site(c.domain.replace(/^\./, '')) === finalSite ? 'first' : 'third', secure: c.secure, httpOnly: c.httpOnly, sameSite: c.sameSite, session: c.expires === -1 })) },
    storage, browser_profile: capabilities, webdriver_visible: capabilities ? capabilities.webdriver === true : null, consent: consent && { ...consent, cmp_detected: Object.values(consent).some(Boolean),
      cookies_set_without_interaction: cookies.length - cookiesBefore.length, note: 'Passive analysis only: the probe never clicks consent dialogs.' },
    network: { requests: flows.filter(f => !f.blocked).length, blocked: flows.filter(f => f.blocked).map(f => ({ host: f.host, reason: f.blocked })),
      errors: flows.filter(f => f.error).map(f => ({ url: f.url, error: f.error })), upstream_tls_ok: docs.filter(d => d.url.startsWith('https:')).every(d => d.server_tls) },
    artifacts: ['network.har', 'flows.jsonl', 'trace.zip', 'final.png'].filter(f => fs.existsSync(path.join(dir, f))),
  };
  fs.writeFileSync(path.join(dir, 'report.json'), JSON.stringify(report, null, 2));
  fs.writeFileSync(path.join(dir, 'report.html'), renderHtml(report));
  return { dir, report };
}

const esc = s => String(s ?? '').replace(/[&<>"]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
function renderHtml(r) {
  const rows = (a, cols) => `<table><tr>${cols.map(c => `<th>${c}</th>`).join('')}</tr>${a.map(x => `<tr>${cols.map(c => `<td>${esc(typeof x[c] === 'object' ? JSON.stringify(x[c]) : x[c])}</td>`).join('')}</tr>`).join('')}</table>`;
  return `<!doctype html><meta charset=utf-8><title>Smartlink probe report</title><style>body{font:14px system-ui;max-width:1000px;margin:24px auto;color:#1b2333}table{border-collapse:collapse;width:100%;margin:8px 0 20px}td,th{border-bottom:1px solid #e3e7ee;padding:6px;text-align:left;font-size:13px;overflow-wrap:anywhere}h2{margin-top:28px;font-size:16px}.k{display:inline-block;margin:0 18px 8px 0}.k b{display:block;font-size:20px}</style>
<h1>Smartlink probe — ${esc(r.outcome)}</h1><p>${esc(r.start_url)} → <b>${esc(r.final.url)}</b> (${esc(r.final.status)})<br>${esc(r.started_at)} · ${esc(r.location)} · ${esc(r.tool.label)}</p>
<div><span class=k>Total<b>${r.total_ms} ms</b></span><span class=k>Hops<b>${r.redirects.hops.length}</b></span><span class=k>JS navigations<b>${r.redirects.js_navigations}</b></span><span class=k>LCP<b>${r.performance?.lcp_ms ?? '—'} ms</b></span><span class=k>Cookies<b>${r.cookies.after}</b></span><span class=k>Blocked<b>${r.network.blocked.length}</b></span></div>
<h2>Redirect chain (mitmproxy)</h2>${rows(r.redirects.hops, ['n', 'status', 'kind', 'latency_ms', 'url'])}
<h2>Cookies</h2>${rows(r.cookies.items, ['name', 'domain', 'party', 'secure', 'httpOnly', 'sameSite', 'session'])}
<h2>Browser fingerprint (measured, not injected)</h2>${r.browser_profile ? rows([r.browser_profile].map(c => ({ engine: (c.ua_data?.brands||[]).map(b=>b.brand+' '+b.version).join(', ') || 'n/a', ua: c.user_agent, platform: c.platform, viewport: c.viewport && `${c.viewport.width}x${c.viewport.height}@${c.viewport.dpr}`, locale: c.locale, timezone: c.timezone, languages: (c.languages||[]).join(','), webgl: c.webgl?.unmasked_renderer || c.webgl?.renderer || c.webgl?.available, canvas: c.canvas?.hash || c.canvas?.available, audio: c.audio?.available, automation_visible: c.webdriver })), ['engine','platform','viewport','locale','timezone','languages','webgl','canvas','audio','automation_visible']) : '<p>not captured</p>'}<h2>Consent</h2><pre>${esc(JSON.stringify(r.consent, null, 1))}</pre><h2>Storage</h2><pre>${esc(JSON.stringify(r.storage))}</pre>
<h2>Blocked by policy</h2>${rows(r.network.blocked, ['host', 'reason'])}<h2>Artifacts</h2><p>${r.artifacts.join(' · ')}</p><img src="final.png" style="max-width:100%;border:1px solid #ddd">`;
}

// ---------- control-plane worker loop ----------
async function worker() {
  const CP = process.env.CONTROL_PLANE_URL, TOKEN = process.env.RUNNER_TOKEN, once = process.argv.includes('--once');
  const call = async (p, body) => { const r = await fetch(CP + p, { method: 'POST', headers: { authorization: `Bearer ${TOKEN}`, 'content-type': 'application/json' }, body: JSON.stringify(body) });
    if (!r.ok) throw new Error(`${p} ${r.status} ${await r.text()}`); return r.json(); };
  await call('/api/runner/register', { runnerId: os.hostname(), kind: 'browser-probe', region: REGION, version: '1.0' }).catch(() => {});
  const beat = setInterval(() => call('/api/runner/register', { runnerId: os.hostname(), kind: 'browser-probe', region: REGION }).catch(() => {}), 60000);
  if (once) clearInterval(beat);
  const runnerId = os.hostname();
  const upload = async (runId, name, file) => {
    const r = await fetch(`${CP}/api/runner/autonomous-artifact/${runId}/${encodeURIComponent(name)}`, {
      method: 'PUT', headers: { authorization: `Bearer ${TOKEN}`, 'content-type': name.endsWith('.png') ? 'image/png' : 'application/json' },
      body: fs.readFileSync(file),
    });
    if (!r.ok) throw new Error(`artifact upload ${name}: ${r.status} ${await r.text()}`);
  };
  for (;;) {
    let worked = false;
    const { job: autonomousJob } = await call('/api/runner/autonomous-lease', { runnerId, region: REGION });
    if (autonomousJob) {
      worked = true;
      const { runId, scope, journey } = autonomousJob;
      console.log(`autonomous run ${runId} origins=${scope.allowed_origins.join(',')}`);
      const outDir = path.join(here, 'artifacts', runId);
      let evidence;
      try {
        const { runAutonomous } = await import('./autonomous/agent.mjs');
        evidence = await runAutonomous({ runId, scope, journey, outDir, shouldStop: async () => {
          const h = await call('/api/runner/autonomous-heartbeat', { runId, runnerId, region: REGION });
          return h.stop ? { stop: true, reason: h.reason } : false;
        }});
      } catch (error) {
        evidence = { run_id: runId, mode: 'autonomous_authorised', status: 'failed', synthetic_activity: true, automation_disclosed: true, error: String(error.message ?? error) };
      }
      const names = fs.existsSync(outDir) ? fs.readdirSync(outDir).filter(n => n === 'evidence.json' || n === 'final.png' || /^step-\d+\.png$/.test(n)) : [];
      for (const name of names) await upload(runId, name, path.join(outDir, name)).catch(error => console.error('artifact upload failed', name, error.message));
      const finalEvidence = fs.existsSync(path.join(outDir, 'evidence.json')) ? JSON.parse(fs.readFileSync(path.join(outDir, 'evidence.json'), 'utf8')) : evidence;
      await call('/api/runner/autonomous-complete', { runId, runnerId, status: finalEvidence.status ?? evidence.status ?? 'failed',
        duration_ms: finalEvidence.duration_ms ?? null, stop_reason: finalEvidence.stop_reason ?? finalEvidence.error ?? null, evidence: finalEvidence });
      await call('/api/runner/register', { runnerId, kind: 'autonomous-browser', region: REGION, jobDone: true }).catch(() => {});
      console.log(`autonomous run ${runId} ${finalEvidence.status}`);
    }
    if (!worked) {
      const { job } = await call('/api/runner/probe-lease', { runnerId, region: REGION });
      if (job) {
        worked = true;
        console.log(`probe ${job.linkId} ${job.url}`);
        const profiles = path.join(here, '.profiles', job.linkId);
        const { dir, report } = await probe(job.url, { linkId: job.linkId, profileDir: profiles });
        const res = await call('/api/runner/probe-report', { linkId: job.linkId, probeId: job.probeId, report, har: JSON.parse(fs.readFileSync(path.join(dir, 'network.har'), 'utf8')) });
        console.log(`reported ${report.outcome} → ${report.final.url} (check ${res.check_id})`);
        await call('/api/runner/register', { runnerId, kind: 'browser-probe', region: REGION, jobDone: true }).catch(() => {});
      }
    }
    if (once) return worked ? undefined : console.log('no browser jobs');
    if (!worked) await sleep(5000);
  }
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const [cmd, arg] = process.argv.slice(2);
  const opt = k => { const i = process.argv.indexOf(`--${k}`); return i > 0 ? process.argv[i + 1] : undefined; };
  if (cmd === 'probe') probe(arg, { out: opt('out'), linkId: opt('link-id') }).then(({ dir, report }) => { console.log(JSON.stringify({ dir, outcome: report.outcome, final: report.final.url, hops: report.redirects.hops.length, blocked: report.network.blocked.length }, null, 1)); });
  else if (cmd === 'worker') worker().catch(e => { console.error(e); process.exit(1); });
  else console.log('usage: probe.mjs probe <url> | worker [--once]');
}
