// Contract mock of the Google Ad Manager API v1 reporting flow + Google OAuth JWT-bearer token
// endpoint. Validates request shapes and the RS256 service-account signature, then serves a
// two-page report. Used by test/admanager-contract.sh. NOT a substitute for a live-network check.
import http from 'node:http'; import crypto from 'node:crypto'; import fs from 'node:fs';

const PORT = +process.env.PORT || 8790;
const pub = crypto.createPublicKey(fs.readFileSync(process.env.PUBKEY));
const NET = '123456';
const log = [];
let polls = 0;
const send = (res, code, body) => { res.writeHead(code, { 'content-type': 'application/json' }); res.end(JSON.stringify(body)); };
const fail = (res, code, msg) => { log.push(`FAIL ${msg}`); send(res, code, { error: { code, message: msg } }); };

http.createServer(async (req, res) => {
  let body = ''; for await (const c of req) body += c;
  const u = new URL(req.url, 'http://x'); log.push(`${req.method} ${u.pathname}`);
  if (u.pathname === '/__log') return send(res, 200, log);

  if (u.pathname === '/token' && req.method === 'POST') {
    const f = new URLSearchParams(body);
    if (f.get('grant_type') !== 'urn:ietf:params:oauth:grant-type:jwt-bearer') return fail(res, 400, 'bad grant_type');
    const [h, p, sig] = (f.get('assertion') || '').split('.');
    const ok = crypto.verify('RSA-SHA256', Buffer.from(`${h}.${p}`), pub, Buffer.from(sig, 'base64url'));
    const claims = JSON.parse(Buffer.from(p, 'base64url'));
    if (!ok) return fail(res, 401, 'bad JWT signature');
    if (claims.scope !== 'https://www.googleapis.com/auth/admanager') return fail(res, 400, 'bad scope');
    if (claims.exp - claims.iat !== 3600) return fail(res, 400, 'bad exp');
    return send(res, 200, { access_token: 'mock-token', expires_in: 3600, token_type: 'Bearer' });
  }
  if (req.headers.authorization !== 'Bearer mock-token') return fail(res, 401, 'missing bearer token');

  let m;
  if ((m = /^\/v1\/networks\/(\d+)\/reports$/.exec(u.pathname)) && req.method === 'POST') {
    if (m[1] !== NET) return fail(res, 403, `permission denied for network ${m[1]}`);
    const r = JSON.parse(body).reportDefinition;
    if (r?.reportType !== 'HISTORICAL' || r.dimensions?.[0] !== 'DATE' || !r.dateRange?.fixed?.startDate?.year
      || JSON.stringify(r.metrics) !== JSON.stringify(['AD_SERVER_IMPRESSIONS', 'AD_SERVER_CLICKS', 'AD_SERVER_CPM_AND_CPC_REVENUE']))
      return fail(res, 400, 'bad reportDefinition ' + JSON.stringify(r));
    return send(res, 200, { name: `networks/${NET}/reports/42`, reportId: '42', reportDefinition: r });
  }
  if (u.pathname === `/v1/networks/${NET}/reports/42:run` && req.method === 'POST')
    return send(res, 200, { name: `networks/${NET}/operations/reports/runs/9`, done: false });
  if (u.pathname === `/v1/networks/${NET}/operations/reports/runs/9`) {
    polls++;
    return send(res, 200, polls < 2 ? { name: `networks/${NET}/operations/reports/runs/9`, done: false }
      : { name: `networks/${NET}/operations/reports/runs/9`, done: true, response: { '@type': 'type.googleapis.com/google.ads.admanager.v1.RunReportResponse', reportResult: `networks/${NET}/reports/42/results/7` } });
  }
  if (u.pathname === `/v1/networks/${NET}/reports/42/results/7:fetchRows`) {
    const row = (d, i, c, micros) => ({ dimensionValues: [{ intValue: String(d) }], metricValueGroups: [{ primaryValues: [{ intValue: String(i) }, { intValue: String(c) }, { intValue: String(micros) }] }] });
    if (!u.searchParams.get('pageToken'))
      return send(res, 200, { rows: [row(20261210, 15230, 41, 18_420_000), row(20261211, 16011, 38, 19_105_500)], nextPageToken: 'p2', totalRowCount: 3 });
    if (u.searchParams.get('pageToken') === 'p2') return send(res, 200, { rows: [row(20261212, 14876, 35, 17_330_250)], totalRowCount: 3 });
  }
  fail(res, 404, `unexpected ${req.method} ${u.pathname}`);
}).listen(PORT, () => console.log(`admanager mock on :${PORT}`));
