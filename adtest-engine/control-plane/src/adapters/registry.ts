import type { NetworkAdapter, DailyStat } from './types';

const ymd = (d: string) => { const [y, m, day] = d.split('-'); return { y, m: String(+m), d: String(+day) }; };

const adsense: NetworkAdapter = {
  id: 'adsense', name: 'Google AdSense',
  capabilities: { reportingApi: 'verified', auth: 'OAuth 2.0 (adsense.readonly) — refresh token',
    testEnvironment: 'No sandbox. Use data-adtest="on" on ad units during development; never load units under synthetic traffic.',
    notes: 'AdSense Management API v2 accounts.reports.generate.' },
  configFields: ['account', 'client_id', 'client_secret', 'refresh_token'],
  async fetchDaily(c, start, end) {
    const tok = await fetch('https://oauth2.googleapis.com/token', { method: 'POST',
      body: new URLSearchParams({ client_id: c.client_id, client_secret: c.client_secret, refresh_token: c.refresh_token, grant_type: 'refresh_token' }) });
    if (!tok.ok) throw new Error(`oauth ${tok.status}`);
    const { access_token } = await tok.json() as { access_token: string };
    const s = ymd(start), e = ymd(end);
    const q = new URLSearchParams({ dateRange: 'CUSTOM', 'startDate.year': s.y, 'startDate.month': s.m, 'startDate.day': s.d,
      'endDate.year': e.y, 'endDate.month': e.m, 'endDate.day': e.d, dimensions: 'DATE', currencyCode: 'USD' });
    for (const m of ['IMPRESSIONS', 'CLICKS', 'ESTIMATED_EARNINGS']) q.append('metrics', m);
    const r = await fetch(`https://adsense.googleapis.com/v2/${c.account}/reports:generate?${q}`, { headers: { authorization: `Bearer ${access_token}` } });
    if (!r.ok) throw new Error(`adsense ${r.status}: ${await r.text()}`);
    const j = await r.json() as { rows?: { cells: { value: string }[] }[] };
    return (j.rows ?? []).map(row => ({ date: row.cells[0].value, impressions: +row.cells[1].value, clicks: +row.cells[2].value, revenue_usd: +row.cells[3].value }));
  },
};

const stub = (id: string, name: string, caps: NetworkAdapter['capabilities'], fields: string[] = []): NetworkAdapter =>
  ({ id, name, capabilities: caps, configFields: fields });

export const ADAPTERS: NetworkAdapter[] = [
  adsense,
  stub('admanager', 'Google Ad Manager', { reportingApi: 'verified', auth: 'Service account added to the network',
    testEnvironment: 'Test network / test line items; Ad Manager forbids artificial inflation.',
    notes: 'ReportService (SOAP) or Ad Manager API (REST). Adapter pending: run report job, poll, download CSV. Use CSV import meanwhile.' }, ['network_code', 'service_account_json']),
  stub('monetag', 'Monetag', { reportingApi: 'unverified', auth: 'Publisher API token (per dashboard)',
    testEnvironment: 'None documented publicly.', notes: 'Statistics API existence/shape must be confirmed with the account manager before wiring. Use CSV import.' }, ['api_token']),
  stub('ezoic', 'Ezoic', { reportingApi: 'none', auth: 'n/a',
    testEnvironment: 'None documented publicly.', notes: 'No public reporting API identified. Import dashboard CSV exports.' }),
  stub('propellerads', 'PropellerAds', { reportingApi: 'unverified', auth: 'Publisher API token',
    testEnvironment: 'None documented publicly.', notes: 'Publisher statistics API to be confirmed. Use CSV import.' }, ['api_token']),
];

// Generic, always-available importer: "date,impressions,clicks,revenue_usd" CSV from a publisher dashboard export.
export function parseCsv(text: string): DailyStat[] {
  const lines = text.trim().split(/\r?\n/);
  const hdr = lines.shift()!.toLowerCase().split(',').map(s => s.trim());
  const ix = (k: string) => { const i = hdr.indexOf(k); if (i < 0) throw new Error(`csv missing column ${k}`); return i; };
  const [di, ii, ci, ri] = ['date', 'impressions', 'clicks', 'revenue_usd'].map(ix);
  return lines.filter(Boolean).map(l => { const c = l.split(','); return { date: c[di].trim(), impressions: +c[ii], clicks: +c[ci], revenue_usd: +c[ri] }; });
}
