import { inspect, robotsAllows, domainOf, MONITOR_UA, type Inspection } from './inspect';
import { classify, reputation } from './classify';
import { checkWithSiemens } from './siemens';

type Env = { DB: D1Database; JOBS: Queue<any>; SAFE_BROWSING_API_KEY?: string; SIEMENS_LINK_CHECKER_URL?: string; SIEMENS_LINK_CHECKER_TOKEN?: string };
const now = () => new Date().toISOString();
const ago = (ms: number) => new Date(Date.now() - ms).toISOString();

// ---------- measured location (real Cloudflare colo, never simulated) ----------
let colo: string | null = null;
async function location() {
  if (colo) return colo;
  try { const t = await (await fetch('https://www.cloudflare.com/cdn-cgi/trace', { signal: AbortSignal.timeout(2000) })).text();
    colo = `cf-${/colo=(\w+)/.exec(t)?.[1] ?? 'unknown'}`; } catch { colo = 'cf-unknown'; }
  return colo;
}

// ---------- robots.txt (cached 24 h per host) ----------
async function robotsOk(env: Env, url: string) {
  const u = new URL(url);
  let row = await env.DB.prepare('SELECT body, fetched_at FROM robots_cache WHERE host=?').bind(u.host).first<any>();
  if (!row || row.fetched_at < ago(864e5)) {
    let body = '';
    try { const r = await fetch(`${u.protocol}//${u.host}/robots.txt`, { headers: { 'user-agent': MONITOR_UA }, signal: AbortSignal.timeout(5000) });
      body = r.ok ? (await r.text()).slice(0, 65536) : ''; } catch { body = ''; }
    await env.DB.prepare('INSERT OR REPLACE INTO robots_cache VALUES (?,?,?)').bind(u.host, body, now()).run();
    row = { body };
  }
  return robotsAllows(row.body, MONITOR_UA, u.pathname + u.search);
}

// ---------- alerts ----------
async function alert(env: Env, a: { link_id?: string | null; provider?: string | null; type: string; severity: 'info' | 'warning' | 'critical'; message: string; evidence: unknown; recommendation: string }) {
  const open = await env.DB.prepare(`SELECT id FROM alerts WHERE resolved_at IS NULL AND type=? AND COALESCE(link_id,'')=? AND COALESCE(provider,'')=?`)
    .bind(a.type, a.link_id ?? '', a.provider ?? '').first();
  if (open) return false;
  await env.DB.prepare('INSERT INTO alerts (link_id, provider, type, severity, message, evidence, recommendation, created_at) VALUES (?,?,?,?,?,?,?,?)')
    .bind(a.link_id ?? null, a.provider ?? null, a.type, a.severity, a.message, JSON.stringify(a.evidence), a.recommendation, now()).run();
  return true;
}
const resolve = (env: Env, linkId: string, types: string[]) =>
  env.DB.prepare(`UPDATE alerts SET resolved_at=? WHERE resolved_at IS NULL AND link_id=? AND type IN (${types.map(() => '?').join(',')})`).bind(now(), linkId, ...types).run();

const median = (xs: number[]) => { const s = [...xs].sort((a, b) => a - b); return s.length ? s[Math.floor(s.length / 2)] : 0; };

export async function detectAnomalies(env: Env, link: any, checkId: number, r: Inspection & { category: string; rep: string }) {
  const prev = (await env.DB.prepare(`SELECT id, outcome, hops, total_ms, final_domain, chain_signature FROM smartlink_checks WHERE link_id=? AND id<? ORDER BY id DESC LIMIT 20`)
    .bind(link.id, checkId).all<any>()).results;
  const ev = { check_id: checkId, outcome: r.outcome, final_url: r.final_url, chain: r.chain_signature, total_ms: r.total_ms };

  if (r.outcome !== 'ok') {
    const lastThree = [r.outcome, ...prev.slice(0, 2).map(p => p.outcome)];
    if (lastThree.length === 3 && lastThree.every(o => o !== 'ok'))
      await alert(env, { link_id: link.id, type: 'repeated_failures', severity: 'critical', message: `${link.provider} link failed 3 checks in a row (${lastThree.join(', ')})`, evidence: ev,
        recommendation: 'Pause traffic to this smartlink and contact the provider; check the redirect explorer for the failing hop.' });
    else await alert(env, { link_id: link.id, type: 'link_failure', severity: 'warning', message: `Check failed: ${r.outcome}${r.error ? ` — ${r.error}` : ''}`, evidence: ev,
      recommendation: r.outcome === 'loop' ? 'Redirect loop: report the looping hops to the provider.' : r.outcome === 'ssl_error' ? 'TLS failure: the destination certificate is invalid; do not send users there.' : 'Re-check shortly; if it persists, investigate the failing hop.' });
  } else {
    await resolve(env, link.id, ['link_failure', 'repeated_failures']);
    if (!link.baseline_domain) await env.DB.prepare('UPDATE smartlinks SET baseline_domain=? WHERE id=?').bind(r.final_domain, link.id).run();
    else if (r.final_domain !== link.baseline_domain) {
      const host = r.final_domain ?? '';
      const suspicious = r.rep === 'flagged' || /^\d+\.\d+\.\d+\.\d+$/.test(host) || host.includes('xn--') || r.category === 'parked_domain';
      await alert(env, { link_id: link.id, type: 'destination_change', severity: suspicious ? 'critical' : 'warning',
        message: `Destination changed from ${link.baseline_domain} to ${host} (category: ${r.category})${suspicious ? ' — suspicious destination' : ''}`, evidence: { ...ev, baseline: link.baseline_domain },
        recommendation: suspicious ? 'Disable the link until the provider explains the new destination.' : 'Confirm the rotation with the provider; accept the new baseline if expected.' });
    }
    const okPrev = prev.filter(p => p.outcome === 'ok');
    if (okPrev.length && Math.abs(okPrev[0].hops - r.hops.length) >= 2)
      await alert(env, { link_id: link.id, type: 'redirect_chain_change', severity: 'info', message: `Redirect chain length changed ${okPrev[0].hops} → ${r.hops.length} hops`,
        evidence: { ...ev, previous_chain: okPrev[0].chain_signature }, recommendation: 'Review new intermediate domains in the redirect explorer.' });
    const lat = okPrev.map(p => p.total_ms);
    if (lat.length >= 5) { const m = median(lat);
      if (r.total_ms > Math.max(3 * m, m + 2000))
        await alert(env, { link_id: link.id, type: 'abnormal_latency', severity: 'warning', message: `Redirect took ${r.total_ms} ms vs median ${m} ms`, evidence: { ...ev, median_ms: m, samples: lat.length },
          recommendation: 'Check which hop is slow in the redirect explorer; compare with other locations.' });
      else await resolve(env, link.id, ['abnormal_latency']);
    }
  }
  if (r.rep === 'flagged')
    await alert(env, { link_id: link.id, type: 'malicious_destination', severity: 'critical', message: `Safe Browsing flagged ${r.final_url}`, evidence: ev,
      recommendation: 'Disable this smartlink immediately and report it to the provider.' });

  // provider outage: ≥2 links and ≥50% of the provider's latest checks in the last hour failing
  const pv = (await env.DB.prepare(`SELECT c.outcome FROM smartlinks s JOIN smartlink_checks c ON c.id =
      (SELECT id FROM smartlink_checks WHERE link_id=s.id AND ts > ? AND outcome!='blocked_by_robots' ORDER BY id DESC LIMIT 1) WHERE s.provider=? AND s.enabled=1`).bind(ago(3600e3), link.provider).all<any>()).results;
  const failing = pv.filter(x => x.outcome !== 'ok').length;
  if (failing >= 2 && failing / pv.length >= 0.5)
    await alert(env, { provider: link.provider, type: 'provider_outage', severity: 'critical', message: `${failing}/${pv.length} ${link.provider} links failing`, evidence: { provider: link.provider, failing, total: pv.length },
      recommendation: 'Probable provider-side outage: check the provider status page and shift traffic to another provider.' });
  else if (pv.length >= 2) await env.DB.prepare(`UPDATE alerts SET resolved_at=? WHERE resolved_at IS NULL AND type='provider_outage' AND provider=?`).bind(now(), link.provider).run();
}

// ---------- one check ----------
export async function checkLink(env: Env, linkId: string, fetcher?: typeof fetch) {
  const link = await env.DB.prepare('SELECT * FROM smartlinks WHERE id=?').bind(linkId).first<any>();
  if (!link) return { error: 'not found' };
  const cap = +((await env.DB.prepare(`SELECT value FROM settings WHERE key='smartlink_max_checks_per_provider_hour'`).first<any>())?.value ?? 60);
  const used = await env.DB.prepare(`SELECT COUNT(*) n FROM smartlink_checks c JOIN smartlinks s ON s.id=c.link_id WHERE s.provider=? AND c.ts > ?`).bind(link.provider, ago(3600e3)).first<any>();
  if (used.n >= cap) return { skipped: 'provider rate limit', cap };
  const loc = await location();
  await env.DB.prepare('UPDATE smartlinks SET last_checked_at=? WHERE id=?').bind(now(), link.id).run();
  // robots.txt check is off by default; set settings key smartlink_respect_robots='1' to enforce it again.
  const respectRobots = (await env.DB.prepare(`SELECT value FROM settings WHERE key='smartlink_respect_robots'`).first<any>())?.value === '1';
  if (respectRobots && !(await robotsOk(env, link.url))) {
    const r = await env.DB.prepare(`INSERT INTO smartlink_checks (link_id, ts, location, outcome, hops, error) VALUES (?,?,?,?,0,?) RETURNING id`)
      .bind(link.id, now(), loc, 'blocked_by_robots', `robots.txt disallows ${MONITOR_UA.split('/')[0]}`).first<any>();
    return { check_id: r.id, outcome: 'blocked_by_robots' };
  }
  const [r, siemens] = await Promise.all([inspect(link.url, { fetcher }), checkWithSiemens(link.url, env)]);
  const cls = r.outcome === 'ok' ? classify(r.final_domain, r.title, r.body_sample) : { category: 'unreachable', signals: [] as string[] };
  const rep = r.outcome === 'ok' && r.final_url ? await reputation(r.final_url, env.SAFE_BROWSING_API_KEY) : { verdict: 'not_checked' as const, detail: 'no destination' };
  const row = await env.DB.prepare(`INSERT INTO smartlink_checks (link_id, ts, location, outcome, hops, total_ms, final_url, final_domain, final_status, ssl_ok,
      category, category_signals, reputation, title, page_bytes, chain_signature, error) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?) RETURNING id`)
    .bind(link.id, now(), loc, r.outcome, r.hops.length, r.total_ms, r.final_url, r.final_domain, r.final_status, r.ssl_ok == null ? null : r.ssl_ok ? 1 : 0,
      cls.category, cls.signals.join(','), `${rep.verdict}:${rep.detail}`, r.title, r.page_bytes, r.chain_signature, r.error).first<any>();
  if (r.hops.length) await env.DB.batch(r.hops.map(h => env.DB.prepare('INSERT INTO smartlink_hops VALUES (?,?,?,?,?,?,?,?)')
    .bind(row.id, h.n, h.url, h.domain, h.status, h.latency_ms, h.kind, h.location_header)));
  if (siemens) await env.DB.prepare(`INSERT INTO smartlink_checker_results (check_id,checker,status,http_status,error,checked_at,service_url) VALUES (?,?,?,?,?,?,?)`)
    .bind(row.id, 'siemens', siemens.status, siemens.http_status, siemens.error, siemens.checked_at, siemens.service_url).run();
  await detectAnomalies(env, link, row.id, { ...r, category: cls.category, rep: rep.verdict });
  return { check_id: row.id, outcome: r.outcome, hops: r.hops.length, final_url: r.final_url, total_ms: r.total_ms, category: cls.category, siemens };
}

// ---------- scheduling ----------
export async function scheduleDue(env: Env) {
  // Fan out one browser probe per currently healthy physical runner region.
  const probeRegions = (await env.DB.prepare(`SELECT DISTINCT region FROM runners WHERE kind='browser-probe' AND last_seen > ? ORDER BY region`)
    .bind(new Date(Date.now() - 120000).toISOString()).all<{ region: string }>()).results;
  if (probeRegions.length) {
    const requestedAt = now();
    await env.DB.batch(probeRegions.map(({ region }) => env.DB.prepare(`INSERT INTO smartlink_probes (link_id, status, requested_at, requested_region)
      SELECT s.id, 'queued', ?, ? FROM smartlinks s WHERE enabled=1 AND probe_interval_minutes IS NOT NULL
        AND (last_probe_at IS NULL OR strftime('%s','now') - strftime('%s', last_probe_at) >= probe_interval_minutes*60 - 30)
        AND NOT EXISTS (SELECT 1 FROM smartlink_probes p WHERE p.link_id=s.id AND p.requested_region=? AND p.status IN ('queued','leased'))`)
      .bind(requestedAt, region, region)));
    await env.DB.prepare(`UPDATE smartlinks SET last_probe_at=? WHERE id IN
      (SELECT link_id FROM smartlink_probes WHERE status='queued' AND requested_at=? AND requested_region IS NOT NULL)`)
      .bind(requestedAt, requestedAt).run();
  }
  const cap = +(((await env.DB.prepare(`SELECT value FROM settings WHERE key='max_checks_per_tick'`).first<{ value: string }>())?.value) ?? '') || 500;
  const due = (await env.DB.prepare(`SELECT id FROM smartlinks WHERE enabled=1 AND (last_checked_at IS NULL OR
      strftime('%s','now') - strftime('%s', last_checked_at) >= interval_minutes*60 - 30)
      ORDER BY last_checked_at IS NOT NULL, last_checked_at LIMIT ?`).bind(cap).all<{ id: string }>()).results;
  if (due.length) await env.JOBS.sendBatch(due.map(d => ({ body: { kind: 'smartlink', linkId: d.id } })));
  return due.length;
}

// ---------- reporting discrepancies (genuine provider data only) ----------
export async function reportingDiscrepancies(env: Env) {
  const nets = (await env.DB.prepare(`SELECT DISTINCT network FROM smartlinks WHERE network IS NOT NULL AND enabled=1`).all<any>()).results;
  const found: any[] = [];
  for (const { network } of nets) {
    const rows = (await env.DB.prepare(`SELECT date, impressions, revenue_usd FROM revenue_reports WHERE network=? ORDER BY date DESC LIMIT 8`).bind(network).all<any>()).results;
    const avail = await env.DB.prepare(`SELECT AVG(CASE WHEN c.outcome='ok' THEN 1.0 ELSE 0 END) a, COUNT(*) n FROM smartlink_checks c JOIN smartlinks s ON s.id=c.link_id
       WHERE s.network=? AND c.ts > ?`).bind(network, ago(864e5 * 2)).first<any>();
    if (!rows.length) { if (avail.n) found.push({ network, type: 'reporting_gap', detail: 'links monitored but no imported reporting data' }); continue; }
    const [latest, ...hist] = rows; const base = hist.length ? hist.reduce((a, x) => a + x.impressions, 0) / hist.length : 0;
    if (hist.length >= 3 && base > 0 && latest.impressions < 0.4 * base && (avail.a ?? 0) >= 0.95) {
      const d = { network, type: 'reporting_discrepancy', date: latest.date, reported: latest.impressions, baseline_avg: Math.round(base), link_availability: +(avail.a * 100).toFixed(1) };
      found.push(d);
      await alert(env, { provider: network, type: 'reporting_discrepancy', severity: 'warning',
        message: `${network} reported ${latest.impressions} impressions on ${latest.date} vs ${Math.round(base)} avg while links were ${d.link_availability}% available`, evidence: d,
        recommendation: 'Links were healthy, so the drop is on the reporting/traffic side: compare with your traffic source logs and open a ticket with the provider.' });
    }
  }
  return found;
}
export { domainOf };
