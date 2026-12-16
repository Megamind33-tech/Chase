// Reporting reconciliation: provider-reported figures (revenue_reports, imported & real) vs the
// operator's first-party analytics (first_party_analytics, real visitors they measured).
// Both sides are genuine data. Nothing here involves synthetic test traffic, and no revenue is
// inferred — the gaps flagged are measurement/attribution discrepancies, not earnings estimates.
type Env = { DB: D1Database };
const pctDelta = (reported: number | null, firstParty: number | null) => {
  if (firstParty == null || reported == null || firstParty === 0) return null;
  return +(((reported - firstParty) / firstParty) * 100).toFixed(1);
};

export interface FirstPartyRow { date: string; sessions: number; ad_requests: number; clicks: number }
export function parseFirstPartyCsv(text: string): FirstPartyRow[] {
  const lines = text.trim().split(/\r?\n/);
  const hdr = lines.shift()!.toLowerCase().split(',').map(s => s.trim());
  const ix = (k: string, required = true) => { const i = hdr.indexOf(k); if (i < 0 && required) throw new Error(`csv missing column ${k}`); return i; };
  const di = ix('date'), si = ix('sessions', false), ai = ix('ad_requests', false), ci = ix('clicks', false);
  if (ai < 0 && si < 0) throw new Error('csv needs at least ad_requests or sessions');
  return lines.filter(Boolean).map(l => { const c = l.split(',');
    return { date: c[di].trim(), sessions: si >= 0 ? +c[si] : 0, ad_requests: ai >= 0 ? +c[ai] : 0, clicks: ci >= 0 ? +c[ci] : 0 }; });
}

// Classify one network+date comparison into an actionable status.
function classify(rep: any, fp: any) {
  if (!fp) return { status: 'no_first_party', severity: 'info', note: 'Provider reported, but no first-party analytics imported for this day.' };
  if (!rep) return { status: 'no_report', severity: 'warning', note: 'First-party traffic measured, but the provider reported nothing for this day.' };
  const impBase = fp.ad_requests || fp.sessions || 0;
  const impDelta = pctDelta(rep.impressions, impBase);
  const clickDelta = pctDelta(rep.clicks, fp.clicks);
  // A "leak": provider counted far fewer impressions than first-party ad requests → unpaid/uncredited traffic.
  if (impDelta != null && impDelta <= -25) return { status: 'under_reported', severity: 'critical', impDelta, clickDelta,
    note: `Provider counted ${Math.abs(impDelta)}% fewer impressions than first-party ad requests — possible uncredited traffic or measurement gap.` };
  if (impDelta != null && impDelta >= 50) return { status: 'over_reported', severity: 'warning', impDelta, clickDelta,
    note: `Provider counted ${impDelta}% more impressions than first-party ad requests — check for double-counting or a tracking bug.` };
  return { status: 'reconciled', severity: 'ok', impDelta, clickDelta, note: 'Provider figures are within tolerance of first-party analytics.' };
}

export async function reconcile(env: Env, opts: { network?: string; days?: number } = {}) {
  const days = Math.min(Math.max(opts.days ?? 30, 1), 180);
  const since = new Date(Date.now() - days * 864e5).toISOString().slice(0, 10);
  const bind: any[] = [since]; let netClause = '';
  if (opts.network) { netClause = ' AND network=?'; bind.push(opts.network); }
  const reported = (await env.DB.prepare(`SELECT network, date, impressions, clicks, revenue_usd, currency FROM revenue_reports WHERE date>=?${netClause}`).bind(...bind).all<any>()).results;
  const firstParty = (await env.DB.prepare(`SELECT network, date, sessions, ad_requests, clicks FROM first_party_analytics WHERE date>=?${netClause}`).bind(...bind).all<any>()).results;
  const key = (r: any) => `${r.network}\u0000${r.date}`;
  const repMap = new Map(reported.map(r => [key(r), r])), fpMap = new Map(firstParty.map(r => [key(r), r]));
  const keys = [...new Set([...repMap.keys(), ...fpMap.keys()])].sort().reverse();

  const rows = keys.map(k => { const [network, date] = k.split('\u0000'); const rep = repMap.get(k), fp = fpMap.get(k);
    const c = classify(rep, fp);
    return { network, date,
      reported: rep ? { impressions: rep.impressions, clicks: rep.clicks, revenue_usd: rep.revenue_usd, currency: rep.currency } : null,
      first_party: fp ? { ad_requests: fp.ad_requests, sessions: fp.sessions, clicks: fp.clicks } : null, ...c };
  });
  // Per-network summary.
  const byNet: Record<string, any> = {};
  for (const r of rows) { const n = (byNet[r.network] ??= { network: r.network, days: 0, reconciled: 0, under_reported: 0, over_reported: 0, no_report: 0, no_first_party: 0,
      reported_impressions: 0, first_party_ad_requests: 0, reported_clicks: 0, first_party_clicks: 0, revenue_by_currency: {} });
    n.days++; n[r.status]++;
    if (r.reported) { n.reported_impressions += r.reported.impressions || 0; n.reported_clicks += r.reported.clicks || 0;
      const cur = r.reported.currency || 'USD'; n.revenue_by_currency[cur] = +(((n.revenue_by_currency[cur] || 0) + (r.reported.revenue_usd || 0)).toFixed(2)); }
    if (r.first_party) { n.first_party_ad_requests += r.first_party.ad_requests || 0; n.first_party_clicks += r.first_party.clicks || 0; }
  }
  for (const n of Object.values(byNet) as any[]) {
    n.impression_variance_pct = pctDelta(n.reported_impressions, n.first_party_ad_requests);
    n.click_variance_pct = pctDelta(n.reported_clicks, n.first_party_clicks);
  }
  return { window_days: days, since, summary: Object.values(byNet), rows,
    totals: { compared: rows.length, leaks: rows.filter(r => r.status === 'under_reported').length,
      over: rows.filter(r => r.status === 'over_reported').length, missing_reports: rows.filter(r => r.status === 'no_report').length } };
}
