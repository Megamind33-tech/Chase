// Financial-impact acceptance test. Run against the local Wrangler control plane.
// Test rows are synthetic fixtures used only to verify the calculation; they are not real client evidence.
const CP = process.env.CP || 'http://localhost:8787';
let cookie = '';
const api = async (path, method = 'GET', body, contentType = 'application/json') => {
  const r = await fetch(CP + path, { method, headers: { cookie, 'content-type': contentType },
    body: body == null ? undefined : body });
  const sc = r.headers.get('set-cookie'); if (sc) cookie = sc.split(';')[0];
  const data = await r.json();
  if (!r.ok) throw new Error(data.error || `${method} ${path}: HTTP ${r.status}`);
  return data;
};
const checks = [];
const assert = (name, ok, detail) => { checks.push({ name, ok, detail }); console.log(`${ok ? 'PASS' : 'FAIL'} ${name}`, detail ?? ''); };
try {
  await api('/api/login', 'POST', JSON.stringify({ password: process.env.ADMIN_PASSWORD || 'dev-password' }));
  const date = new Date().toISOString().slice(0, 10);
  // Provider reports 700 impressions and $7 revenue: observed eCPM = $10.
  await api('/api/integrations/propellerads/import-csv', 'POST',
    `date,impressions,clicks,revenue_usd\n${date},700,21,7.00`, 'text/csv');
  // Publisher measured 1,000 actual impressions. 300 are unmatched.
  await api('/api/firstparty/propellerads/import-csv', 'POST',
    `date,sessions,ad_requests,impressions,clicks\n${date},800,1200,1000,24`, 'text/csv');
  let r = await api('/api/reconciliation?days=2');
  const row = r.rows.find(x => x.network === 'propellerads' && x.date === date);
  assert('compares publisher impressions, not ad requests', row?.first_party?.impressions === 1000 && row.impDelta === -30, row && { first_party: row.first_party, impDelta: row.impDelta });
  assert('calculates indicative exposure from same-day provider eCPM', row?.missing_impressions === 300 && row?.observed_ecpm_usd === 10 && row?.estimated_revenue_exposure_usd === 3, row && { missing: row.missing_impressions, ecpm: row.observed_ecpm_usd, exposure: row.estimated_revenue_exposure_usd });
  assert('emits a traceable receipt with source records and limitations', row?.evidence_receipt?.receipt_id === `propellerads:${date}` && /not confirmed lost revenue/i.test(row.evidence_receipt.limitation), row?.evidence_receipt);
  const receiptResponse = await fetch(`${CP}/api/reconciliation/receipt/propellerads/${date}`, { headers: { cookie } });
  const receiptPayload = await receiptResponse.json();
  assert('downloads a machine-readable evidence receipt', receiptResponse.ok &&
    /attachment; filename="chase-receipt-propellerads-/.test(receiptResponse.headers.get('content-disposition') || '') &&
    receiptPayload.receipt_id === `propellerads:${date}`, receiptPayload);
  const reportResponse = await fetch(`${CP}/api/reconciliation/report?days=2`, { headers: { cookie } });
  const reportHtml = await reportResponse.text();
  assert('downloads a printable business assessment with limitations and receipt links', reportResponse.ok &&
    /attachment; filename="chase-financial-impact-report\.html"/.test(reportResponse.headers.get('content-disposition') || '') &&
    reportHtml.includes('Business Financial Impact Assessment') &&
    reportHtml.includes('not confirmed lost revenue') &&
    reportHtml.includes(`/api/reconciliation/receipt/propellerads/${date}`), reportHtml.slice(0, 500));
  // A second provider date without publisher impressions must not be monetised from ad requests.
  const prior = new Date(Date.now() - 86400000).toISOString().slice(0, 10);
  await api('/api/integrations/propellerads/import-csv', 'POST',
    `date,impressions,clicks,revenue_usd\n${prior},500,10,5.00`, 'text/csv');
  await api('/api/firstparty/propellerads/import-csv', 'POST',
    `date,sessions,ad_requests,clicks\n${prior},900,1500,12`, 'text/csv');
  r = await api('/api/reconciliation?days=2');
  const noImpressions = r.rows.find(x => x.network === 'propellerads' && x.date === prior);
  assert('refuses to estimate from ad requests when first-party impressions are missing',
    noImpressions?.status === 'insufficient_impression_evidence' && noImpressions.estimated_revenue_exposure_usd == null,
    noImpressions && { status: noImpressions.status, exposure: noImpressions.estimated_revenue_exposure_usd });
  const failed = checks.filter(x => !x.ok);
  console.log(`\n${checks.length - failed.length}/${checks.length} financial-impact checks passed`);
  if (failed.length) process.exit(1);
} catch (e) {
  console.error(e);
  process.exit(1);
}
