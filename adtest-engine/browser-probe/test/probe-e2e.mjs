// End-to-end proof of concept:
//   Crawlee discovery -> register smartlinks -> queue browser probe -> runner (Playwright via mitmproxy)
//   -> report + HAR in R2, hops in D1 -> destination change detected on a second probe.
// Prereqs: control plane on :8787 (wrangler dev), this directory's deps installed.
import { spawn, execFileSync } from 'node:child_process';
import path from 'node:path';
const here = path.dirname(new URL(import.meta.url).pathname), root = path.join(here, '..');
const CP = process.env.CP || 'http://localhost:8787', SITE = 'http://localhost:8792';
const env = { ...process.env, CONTROL_PLANE_URL: CP, RUNNER_TOKEN: process.env.RUNNER_TOKEN || 'dev-runner-token',
  ADMIN_PASSWORD: process.env.ADMIN_PASSWORD || 'dev-password', PLAYWRIGHT_BROWSERS_PATH: process.env.PLAYWRIGHT_BROWSERS_PATH || '/opt/pw-browsers',
  RUNNER_REGION: process.env.RUNNER_REGION || 'local-dev' };
const fixture = spawn('node', [path.join(here, 'fixture-site.mjs')], { stdio: 'ignore' });
let cookie = '', pass = 0, fail = 0;
// Retry once: execFileSync blocks the event loop, so a pooled keep-alive socket can be stale afterwards.
const fetchRetry = async (u, o) => { try { return await fetch(u, o); } catch (e) { if (e.cause?.code !== 'UND_ERR_SOCKET') throw e; return fetch(u, o); } };
const api = async (p, method = 'GET', body) => { const r = await fetchRetry(CP + p, { method, headers: { 'content-type': 'application/json', cookie }, body: body && JSON.stringify(body) });
  const sc = r.headers.get('set-cookie'); if (sc) cookie = sc.split(';')[0]; return r.json(); };
const ok = (n, c, info) => { if (c) { pass++; console.log('PASS', n); } else { fail++; console.log('FAIL', n, JSON.stringify(info ?? '').slice(0, 500)); } };
const run = args => execFileSync('node', args, { cwd: root, env, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });

try {
  await new Promise(r => setTimeout(r, 800));
  await api('/api/login', 'POST', { password: env.ADMIN_PASSWORD });

  // 1. Crawlee discovery on the authorised site, registering candidates
  const disc = JSON.parse(run(['discover.mjs', `${SITE}/blog`, '--pattern', '/sl/', '--max', '20', '--register', '--provider', 'FixtureLinks']));
  ok('Crawlee discovered 2 smartlinks and registered them', disc.candidates.length === 2 && disc.candidates.every(c => c.registered_id), disc.candidates);
  ok('Crawlee respected robots.txt (/private/ skipped)', disc.skipped_by_robots.some(u => u?.includes('/private/')) && !disc.pages.some(p => p.url.includes('/private/')), disc);
  const link = disc.candidates.find(c => c.url.endsWith('/sl/abc')).registered_id;

  // 2. Queue a browser probe and let one runner process it
  const q = await api(`/api/smartlinks/${link}/probe`, 'POST');
  ok('probe queued', q.status === 'queued', q);
  const out1 = run(['probe.mjs', 'worker', '--once']);
  ok('runner leased and reported the probe', /reported ok/.test(out1), out1);

  const probes = await api('/api/smartlinks/probes'); const p1 = probes.find(p => p.id === q.probe_id);
  ok('probe stored: done, final URL, JS navigation, cookies, consent, blocked ads', p1.status === 'done' && p1.final_url.endsWith('/landing') && p1.js_navigations === 1
    && p1.cookies >= 3 && p1.cmp_detected === 1 && p1.blocked_requests === 2 && p1.region === 'local-dev', p1);
  const hops = await api(`/api/smartlinks/checks/${p1.check_id}/hops`);
  ok('hops recorded in D1: 302 → 302 → JS navigation → final', hops.map(h => `${h.status}:${h.kind}`).join(',') === '302:http,302:http,200:browser_navigation,200:final', hops);
  const rep = await api(`/api/smartlinks/probes/${p1.id}/report`);
  ok('full report in R2 (Playwright + mitmproxy evidence)', rep.final.url.endsWith('/landing') && rep.redirects.http_chain.length === 3 && rep.performance?.load_ms > 0
    && rep.storage.localStorage.includes('gate_seen') && rep.consent.tcf_api === true && rep.network.blocked.every(b => b.reason === 'ad_or_beacon_host'), rep);
  const har = await api(`/api/smartlinks/probes/${p1.id}/har`);
  ok('HAR (mitmproxy savehar) in R2', har.log?.entries?.length >= 6 && har.log.creator.name.toLowerCase().includes('mitmproxy'), har.log?.creator);
  const hist = await api(`/api/smartlinks/${link}/checks`);
  ok('check labelled with the runner location', hist[0].location === 'runner:local-dev' && hist[0].category_signals.startsWith('browser_probe'), hist[0]);

  // 3. Session state persists across probes; destination change detected from browser evidence
  await fetch(`${SITE}/__rotate`);
  const q2 = await api(`/api/smartlinks/${link}/probe`, 'POST'); run(['probe.mjs', 'worker', '--once']);
  const p2 = (await api('/api/smartlinks/probes')).find(p => p.id === q2.probe_id);
  const rep2 = await api(`/api/smartlinks/probes/${p2.id}/report`);
  ok('persistent cookies survive between probes (session cookies correctly do not)', rep2.cookies.before >= 1 && rep2.cookies.items.some(c => c.name === 'tracking'), rep2.cookies);
  const ov = await api('/api/smartlinks/overview');
  ok('second probe reached new destination; change alert raised', p2.final_url.endsWith('/landing2')
    && ov.alerts.some(a => a.link_id === link && a.type === 'destination_change' && /localhost to 127\.0\.0\.1/.test(a.message)), { final: p2.final_url, alerts: ov.alerts.filter(a => a.link_id === link) });

  // 4. Labelling: every request the fixture saw is marked as automated
  const hits = (await (await fetch(`${SITE}/__hits`)).json()).filter(h => !h.path.startsWith('/__'));
  ok('every request labelled (X-AdTest-Synthetic + UA label)', hits.every(h => h.synthetic && /AdTestEngine-/.test(h.ua)), hits.filter(h => !h.synthetic || !/AdTestEngine-/.test(h.ua)));
} catch (e) { fail++; console.error(e.stdout ?? '', e.stderr ?? '', e); }
finally { fixture.kill(); console.log(`\n${pass} passed, ${fail} failed`); process.exit(fail ? 1 : 0); }
