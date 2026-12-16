import { checkLink, scheduleDue, reportingDiscrepancies } from './service';
import { ask, SUGGESTED } from './analyst';

const json = (d: unknown, status = 200) => new Response(JSON.stringify(d), { status, headers: { 'content-type': 'application/json' } });
const INTERVALS = [5, 15, 60, 1440];

// Admin-only routes under /api/smartlinks (auth is enforced by the caller).
export async function smartlinkApi(req: Request, env: any, p: string): Promise<Response | null> {
  const M = req.method; let m: RegExpExecArray | null;
  if (p === '/api/smartlinks' && M === 'GET') return json((await env.DB.prepare(`SELECT s.*,
      (SELECT outcome FROM smartlink_checks WHERE link_id=s.id ORDER BY id DESC LIMIT 1) last_outcome,
      (SELECT final_domain FROM smartlink_checks WHERE link_id=s.id ORDER BY id DESC LIMIT 1) last_domain,
      (SELECT ROUND(100.0*AVG(outcome='ok'),1) FROM smartlink_checks WHERE link_id=s.id AND outcome!='blocked_by_robots') availability_pct,
      (SELECT COUNT(*) FROM alerts WHERE link_id=s.id AND resolved_at IS NULL) open_alerts
    FROM smartlinks s ORDER BY s.provider, s.created_at`).all()).results);
  if (p === '/api/smartlinks' && M === 'POST') {
    const b = await req.json<any>(); let u: URL;
    try { u = new URL(b.url); } catch { return json({ error: 'invalid url' }, 400); }
    if (!/^https?:$/.test(u.protocol)) return json({ error: 'http(s) only' }, 400);
    if (!b.provider) return json({ error: 'provider required' }, 400);
    const iv = +(b.interval_minutes ?? 60); if (!INTERVALS.includes(iv)) return json({ error: `interval_minutes must be one of ${INTERVALS}` }, 400);
    const id = crypto.randomUUID();
    await env.DB.prepare(`INSERT INTO smartlinks (id,url,provider,campaign,labels,notes,owner,network,interval_minutes,enabled,created_at) VALUES (?,?,?,?,?,?,?,?,?,?,?)`)
      .bind(id, u.toString(), String(b.provider), b.campaign ?? null, (b.labels ?? []).join?.(',') ?? String(b.labels ?? ''), b.notes ?? null, b.owner ?? null, b.network ?? null, iv, b.enabled === false ? 0 : 1, new Date().toISOString()).run();
    return json({ id }, 201);
  }
  if ((m = /^\/api\/smartlinks\/([\w-]+)$/.exec(p)) && M === 'PATCH') {
    const b = await req.json<any>();
    if (b.interval_minutes != null && !INTERVALS.includes(+b.interval_minutes)) return json({ error: 'bad interval' }, 400);
    await env.DB.prepare(`UPDATE smartlinks SET enabled=COALESCE(?,enabled), interval_minutes=COALESCE(?,interval_minutes), campaign=COALESCE(?,campaign),
      labels=COALESCE(?,labels), notes=COALESCE(?,notes), owner=COALESCE(?,owner), network=COALESCE(?,network),
      probe_interval_minutes=CASE WHEN ? THEN ? ELSE probe_interval_minutes END WHERE id=?`)
      .bind(b.enabled == null ? null : b.enabled ? 1 : 0, b.interval_minutes ?? null, b.campaign ?? null, b.labels?.join?.(',') ?? b.labels ?? null, b.notes ?? null, b.owner ?? null, b.network ?? null, 'probe_interval_minutes' in b ? 1 : 0, b.probe_interval_minutes ?? null, m[1]).run();
    return json({ ok: true });
  }
  if ((m = /^\/api\/smartlinks\/([\w-]+)$/.exec(p)) && M === 'DELETE') { await env.DB.prepare('UPDATE smartlinks SET enabled=0 WHERE id=?').bind(m[1]).run(); return json({ ok: true, note: 'disabled; history kept' }); }
  if ((m = /^\/api\/smartlinks\/([\w-]+)\/check$/.exec(p)) && M === 'POST') return json(await checkLink(env, m[1]));
  if ((m = /^\/api\/smartlinks\/([\w-]+)\/accept-destination$/.exec(p)) && M === 'POST') {
    const last = await env.DB.prepare(`SELECT final_domain FROM smartlink_checks WHERE link_id=? AND outcome='ok' ORDER BY id DESC LIMIT 1`).bind(m[1]).first();
    if (!last) return json({ error: 'no successful check' }, 400);
    await env.DB.batch([env.DB.prepare('UPDATE smartlinks SET baseline_domain=? WHERE id=?').bind(last.final_domain, m[1]),
      env.DB.prepare(`UPDATE alerts SET resolved_at=? WHERE link_id=? AND type='destination_change' AND resolved_at IS NULL`).bind(new Date().toISOString(), m[1])]);
    return json({ ok: true, baseline_domain: last.final_domain });
  }
  if ((m = /^\/api\/smartlinks\/([\w-]+)\/checks$/.exec(p))) return json((await env.DB.prepare(`SELECT * FROM smartlink_checks WHERE link_id=? ORDER BY id DESC LIMIT 100`).bind(m[1]).all()).results);
  if ((m = /^\/api\/smartlinks\/checks\/(\d+)\/hops$/.exec(p))) return json((await env.DB.prepare(`SELECT * FROM smartlink_hops WHERE check_id=? ORDER BY n`).bind(+m[1]).all()).results);
  // Client-facing link report: one shareable document per link — what it is, where it goes now,
  // its redirect chain, recent health and any open issues. Read-only, from stored evidence.
  if ((m = /^\/api\/smartlinks\/([\w-]+)\/link-report(\.html)?$/.exec(p))) {
    const link = await env.DB.prepare('SELECT * FROM smartlinks WHERE id=?').bind(m[1]).first();
    if (!link) return json({ error: 'not found' }, 404);
    const latest = await env.DB.prepare(`SELECT * FROM smartlink_checks WHERE link_id=? ORDER BY id DESC LIMIT 1`).bind(m[1]).first();
    const hops = latest ? (await env.DB.prepare('SELECT * FROM smartlink_hops WHERE check_id=? ORDER BY n').bind(latest.id).all()).results : [];
    const history = (await env.DB.prepare(`SELECT ts, location, outcome, hops, total_ms, final_domain, final_status FROM smartlink_checks WHERE link_id=? ORDER BY id DESC LIMIT 30`).bind(m[1]).all()).results;
    const stats = await env.DB.prepare(`SELECT COUNT(*) checks, ROUND(100.0*AVG(outcome='ok'),1) availability_pct, CAST(AVG(CASE WHEN outcome='ok' THEN total_ms END) AS INT) avg_ms, MIN(ts) since FROM smartlink_checks WHERE link_id=? AND outcome!='blocked_by_robots'`).bind(m[1]).first();
    const issues = (await env.DB.prepare(`SELECT type, severity, message, recommendation, created_at, resolved_at FROM alerts WHERE link_id=? ORDER BY id DESC LIMIT 20`).bind(m[1]).all()).results;
    const report = { generated_at: new Date().toISOString(),
      link: { url: link.url, provider: link.provider, campaign: link.campaign, labels: link.labels, owner: link.owner, monitoring: link.enabled ? `every ${link.interval_minutes} min` : 'paused', accepted_destination: link.baseline_domain },
      current: latest ? { checked_at: latest.ts, from: latest.location, outcome: latest.outcome, final_url: latest.final_url, final_domain: latest.final_domain, status: latest.final_status, category: latest.category, load_ms: latest.total_ms } : null,
      redirect_chain: hops.map((h: any) => ({ step: h.n + 1, status: h.status, kind: h.kind, url: h.url, domain: h.domain, latency_ms: h.latency_ms })),
      reliability: stats, open_issues: issues.filter((i: any) => !i.resolved_at), history };
    if (!m[2]) return json(report);
    return new Response(linkReportHtml(report), { headers: { 'content-type': 'text/html; charset=utf-8' } });
  }
  if (p === '/api/smartlinks/history') return json((await env.DB.prepare(`SELECT c.id, c.ts, c.location, c.outcome, c.hops, c.total_ms, c.final_domain, c.final_status, c.category, c.error, s.provider, s.url
      FROM smartlink_checks c JOIN smartlinks s ON s.id=c.link_id ORDER BY c.id DESC LIMIT 300`).all()).results);
  if (p === '/api/smartlinks/overview') {
    const D = env.DB, day = new Date(Date.now() - 864e5).toISOString();
    const [links, checks, providers, dest, locs, alerts] = await Promise.all([
      D.prepare(`SELECT COUNT(*) total, SUM(enabled) monitored FROM smartlinks`).first(),
      D.prepare(`SELECT COUNT(*) n, ROUND(100.0*AVG(outcome='ok'),1) success_pct, CAST(AVG(CASE WHEN outcome='ok' THEN total_ms END) AS INT) avg_ms,
        SUM(outcome='broken') broken, SUM(outcome='loop') loops FROM smartlink_checks WHERE ts > ? AND outcome!='blocked_by_robots'`).bind(day).first(),
      D.prepare(`SELECT s.provider, COUNT(DISTINCT s.id) links, COUNT(c.id) checks, ROUND(100.0*AVG(c.outcome='ok'),1) success_pct, CAST(AVG(CASE WHEN c.outcome='ok' THEN c.total_ms END) AS INT) avg_ms,
        ROUND(AVG(CASE WHEN c.outcome='ok' THEN c.hops END),1) avg_hops FROM smartlinks s LEFT JOIN smartlink_checks c ON c.link_id=s.id AND c.outcome!='blocked_by_robots' GROUP BY s.provider ORDER BY s.provider`).all(),
      D.prepare(`SELECT final_domain, category, COUNT(*) n, MAX(ts) last_seen, MIN(ssl_ok) ssl_min, MAX(reputation) reputation FROM smartlink_checks WHERE outcome='ok' GROUP BY final_domain, category ORDER BY n DESC LIMIT 50`).all(),
      D.prepare(`SELECT location, COUNT(*) checks, ROUND(100.0*AVG(outcome='ok'),1) success_pct, CAST(AVG(CASE WHEN outcome='ok' THEN total_ms END) AS INT) avg_ms FROM smartlink_checks GROUP BY location`).all(),
      D.prepare(`SELECT a.*, s.url FROM alerts a LEFT JOIN smartlinks s ON s.id=a.link_id ORDER BY a.resolved_at IS NOT NULL, a.id DESC LIMIT 100`).all(),
    ]);
    return json({ links, last24h: checks, providers: providers.results, destinations: dest.results, locations: locs.results, alerts: alerts.results });
  }
  if ((m = /^\/api\/alerts\/(\d+)\/resolve$/.exec(p)) && M === 'POST') { await env.DB.prepare('UPDATE alerts SET resolved_at=? WHERE id=?').bind(new Date().toISOString(), +m[1]).run(); return json({ ok: true }); }
  if (p === '/api/smartlinks/analyst' && M === 'GET') return json({ suggested: SUGGESTED });
  if (p === '/api/smartlinks/analyst' && M === 'POST') return json(await ask(env, String((await req.json<any>()).question ?? '')));
  if (p === '/api/smartlinks/schedule-now' && M === 'POST') return json({ queued: await scheduleDue(env) });
  if (p === '/api/smartlinks/discrepancies') return json(await reportingDiscrepancies(env));
  return null;
}
export { checkLink, scheduleDue, reportingDiscrepancies };

const _esc = (v: unknown) => String(v ?? '').replace(/[&<>"]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]!));
function linkReportHtml(r: any): string {
  const t = (v: string) => (v ?? '').slice(0, 16).replace('T', ' ');
  const rows = (a: any[], cols: [string, (x: any) => any][]) => `<table><tr>${cols.map(c => `<th>${c[0]}</th>`).join('')}</tr>${a.map(x => `<tr>${cols.map(c => `<td>${_esc(c[1](x))}</td>`).join('')}</tr>`).join('') || `<tr><td colspan=${cols.length}>No data</td></tr>`}</table>`;
  const cur = r.current;
  return `<!doctype html><meta charset=utf-8><title>Link report — ${_esc(r.link.provider)}</title><style>
body{font:14px/1.5 system-ui;max-width:900px;margin:28px auto;color:#1b2333;padding:0 16px}h1{font-size:20px}h2{font-size:15px;margin-top:26px}
table{border-collapse:collapse;width:100%;margin:8px 0}td,th{border-bottom:1px solid #e3e7ee;padding:7px 9px;text-align:left;font-size:13px;overflow-wrap:anywhere}
.k{display:inline-block;margin:0 20px 10px 0}.k b{display:block;font-size:20px}.ok{color:#128a4e}.bad{color:#c22e3f}.mut{color:#687}.chip{display:inline-block;padding:2px 8px;border-radius:4px;background:#eef2fb;font-size:12px;margin-right:6px}</style>
<h1>Smartlink report</h1><p class=mut>${_esc(r.link.provider)}${r.link.campaign ? ' · ' + _esc(r.link.campaign) : ''} · generated ${_esc(t(r.generated_at))}</p>
<p><span class=chip>${_esc(r.link.monitoring)}</span>${(r.link.labels || '').split(',').filter(Boolean).map((l: string) => `<span class=chip>${_esc(l)}</span>`).join('')}</p>
<p><b>Link:</b> <code>${_esc(r.link.url)}</code></p>
<div>${cur ? `<span class=k><span class=mut>Status</span><b class="${cur.outcome === 'ok' ? 'ok' : 'bad'}">${_esc(cur.outcome)}</b></span><span class=k><span class=mut>Destination</span><b>${_esc(cur.final_domain ?? '—')}</b></span><span class=k><span class=mut>Category</span><b>${_esc(cur.category ?? '—')}</b></span><span class=k><span class=mut>Load</span><b>${_esc(cur.load_ms ?? '—')} ms</b></span>` : '<p>No checks yet.</p>'}
<span class=k><span class=mut>Availability</span><b>${_esc(r.reliability?.availability_pct ?? '—')}%</b></span><span class=k><span class=mut>Avg latency</span><b>${_esc(r.reliability?.avg_ms ?? '—')} ms</b></span><span class=k><span class=mut>Checks</span><b>${_esc(r.reliability?.checks ?? 0)}</b></span></div>
${cur ? `<p><b>Final URL:</b> <code>${_esc(cur.final_url)}</code></p>` : ''}
<h2>Redirect chain</h2>${rows(r.redirect_chain, [['Step', x => x.step], ['Status', x => x.status], ['Type', x => x.kind], ['Domain', x => x.domain], ['Latency', x => x.latency_ms + ' ms'], ['URL', x => x.url]])}
${r.open_issues.length ? `<h2>Open issues</h2>${rows(r.open_issues, [['Severity', x => x.severity], ['Issue', x => x.message], ['Recommended action', x => x.recommendation]])}` : '<h2>Open issues</h2><p class=ok>None.</p>'}
<h2>Recent checks</h2>${rows(r.history, [['When', x => t(x.ts)], ['From', x => x.location], ['Outcome', x => x.outcome], ['Hops', x => x.hops], ['Latency', x => (x.total_ms ?? '—') + ' ms'], ['Destination', x => x.final_domain], ['Status', x => x.final_status]])}
<p class=mut style=margin-top:28px>AdTest Engine · monitoring report from recorded checks.</p>`;
}
