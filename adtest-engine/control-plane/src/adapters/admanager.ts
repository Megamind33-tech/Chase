import type { NetworkAdapter, DailyStat } from './types';

// Google Ad Manager reporting adapter (Ad Manager API, REST, v1).
// Steps: service-account JWT -> OAuth token (scope admanager) -> create a HISTORICAL report
// -> :run (long-running operation) -> poll the operation -> :fetchRows on the result.
// It only reads statistics; it never serves or requests ads.
//
// Config:
//   network_code          Ad Manager network code
//   service_account_json  the service account key JSON (the account must be added as an API user in Ad Manager)
//   api_base / token_url  optional overrides (used by the contract test's mock server)

const SCOPE = 'https://www.googleapis.com/auth/admanager';
const METRICS = ['AD_SERVER_IMPRESSIONS', 'AD_SERVER_CLICKS', 'AD_SERVER_CPM_AND_CPC_REVENUE'] as const;

const b64url = (b: ArrayBuffer | Uint8Array | string) => {
  const bytes = typeof b === 'string' ? new TextEncoder().encode(b) : new Uint8Array(b);
  let s = ''; for (const x of bytes) s += String.fromCharCode(x);
  return btoa(s).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
};

export async function serviceAccountToken(sa: { client_email: string; private_key: string; token_uri?: string }, tokenUrl?: string) {
  const aud = tokenUrl ?? sa.token_uri ?? 'https://oauth2.googleapis.com/token';
  const iat = Math.floor(Date.now() / 1000);
  const unsigned = `${b64url(JSON.stringify({ alg: 'RS256', typ: 'JWT' }))}.${b64url(JSON.stringify({ iss: sa.client_email, scope: SCOPE, aud, iat, exp: iat + 3600 }))}`;
  const pem = sa.private_key.replace(/-----[^-]+-----/g, '').replace(/\s+/g, '');
  const der = Uint8Array.from(atob(pem), c => c.charCodeAt(0));
  const key = await crypto.subtle.importKey('pkcs8', der, { name: 'RSASSA-PKCS1-v1_5', hash: 'SHA-256' }, false, ['sign']);
  const jwt = `${unsigned}.${b64url(await crypto.subtle.sign('RSASSA-PKCS1-v1_5', key, new TextEncoder().encode(unsigned)))}`;
  const r = await fetch(aud, { method: 'POST', body: new URLSearchParams({ grant_type: 'urn:ietf:params:oauth:grant-type:jwt-bearer', assertion: jwt }) });
  if (!r.ok) throw new Error(`admanager oauth ${r.status}: ${(await r.text()).slice(0, 300)}`);
  return (await r.json() as { access_token: string }).access_token;
}

const gdate = (d: string) => { const [year, month, day] = d.split('-').map(Number); return { year, month, day }; };
// One metric value is { intValue: "123" } | { doubleValue: 1.5 } | { stringValue }
const num = (v: any) => v == null ? 0 : v.intValue != null ? Number(v.intValue) : v.doubleValue != null ? Number(v.doubleValue) : Number(v.stringValue ?? 0);

export async function fetchAdManagerDaily(c: Record<string, string>, start: string, end: string, opts: { pollMs?: number; maxPolls?: number } = {}): Promise<DailyStat[]> {
  if (!c.network_code || !c.service_account_json) throw new Error('network_code and service_account_json are required');
  const sa = JSON.parse(c.service_account_json);
  const base = (c.api_base ?? 'https://admanager.googleapis.com').replace(/\/$/, '') + '/v1';
  const token = await serviceAccountToken(sa, c.token_url);
  const call = async (path: string, init: RequestInit = {}) => {
    const r = await fetch(`${base}/${path}`, { ...init, headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' } });
    const text = await r.text();
    if (!r.ok) throw new Error(`admanager ${init.method ?? 'GET'} ${path} ${r.status}: ${text.slice(0, 300)}`);
    return text ? JSON.parse(text) : {};
  };

  const network = `networks/${encodeURIComponent(c.network_code)}`;
  const report = await call(`${network}/reports`, { method: 'POST', body: JSON.stringify({
    displayName: `adtest-engine daily ${start}..${end}`,
    reportDefinition: { reportType: 'HISTORICAL', dimensions: ['DATE'], metrics: METRICS,
      dateRange: { fixed: { startDate: gdate(start), endDate: gdate(end) } } },
  }) });
  let op = await call(`${report.name}:run`, { method: 'POST', body: '{}' });
  for (let i = 0; !op.done; i++) {
    if (i >= (opts.maxPolls ?? 60)) throw new Error(`admanager report ${report.name} not ready after ${i} polls`);
    await new Promise(r => setTimeout(r, opts.pollMs ?? 2000));
    op = await call(op.name);
  }
  if (op.error) throw new Error(`admanager report failed: ${JSON.stringify(op.error).slice(0, 300)}`);
  const result: string = op.response?.reportResult;
  if (!result) throw new Error('admanager operation finished without reportResult');

  const out: DailyStat[] = [];
  let pageToken = '';
  do {
    const page = await call(`${result}:fetchRows?pageSize=1000${pageToken ? `&pageToken=${encodeURIComponent(pageToken)}` : ''}`);
    for (const row of page.rows ?? []) {
      const d = String(num(row.dimensionValues?.[0])).padStart(8, '0');          // DATE -> 20261215
      const v = row.metricValueGroups?.[0]?.primaryValues ?? [];
      out.push({ date: `${d.slice(0, 4)}-${d.slice(4, 6)}-${d.slice(6, 8)}`, impressions: num(v[0]), clicks: num(v[1]),
        // Revenue metric is in micros of the network currency.
        revenue_usd: num(v[2]) / 1e6, currency: c.currency || 'NETWORK' });
    }
    pageToken = page.nextPageToken ?? '';
  } while (pageToken);
  return out;
}

export const admanager: NetworkAdapter = {
  id: 'admanager', name: 'Google Ad Manager',
  capabilities: { reportingApi: 'verified', auth: 'Service account (JWT bearer) added as an API user in the network',
    testEnvironment: 'Test network / test line items. Ad Manager prohibits artificial inflation; never deliver network ads to synthetic traffic.',
    notes: 'Ad Manager API v1: reports.create → :run → operations.get → :fetchRows. Revenue is in the network currency, not converted. Checked against a contract mock only; confirm with a live network before relying on it.' },
  configFields: ['network_code', 'service_account_json', 'currency'],
  fetchDaily: (c, s, e) => fetchAdManagerDaily(c, s, e),
};
