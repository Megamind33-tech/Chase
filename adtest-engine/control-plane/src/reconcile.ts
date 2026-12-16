// Financial reconciliation uses two independent, genuine records:
// (1) first-party ad impressions measured by the publisher and (2) provider-reported impressions
// and revenue. Ad requests and sessions are deliberately NOT treated as impressions.
type Env = { DB: D1Database };
const pctDelta = (reported: number | null, firstParty: number | null) => {
  if (firstParty == null || reported == null || firstParty === 0) return null;
  return +(((reported - firstParty) / firstParty) * 100).toFixed(1);
};
const finiteCount = (v: string | undefined, column: string) => {
  if (v == null || v.trim() === '') return 0;
  const n = Number(v);
  if (!Number.isSafeInteger(n) || n < 0) throw new Error(`invalid non-negative integer in ${column}`);
  return n;
};

export interface FirstPartyRow { date: string; sessions: number; ad_requests: number; impressions: number | null; clicks: number }
export function parseFirstPartyCsv(text: string): FirstPartyRow[] {
  const lines = text.trim().split(/\r?\n/);
  if (lines.length < 2) throw new Error('CSV needs a header and at least one data row');
  const hdr = lines.shift()!.toLowerCase().split(',').map(s => s.trim());
  const ix = (k: string, required = true) => { const i = hdr.indexOf(k); if (i < 0 && required) throw new Error(`csv missing column ${k}`); return i; };
  const di = ix('date'), si = ix('sessions', false), ai = ix('ad_requests', false), ii = ix('impressions', false), ci = ix('clicks', false);
  if (ai < 0 && si < 0 && ii < 0) throw new Error('CSV needs at least impressions, ad_requests or sessions');
  return lines.filter(Boolean).map((l, rowIndex) => {
    const c = l.split(',');
    const date = c[di]?.trim() ?? '';
    if (!/^\d{4}-\d{2}-\d{2}$/.test(date) || Number.isNaN(Date.parse(date))) throw new Error(`invalid date on CSV row ${rowIndex + 2}`);
    return { date, sessions: si >= 0 ? finiteCount(c[si], 'sessions') : 0,
      ad_requests: ai >= 0 ? finiteCount(c[ai], 'ad_requests') : 0,
      impressions: ii >= 0 && c[ii]?.trim() !== '' ? finiteCount(c[ii], 'impressions') : null,
      clicks: ci >= 0 ? finiteCount(c[ci], 'clicks') : 0 };
  });
}

// The provider's own observed eCPM is used only to create an indicative exposure estimate.
// It is never labelled confirmed loss or payable revenue.
function classify(rep: any, fp: any) {
  if (!fp) return { status: 'no_first_party', severity: 'info', note: 'Provider reported, but no first-party analytics were imported for this day.' };
  if (!rep) return { status: 'no_report', severity: 'warning', note: 'First-party activity was measured, but no provider report was imported for this day.' };
  const clickDelta = pctDelta(rep.clicks, fp.clicks);
  if (fp.impressions == null) return { status: 'insufficient_impression_evidence', severity: 'info', clickDelta,
    note: 'First-party ad requests are not equivalent to rendered ad impressions. Import first-party impressions before calculating impression variance or revenue exposure.' };
  const impDelta = pctDelta(rep.impressions, fp.impressions);
  if (impDelta != null && impDelta <= -25) return { status: 'under_reported', severity: 'critical', impDelta, clickDelta,
    note: `Provider reported ${Math.abs(impDelta)}% fewer impressions than the publisher measured. This is a reconciliation discrepancy requiring investigation, not proof of lost revenue.` };
  if (impDelta != null && impDelta >= 50) return { status: 'over_reported', severity: 'warning', impDelta, clickDelta,
    note: `Provider reported ${impDelta}% more impressions than the publisher measured. Check counting definitions, duplicate events and instrumentation.` };
  return { status: 'reconciled', severity: 'ok', impDelta, clickDelta, note: 'Provider and first-party impression counts are within the configured tolerance.' };
}

export async function reconcile(env: Env, opts: { network?: string; days?: number } = {}) {
  const days = Math.min(Math.max(opts.days ?? 30, 1), 180);
  const since = new Date(Date.now() - days * 864e5).toISOString().slice(0, 10);
  const bind: any[] = [since]; let netClause = '';
  if (opts.network) { netClause = ' AND network=?'; bind.push(opts.network); }
  const reported = (await env.DB.prepare(`SELECT network, date, impressions, clicks, revenue_usd, currency, source, imported_at FROM revenue_reports WHERE date>=?${netClause}`).bind(...bind).all<any>()).results;
  const firstParty = (await env.DB.prepare(`SELECT network, date, sessions, ad_requests, impressions, clicks, source, imported_at FROM first_party_analytics WHERE date>=?${netClause}`).bind(...bind).all<any>()).results;
  const key = (r: any) => `${r.network}\u0000${r.date}`;
  const repMap = new Map(reported.map(r => [key(r), r])), fpMap = new Map(firstParty.map(r => [key(r), r]));
  const keys = [...new Set([...repMap.keys(), ...fpMap.keys()])].sort().reverse();

  const rows = keys.map(k => {
    const [network, date] = k.split('\u0000'); const rep = repMap.get(k), fp = fpMap.get(k);
    const c = classify(rep, fp);
    const missingImpressions = rep && fp?.impressions != null ? Math.max(0, fp.impressions - (rep.impressions || 0)) : null;
    const observedEcpm = rep && rep.currency === 'USD' && rep.impressions > 0 && Number.isFinite(rep.revenue_usd)
      ? +(rep.revenue_usd / rep.impressions * 1000).toFixed(4) : null;
    const estimatedExposureUsd = c.status === 'under_reported' && missingImpressions != null && observedEcpm != null
      ? +(missingImpressions * observedEcpm / 1000).toFixed(2) : null;
    return { network, date,
      reported: rep ? { impressions: rep.impressions, clicks: rep.clicks, revenue_usd: rep.revenue_usd, currency: rep.currency, source: rep.source, imported_at: rep.imported_at } : null,
      first_party: fp ? { sessions: fp.sessions, ad_requests: fp.ad_requests, impressions: fp.impressions, clicks: fp.clicks, source: fp.source, imported_at: fp.imported_at } : null,
      ...c, missing_impressions: missingImpressions, observed_ecpm_usd: observedEcpm,
      estimated_revenue_exposure_usd: estimatedExposureUsd,
      estimate_basis: estimatedExposureUsd == null ? null : 'first-party impressions minus provider impressions, multiplied by same-day provider-reported USD revenue per 1,000 provider impressions',
      estimate_block_reason: estimatedExposureUsd == null ? (rep && rep.currency !== 'USD' ? 'Provider revenue is not denominated in USD; no USD exposure estimate is produced without a documented FX conversion.' : 'Comparable first-party impressions and a valid USD provider revenue basis are required.') : null,
      evidence_receipt: {
        receipt_id: `${network}:${date}`, date, network,
        provider_source: rep?.source ?? null, provider_imported_at: rep?.imported_at ?? null,
        first_party_source: fp?.source ?? null, first_party_imported_at: fp?.imported_at ?? null,
        provider_impressions: rep?.impressions ?? null, first_party_impressions: fp?.impressions ?? null,
        provider_revenue_usd: rep?.revenue_usd ?? null, currency: rep?.currency ?? null,
        missing_impressions: missingImpressions, observed_ecpm_usd: observedEcpm,
        estimated_revenue_exposure_usd: estimatedExposureUsd,
        classification: c.status,
        limitation: estimatedExposureUsd == null ? (rep && rep.currency !== 'USD' ? 'Provider revenue is not USD. No USD estimate is made because no exchange-rate source, timestamp or conversion method has been supplied.' : 'No comparable first-party impression and provider USD revenue basis; no financial estimate is made.')
          : 'Indicative exposure only. It is not confirmed lost revenue, a receivable, or proof of provider underpayment. Validate ad-unit eligibility, fill, counting windows, invalid-traffic adjustments and reporting definitions.'
      }
    };
  });
  const byNet: Record<string, any> = {};
  for (const r of rows) {
    const n = (byNet[r.network] ??= { network: r.network, days: 0, reconciled: 0, under_reported: 0, over_reported: 0,
      no_report: 0, no_first_party: 0, insufficient_impression_evidence: 0, reported_impressions: 0,
      first_party_impressions: 0, first_party_ad_requests: 0, reported_clicks: 0, first_party_clicks: 0,
      estimated_revenue_exposure_usd: 0, exposure_days: 0, revenue_by_currency: {} });
    n.days++; n[r.status]++;
    if (r.reported) {
      n.reported_impressions += r.reported.impressions || 0; n.reported_clicks += r.reported.clicks || 0;
      const cur = r.reported.currency || 'USD'; n.revenue_by_currency[cur] = +(((n.revenue_by_currency[cur] || 0) + (r.reported.revenue_usd || 0)).toFixed(2));
    }
    if (r.first_party) {
      n.first_party_ad_requests += r.first_party.ad_requests || 0;
      n.first_party_clicks += r.first_party.clicks || 0;
      if (r.first_party.impressions != null) n.first_party_impressions += r.first_party.impressions;
    }
    if (r.estimated_revenue_exposure_usd != null) {
      n.estimated_revenue_exposure_usd = +(n.estimated_revenue_exposure_usd + r.estimated_revenue_exposure_usd).toFixed(2);
      n.exposure_days++;
    }
  }
  for (const n of Object.values(byNet) as any[]) {
    n.impression_variance_pct = pctDelta(n.reported_impressions, n.first_party_impressions);
    n.click_variance_pct = pctDelta(n.reported_clicks, n.first_party_clicks);
  }
  const exposureRows = rows.filter(r => r.estimated_revenue_exposure_usd != null);
  return { window_days: days, since, summary: Object.values(byNet), rows,
    financial_evidence: {
      estimated_revenue_exposure_usd: +exposureRows.reduce((sum, r) => sum + (r.estimated_revenue_exposure_usd ?? 0), 0).toFixed(2),
      currency: 'USD', days_with_estimate: exposureRows.length,
      label: 'Indicative revenue exposure — not confirmed loss',
      formula: '(publisher-measured impressions − provider-reported impressions, floored at zero) × same-day provider-reported eCPM',
      exclusions: ['No estimate where first-party impressions are missing.', 'Ad requests and sessions are not substituted for impressions.', 'Synthetic test events are never used in this calculation.']
    },
    totals: { compared: rows.length, leaks: rows.filter(r => r.status === 'under_reported').length,
      over: rows.filter(r => r.status === 'over_reported').length, missing_reports: rows.filter(r => r.status === 'no_report').length,
      insufficient_impression_evidence: rows.filter(r => r.status === 'insufficient_impression_evidence').length }
  };
}
