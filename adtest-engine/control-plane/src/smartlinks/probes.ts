// Runner-facing endpoints for browser probes (Playwright + mitmproxy on external compute).
import { detectAnomalies } from './service';
import { classify } from './classify';
import type { Inspection } from './inspect';

const json = (d: unknown, status = 200) => new Response(JSON.stringify(d), { status, headers: { 'content-type': 'application/json' } });
const now = () => new Date().toISOString();

export async function probeRunnerApi(req: Request, env: any, p: string): Promise<Response | null> {
  if (p === '/api/runner/probe-lease') {
    const b = await req.json<any>();
    // D1 serialises writes, so this UPDATE ... RETURNING is an atomic lease.
    const job = await env.DB.prepare(`UPDATE smartlink_probes SET status='leased', leased_at=?, runner_id=?, region=?
      WHERE id=(SELECT id FROM smartlink_probes WHERE (status='queued' OR (status='leased' AND leased_at < ?))
        AND (requested_region IS NULL OR requested_region=?) ORDER BY id LIMIT 1) RETURNING id, link_id, requested_region`)
      .bind(now(), String(b.runnerId ?? ''), String(b.region ?? 'unspecified'), new Date(Date.now() - 600e3).toISOString(), String(b.region ?? 'unspecified')).first();
    if (!job) return json({ job: null });
    const link = await env.DB.prepare('SELECT url FROM smartlinks WHERE id=?').bind(job.link_id).first();
    return json({ job: { probeId: job.id, linkId: job.link_id, url: link.url, requestedRegion: job.requested_region ?? null } });
  }
  if (p === '/api/runner/probe-report') {
    const b = await req.json<any>(); const r = b.report;
    const probe = await env.DB.prepare(`SELECT * FROM smartlink_probes WHERE id=? AND status='leased'`).bind(b.probeId).first();
    if (!probe) return json({ error: 'unknown or not leased probe' }, 409);
    const link = await env.DB.prepare('SELECT * FROM smartlinks WHERE id=?').bind(probe.link_id).first();
    const key = `probes/${probe.link_id}/${probe.id}`;
    await env.REPORTS.put(`${key}/report.json`, JSON.stringify(r), { httpMetadata: { contentType: 'application/json' } });
    if (b.har) await env.REPORTS.put(`${key}/network.har`, JSON.stringify(b.har), { httpMetadata: { contentType: 'application/json' } });
    const hops = (r.redirects?.hops ?? []) as any[];
    const finalDomain = r.final?.domain ?? null;
    const cls = r.outcome === 'ok' ? classify(finalDomain, r.final?.title ?? null, '') : { category: 'unreachable', signals: [] as string[] };
    const chain = hops.map(h => `${h.domain}:${h.status ?? 'x'}`).join('>');
    const loc = `runner:${probe.region}`;                     // operator-declared runner region (real machine, not simulated)
    const row = await env.DB.prepare(`INSERT INTO smartlink_checks (link_id, ts, location, outcome, hops, total_ms, final_url, final_domain, final_status, ssl_ok,
        category, category_signals, reputation, title, chain_signature, error) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?) RETURNING id`)
      .bind(link.id, now(), loc, r.outcome, hops.length, r.total_ms, r.final?.url, finalDomain, r.final?.status, r.final?.url?.startsWith('https:') ? (r.network?.upstream_tls_ok ? 1 : 0) : null,
        cls.category, ['browser_probe', ...cls.signals].join(','), 'not_checked:browser probe', r.final?.title, chain, r.error).first();
    if (hops.length) await env.DB.batch(hops.map((h, n) => env.DB.prepare('INSERT INTO smartlink_hops VALUES (?,?,?,?,?,?,?,?)')
      .bind(row.id, n, h.url, h.domain, h.status, h.latency_ms, h.kind, h.location_header)));
    const items = r.cookies?.items ?? [];
    await env.DB.prepare(`UPDATE smartlink_probes SET status='done', finished_at=?, check_id=?, report_key=?, har_key=?, outcome=?, final_url=?, load_ms=?, lcp_ms=?,
        js_navigations=?, cookies=?, third_party_cookies=?, cmp_detected=?, blocked_requests=?, error=? WHERE id=?`)
      .bind(now(), row.id, `${key}/report.json`, b.har ? `${key}/network.har` : null, r.outcome, r.final?.url, r.performance?.load_ms ?? null, r.performance?.lcp_ms ?? null,
        r.redirects?.js_navigations ?? 0, items.length, items.filter((c: any) => c.party === 'third').length, r.consent?.cmp_detected ? 1 : 0,
        r.network?.blocked?.length ?? 0, r.error ?? null, probe.id).run();
    const insp = { outcome: r.outcome, hops, total_ms: r.total_ms, final_url: r.final?.url, final_domain: finalDomain, final_status: r.final?.status,
      ssl_ok: null, title: r.final?.title, page_bytes: null, body_sample: '', error: r.error, chain_signature: chain } as unknown as Inspection;
    await detectAnomalies(env, link, row.id, { ...insp, category: cls.category, rep: 'not_checked' });
    return json({ ok: true, check_id: row.id, report_key: `${key}/report.json` });
  }
  return null;
}

// Admin-facing
export async function probeAdminApi(req: Request, env: any, p: string): Promise<Response | null> {
  let m: RegExpExecArray | null;
  if ((m = /^\/api\/smartlinks\/([\w-]+)\/probe$/.exec(p)) && req.method === 'POST') {
    const active = (await env.DB.prepare(`SELECT DISTINCT region FROM runners WHERE kind='browser-probe' AND last_seen > ? ORDER BY region`).bind(new Date(Date.now() - 120000).toISOString()).all()).results as { region: string }[];
    const regions = active.map(x => x.region).filter(Boolean);
    const ids: number[] = [];
    if (regions.length) {
      for (const region of regions) {
        const row = await env.DB.prepare(`INSERT INTO smartlink_probes (link_id, status, requested_at, requested_region) VALUES (?, 'queued', ?, ?) RETURNING id`)
          .bind(m[1], now(), region).first() as { id: number } | null;
        if (row) ids.push(row.id);
      }
    } else {
      const row = await env.DB.prepare(`INSERT INTO smartlink_probes (link_id, status, requested_at, requested_region) VALUES (?, 'queued', ?, NULL) RETURNING id`)
        .bind(m[1], now()).first() as { id: number } | null;
      if (row) ids.push(row.id);
    }
    await env.DB.prepare('UPDATE smartlinks SET last_probe_at=? WHERE id=?').bind(now(), m[1]).run();
    return json({ probe_id: ids[0] ?? null, probe_ids: ids, regions: regions.length ? regions : ['any online browser-probe runner'], status: 'queued' });
  }
  if (p === '/api/smartlinks/probes') return json((await env.DB.prepare(`SELECT p.*, s.provider, s.url FROM smartlink_probes p JOIN smartlinks s ON s.id=p.link_id ORDER BY p.id DESC LIMIT 200`).all()).results);
  if ((m = /^\/api\/smartlinks\/probes\/(\d+)\/(report|har)$/.exec(p))) {
    const pr = await env.DB.prepare('SELECT report_key, har_key FROM smartlink_probes WHERE id=?').bind(+m[1]).first();
    const o = pr && await env.REPORTS.get(m[2] === 'har' ? pr.har_key : pr.report_key);
    return o ? new Response(o.body, { headers: { 'content-type': 'application/json', ...(m[2] === 'har' ? { 'content-disposition': `attachment; filename="probe-${m[1]}.har"` } : {}) } }) : json({ error: 'not found' }, 404);
  }
  return null;
}
