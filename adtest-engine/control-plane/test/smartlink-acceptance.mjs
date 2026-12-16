// Smartlink Intelligence acceptance test. Runs against `wrangler dev` (:8787) with the provider
// mock on :8791. Every assertion reads data back through the public API (D1-backed).
import { spawn } from 'node:child_process';
const CP = process.env.CP || 'http://localhost:8787', P = 'http://127.0.0.1:8791';
const mock = spawn('node', [new URL('./smartlink-provider-mock.mjs', import.meta.url).pathname], { stdio: 'ignore' });
const sleep = ms => new Promise(r => setTimeout(r, ms));
let cookie = '', pass = 0, fail = 0;
const runnerApi = async (path, body) => { const r = await fetch(CP + path, { method: 'POST', headers: { authorization: `Bearer ${process.env.RUNNER_TOKEN || 'dev-runner-token'}`, 'content-type': 'application/json' }, body: JSON.stringify(body) }); return r.json(); };
const api = async (path, method = 'GET', body) => {
  const r = await fetch(CP + path, { method, headers: { 'content-type': 'application/json', cookie }, body: body == null ? undefined : typeof body === 'string' ? body : JSON.stringify(body) });
  const sc = r.headers.get('set-cookie'); if (sc) cookie = sc.split(';')[0];
  return r.json();
};
const ok = (name, cond, info) => { if (cond) { pass++; console.log(`PASS ${name}`); } else { fail++; console.log(`FAIL ${name}`, info === undefined ? '' : JSON.stringify(info).slice(0, 400)); } };
const state = q => fetch(`${P}/__state?${q}`);

try {
  await sleep(800);
  await api('/api/login', 'POST', { password: process.env.ADMIN_PASSWORD || 'dev-password' });
  await state('rotated=0&slow=0&outage=0');

  // 1. registration of multiple smartlinks
  const defs = {
    good: { url: `${P}/sl/good`, provider: 'AlphaLinks', campaign: 'spring', labels: ['vpn', 'tier1'], owner: 'ops@team', network: 'propellerads' },
    rot: { url: `${P}/sl/rot`, provider: 'AlphaLinks', campaign: 'spring', interval_minutes: 5 },
    broken: { url: `${P}/sl/broken`, provider: 'BetaRedirect', campaign: 'summer' },
    loop: { url: `${P}/sl/loop`, provider: 'BetaRedirect', campaign: 'summer' },
    meta: { url: `${P}/sl/meta`, provider: 'GammaAds', interval_minutes: 15 },
    js: { url: `${P}/sl/js`, provider: 'GammaAds', interval_minutes: 1440 },
    slow: { url: `${P}/sl/slow`, provider: 'DeltaNet' },
    out1: { url: `${P}/sl/out1`, provider: 'OutageCo' }, out2: { url: `${P}/sl/out2`, provider: 'OutageCo' },
    robots: { url: `${P}/private/sl`, provider: 'DeltaNet' },
  };
  const id = {};
  for (const [k, d] of Object.entries(defs)) id[k] = (await api('/api/smartlinks', 'POST', d)).id;
  const bad = await api('/api/smartlinks', 'POST', { url: `${P}/x`, provider: 'X', interval_minutes: 7 });
  ok('rejects unsupported interval', !!bad.error, bad);
  const list = await api('/api/smartlinks');
  ok('10 smartlinks registered with provider/campaign/labels/owner', Object.values(id).every(Boolean) && list.filter(l => Object.values(id).includes(l.id)).length === 10
    && list.find(l => l.id === id.good).labels === 'vpn,tier1' && list.find(l => l.id === id.good).owner === 'ops@team', list.length);

  // Enable the explicit robots.txt policy for this acceptance scenario.
  await api('/api/settings', 'PUT', { smartlink_respect_robots: '1' });

  // 1b. region-specific browser-probe fan-out and lease isolation
  await runnerApi('/api/runner/register', { runnerId: 'probe-jnb-test', kind: 'browser-probe', region: 'jnb' });
  await runnerApi('/api/runner/register', { runnerId: 'probe-lhr-test', kind: 'browser-probe', region: 'lhr' });
  const regional = await api(`/api/smartlinks/${id.good}/probe`, 'POST');
  ok('manual browser probe fans out to each active region', regional.probe_ids?.length === 2 && regional.regions.join(',') === 'jnb,lhr', regional);
  const wrongRegion = await runnerApi('/api/runner/probe-lease', { runnerId: 'probe-sin-test', region: 'sin' });
  ok('runner in an unrequested region cannot steal a regional probe', wrongRegion.job === null, wrongRegion);
  const jnbJob = await runnerApi('/api/runner/probe-lease', { runnerId: 'probe-jnb-test', region: 'jnb' });
  const lhrJob = await runnerApi('/api/runner/probe-lease', { runnerId: 'probe-lhr-test', region: 'lhr' });
  ok('each region leases only its own probe job', jnbJob.job?.requestedRegion === 'jnb' && lhrJob.job?.requestedRegion === 'lhr', { jnbJob, lhrJob });

  // 2. checks
  const r = {}; for (const k of Object.keys(id)) r[k] = await api(`/api/smartlinks/${id[k]}/check`, 'POST');
  const hops = await api(`/api/smartlinks/checks/${r.good.check_id}/hops`);
  ok('redirect chain recorded hop-by-hop (302 → 301 → 200)', hops.length === 3 && hops.map(h => h.status).join() === '302,301,200' && hops[2].kind === 'final'
    && hops.every(h => h.latency_ms >= 0) && hops[2].url.endsWith('/land/app'), hops);
  ok('destination classified (vpn_utility)', r.good.category === 'vpn_utility', r.good);
  ok('sweepstakes destination classified', r.rot.category === 'sweepstakes', r.rot);
  ok('broken destination detected (404)', r.broken.outcome === 'broken', r.broken);
  ok('redirect loop detected', r.loop.outcome === 'loop', r.loop);
  const metaHops = await api(`/api/smartlinks/checks/${r.meta.check_id}/hops`);
  ok('meta-refresh followed and recorded', r.meta.outcome === 'ok' && metaHops[0].kind === 'meta_refresh', metaHops);
  const jsHops = await api(`/api/smartlinks/checks/${r.js.check_id}/hops`);
  ok('JS redirect detected, not followed', jsHops.length === 1 && jsHops[0].kind === 'js_detected', jsHops);
  ok('robots.txt respected (blocked_by_robots)', r.robots.outcome === 'blocked_by_robots', r.robots);

  // 3. destination change + history comparison
  await state('rotated=1');
  const rot2 = await api(`/api/smartlinks/${id.rot}/check`, 'POST');
  let ov = await api('/api/smartlinks/overview');
  const dc = ov.alerts.find(a => a.link_id === id.rot && a.type === 'destination_change' && !a.resolved_at);
  ok('destination change detected and flagged critical (parked, new domain)', rot2.category === 'parked_domain' && dc?.severity === 'critical' && /127\.0\.0\.1 to localhost/.test(dc.message), { rot2, dc });
  const rotChecks = await api(`/api/smartlinks/${id.rot}/checks`);
  ok('history keeps both destinations for comparison', rotChecks.length === 2 && rotChecks[0].final_domain === 'localhost' && rotChecks[1].final_domain === '127.0.0.1', rotChecks.map(c => c.final_domain));
  const acc = await api(`/api/smartlinks/${id.rot}/accept-destination`, 'POST');
  ov = await api('/api/smartlinks/overview');
  ok('accepting new baseline resolves the alert', acc.baseline_domain === 'localhost' && ov.alerts.find(a => a.id === dc.id).resolved_at, acc);

  // 4. repeated failures → critical; provider outage
  await api(`/api/smartlinks/${id.broken}/check`, 'POST'); await api(`/api/smartlinks/${id.broken}/check`, 'POST');
  await state('outage=1'); await api(`/api/smartlinks/${id.out1}/check`, 'POST'); await api(`/api/smartlinks/${id.out2}/check`, 'POST');
  ov = await api('/api/smartlinks/overview');
  ok('3 consecutive failures → repeated_failures (critical)', ov.alerts.some(a => a.link_id === id.broken && a.type === 'repeated_failures' && a.severity === 'critical'));
  ok('provider outage detected for OutageCo', ov.alerts.some(a => a.provider === 'OutageCo' && a.type === 'provider_outage' && !a.resolved_at));
  await state('outage=0'); await api(`/api/smartlinks/${id.out1}/check`, 'POST'); await api(`/api/smartlinks/${id.out2}/check`, 'POST');
  ov = await api('/api/smartlinks/overview');
  ok('recovery auto-resolves link failure + outage alerts', !ov.alerts.some(a => [id.out1, id.out2].includes(a.link_id) && a.type === 'link_failure' && !a.resolved_at)
    && !ov.alerts.some(a => a.provider === 'OutageCo' && a.type === 'provider_outage' && !a.resolved_at));

  // 5. abnormal latency (5 baseline samples, then a 3 s response)
  for (let i = 0; i < 5; i++) await api(`/api/smartlinks/${id.slow}/check`, 'POST');
  await state('slow=1'); const slow = await api(`/api/smartlinks/${id.slow}/check`, 'POST'); await state('slow=0');
  ov = await api('/api/smartlinks/overview');
  ok('robots-blocked link does not count towards a provider outage', !ov.alerts.some(a => a.provider === 'DeltaNet' && a.type === 'provider_outage'));
  ok('abnormal latency detected', slow.total_ms >= 3000 && ov.alerts.some(a => a.link_id === id.slow && a.type === 'abnormal_latency'), slow);

  // 6. scheduled monitoring via Cron → Queue → consumer
  await runnerApi('/api/runner/register', { runnerId: 'probe-jnb-test', kind: 'browser-probe', region: 'jnb' });
  await runnerApi('/api/runner/register', { runnerId: 'probe-lhr-test', kind: 'browser-probe', region: 'lhr' });
  const before = (await api('/api/smartlinks/history')).length;
  // Browser probes are independently scheduled; explicitly enable them on these links.
  await api(`/api/smartlinks/${id.rot}`, 'PATCH', { probe_interval_minutes: 5 });
  await api(`/api/smartlinks/${id.meta}`, 'PATCH', { probe_interval_minutes: 15 });
  await api(`/api/smartlinks/${id.js}`, 'PATCH', { probe_interval_minutes: 1440 });
  await api('/api/smartlinks', 'POST', { url: `${P}/sl/good`, provider: 'Scheduled', interval_minutes: 5 });
  await fetch(`${CP}/__scheduled?cron=*/5+*+*+*+*`); await sleep(5000);
  const hist = await api('/api/smartlinks/history');
  ok('cron tick queued and executed a check for the never-checked link', hist.length > before && hist.some(h => h.provider === 'Scheduled'), { before, after: hist.length });
  const scheduledProbes = await api('/api/smartlinks/probes');
  const regionalScheduled = scheduledProbes.filter(p => [id.rot, id.meta, id.js].includes(p.link_id));
  ok('scheduled browser probes fan out to each active region', [id.rot, id.meta, id.js].every(linkId => ['jnb', 'lhr'].every(region => regionalScheduled.some(p => p.link_id === linkId && p.requested_region === region))), regionalScheduled);

  // 7. provider reporting integration + genuine discrepancy
  const dates = [...Array(8)].map((_, i) => new Date(Date.now() - (8 - i) * 864e5).toISOString().slice(0, 10));
  const csv = 'date,impressions,clicks,revenue_usd\n' + dates.map((d, i) => `${d},${i === 7 ? 900 : 10000},${i === 7 ? 9 : 100},${i === 7 ? 0.9 : 10}`).join('\n');
  const imp = await api('/api/integrations/propellerads/import-csv', 'POST', csv);
  ok('provider report imported (CSV, propellerads)', imp.imported === 8, imp);

  // 8. analyst
  const q = async s => (await api('/api/smartlinks/analyst', 'POST', { question: s }));
  const a1 = await q('Which links are currently unavailable?');
  ok('analyst: unavailable lists broken+loop with evidence', a1.evidence.some(e => e.id === id.broken) && a1.evidence.some(e => e.id === id.loop) && !a1.evidence.some(e => e.id === id.good), a1);
  const a2 = await q('Which links have changed destination?');
  ok('analyst: destination changes', /127\.0\.0\.1 to localhost/.test(a2.answer), a2.answer);
  const a3 = await q('Which providers have the highest failure rate?');
  ok('analyst: provider failure ranking led by BetaRedirect (100%)', a3.evidence[0]?.provider === 'BetaRedirect' && a3.evidence[0].failure_pct === 100, a3.evidence);
  const a4 = await q('Which destinations are unusually slow?'); ok('analyst: slow answer is evidence-backed', a4.evidence.length > 0 && typeof a4.answer === 'string', a4);
  const a5 = await q('Which links need investigation?'); ok('analyst: investigation list from open alerts, critical first', a5.evidence[0]?.severity === 'critical', a5.evidence.slice(0, 2));
  const a6 = await q('What changed since yesterday?'); ok('analyst: changes since yesterday', /new alert/.test(a6.answer), a6.answer);
  const a7 = await q('Which campaigns have genuine reporting discrepancies?');
  ok('analyst: genuine reporting discrepancy (propellerads 900 vs 10000 avg, links healthy)', a7.evidence.some(e => e.network === 'propellerads' && e.type === 'reporting_discrepancy' && e.reported === 900), a7);
  const a8 = await q('What will I earn tomorrow?'); ok('analyst refuses questions without evidence', a8.intent === 'unknown', a8);

  // 9. safety: only the monitor UA, no sub-resources, no form submission
  const hits = await (await fetch(`${P}/__hits`)).json();
  const mon = hits.filter(h => !h[1].startsWith('/__'));
  ok('monitor never loaded images or submitted forms', !mon.some(h => /should-not-load|submit/.test(h[1])), mon.filter(h => /should|submit/.test(h[1])));
  ok('every request identified as AdTestEngine-SmartlinkMonitor', mon.every(h => /^AdTestEngine-SmartlinkMonitor\//.test(h[2])), [...new Set(mon.map(h => h[2]))]);
  ok('blocked path /private/ never requested', !mon.some(h => h[1].startsWith('/private/')));
} catch (e) { fail++; console.error(e); }
finally { mock.kill(); console.log(`\n${pass} passed, ${fail} failed`); process.exit(fail ? 1 : 0); }
