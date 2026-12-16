const $ = s => document.querySelector(s);
const api = async (p, o = {}) => { const r = await fetch('/api' + p, { headers: { 'content-type': 'application/json' }, ...o, body: o.body && typeof o.body !== 'string' ? JSON.stringify(o.body) : o.body });
  if (r.status === 401) { show(false); throw new Error('unauthorized'); } const j = await r.json(); if (!r.ok) throw new Error(j.error || r.status); return j; };
const esc = v => String(v ?? '').replace(/[&<>"]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
const usd = v => '$' + (+v || 0).toFixed(4), n = v => (+v || 0).toLocaleString();
const kpi = (l, v, tag = '') => `<div class="card kpi"><div class="l">${l}${tag}</div><div class="v">${v}</div></div>`;
const SYN = '<span class="tag syn">SYNTHETIC</span>', REAL = '<span class="tag real">REAL</span>';
const table = (rows, cols) => `<table><tr>${cols.map(c => `<th>${c[0]}</th>`).join('')}</tr>${rows.map(r => `<tr>${cols.map(c => `<td>${c[2] ? c[2](r) : esc(r[c[1]])}</td>`).join('')}</tr>`).join('') || `<tr><td colspan=${cols.length} class=muted>No data</td></tr>`}</table>`;
const form = (id, fields, btn) => `<form class="f" id="${id}">${fields.map(([k, l, t = 'text', v = '', opts]) => `<label>${l}${t === 'select' ? `<select name="${k}">${opts.map(o => `<option ${o == v ? 'selected' : ''}>${o}</option>`).join('')}</select>` : `<input name="${k}" type="${t}" value="${esc(v)}">`}</label>`).join('')}<button>${btn}</button></form>`;
const fd = f => Object.fromEntries(new FormData(f));

const V = {
  async Overview() { const o = await api('/overview'); const r = Object.fromEntries(o.runs.map(x => [x.status, x]));
    const visits = o.runs.reduce((a, x) => a + (x.v || 0), 0), imps = o.synthetic.filter(s => s.type === 'impression').reduce((a, s) => a + s.n, 0);
    const curs = [...new Set(o.real_revenue.map(x => x.currency))]; const rev = o.real_revenue.reduce((a, x) => a + (x.revenue_usd || 0), 0);
    return `<div class="grid">${kpi('Campaigns', o.campaigns)}${kpi('Runs succeeded', n(r.succeeded?.n))}${kpi('Simulated visits', n(visits), SYN)}${kpi('Synthetic impressions', n(imps), SYN)}
      ${kpi('Spend today', usd(o.budget.spentToday) + ` <span class="muted" style="font-size:13px">/ ${usd(o.budget.daily)}</span>`)}${kpi('Imported ad revenue', curs.length > 1 ? 'mixed currencies — see Analytics' : `${rev.toFixed(2)} ${curs[0] || 'USD'}`, REAL)}</div>
      <div class="card"><h3>Budget</h3>${budgetBars(o.budget)}</div>`; },
  async 'Test campaigns'() { const c = await api('/campaigns');
    return `<div class="card"><h3>New campaign</h3>${form('newCamp', [['name', 'Name'], ['target_url', 'Target URL (authorised host)'], ['mode', 'Mode', 'select', 'http', ['http', 'browser']], ['vus', 'Virtual users', 'number', 20], ['visits_target', 'Visits per run', 'number', 1000], ['duration_s', 'Max duration (s)', 'number', 300], ['daily_visit_cap', 'Daily visit cap', 'number', 10000], ['interval_minutes', 'Schedule every N min (blank=manual)', 'number', ''], ['viewport', 'Viewport', 'select', 'desktop', ['desktop', 'mobile']], ['pages', 'Pages (comma separated)', 'text', '/,/article'], ['think_time_s', 'Think time (s)', 'number', 1], ['latency_ms', 'Injected latency ms (lab only)', 'number', 0], ['error_injection_rate', 'Error injection 0–1 (lab only)', 'number', 0]], 'Create')}</div><br>
      <div class="card">${table(c, [['Name', 'name'], ['Mode', 'mode'], ['Target', 'target_url'], ['VUs', 'vus'], ['Visits', 'visits_target'], ['Schedule', 0, x => x.interval_minutes ? `every ${x.interval_minutes}m` : 'manual'], ['', 0, x => `<button class="sm" data-run="${x.id}">Run now</button>`]])}</div>`; },
  async 'Network integrations'() { const a = await api('/integrations');
    const badge = x => `<span class="s-${x.status === 'ok' ? 'succeeded' : x.status === 'error' ? 'failed' : 'queued'}">${x.status.replace('_', ' ')}</span>`;
    const hist = await Promise.all(a.map(x => api(`/integrations/${x.id}/history`)));
    return `<div class="note">Integrations import <b>real</b> statistics from authorised reporting sources only. Synthetic traffic is never sent to these networks. Credentials are encrypted at rest and never returned by the API.</div><div class="grid wide">${a.map((x, i) => `<div class="card"><h3>${esc(x.name)}</h3>
      <div class="muted">Status: ${badge(x)} · ${x.enabled ? 'enabled' : 'disabled'} · reporting API: <b>${x.capabilities.reportingApi}</b></div>
      <div class="muted">Last sync: ${esc(x.last_sync_at?.slice(0, 16).replace('T', ' ') ?? '—')} · last success: ${esc(x.last_success_at?.slice(0, 16).replace('T', ' ') ?? '—')}</div>
      ${x.last_error ? `<p class="err">${esc(x.last_error)}</p>` : ''}<p class="muted">${esc(x.capabilities.notes)}</p>
      ${x.configFields.length ? `<details><summary class="muted">Configure (${esc(x.capabilities.auth)})</summary><form class="f" data-cfg="${x.id}">${x.configFields.map(f => `<label>${f}${f.endsWith('_json') ? `<textarea name="${f}" rows="3" placeholder="${x.configured ? '(saved — leave blank to keep)' : ''}"></textarea>` : `<input name="${f}" type="${/secret|token|key/.test(f) ? 'password' : 'text'}" placeholder="${x.configured ? '(saved — leave blank to keep)' : ''}">`}</label>`).join('')}<label>enabled<select name="enabled"><option value="1" ${x.enabled ? 'selected' : ''}>yes</option><option value="0" ${x.enabled ? '' : 'selected'}>no</option></select></label><button>Save</button></form></details>` : ''}
      <p>${x.canFetch ? `<button class="sm" data-sync="${x.id}">Sync last 7 days</button>` : ''} <button class="sm ghost" data-csv="${x.id}">Import CSV</button></p>
      ${hist[i].length ? `<details><summary class="muted">Sync history (${hist[i].length})</summary>${table(hist[i].slice(0, 10), [['When', 0, h => h.started_at.slice(0, 16).replace('T', ' ')], ['Kind', 'kind'], ['Result', 0, h => h.ok ? `<span class="s-succeeded">${h.rows} rows</span>` : `<span class="s-failed" title="${esc(h.error)}">failed</span>`], ['Range', 0, h => h.range_start ? `${h.range_start} → ${h.range_end}` : '']])}</details>` : ''}</div>`).join('')}</div>`; },
  async 'Traffic simulator'() { const s = await api('/settings');
    return `<div class="note">Traffic runs only against hosts that serve the verification token at <code>/.well-known/adtest-verify.txt</code>.</div>
      <div class="card"><h3>Authorised targets</h3>${form('newTarget', [['host', 'Host (e.g. example.com)'], ['note', 'Note']], 'Add host')}<br>${table(await api('/targets'), [['Host', 'host'], ['Token', 'verify_token'], ['Verified', 'verified_at'], ['', 0, x => `<button class="sm" data-verify="${esc(x.host)}">Verify</button>`]])}</div><br>
      <div class="card"><h3>Global limits</h3><p class="muted">Max VUs ${s.max_vus} · max visits/run ${n(s.max_visits_per_run)} (edit in Settings). Geographic regions = where runners are deployed.</p></div>`; },
  async 'Browser testing'() { const r = (await api('/runs')).filter(x => x.mode === 'browser');
    return `<div class="card"><h3>Browser runs (k6 browser / Chromium)</h3>${table(r, [['Campaign', 'campaign'], ['Status', 0, st], ['Pages OK', 'page_ok'], ['Ad slots rendered', 'ad_containers_rendered'], ['LCP p90', 0, x => x.lcp_p90_ms ? Math.round(x.lcp_p90_ms) + ' ms' : '—'], ['When', 0, x => x.created_at.slice(0, 16).replace('T', ' ')]])}</div>`; },
  async 'Performance analytics'() { const r = (await api('/runs')).filter(x => x.status === 'succeeded' || x.status === 'stopped');
    return `<div class="card"><h3>Per-run metrics ${SYN}</h3>${table(r, [['Campaign', 'campaign'], ['Visits', 0, x => n(x.visits)], ['HTTP reqs', 0, x => n(x.http_reqs)], ['HTTP failed', 'http_failed'], ['p95', 0, x => x.p95_ms ? x.p95_ms.toFixed(1) + ' ms' : '—'], ['Page OK/fail', 0, x => `${n(x.page_ok)} / ${n(x.page_fail)}`], ['Ad containers', 0, x => n(x.ad_containers_rendered)], ['Ad req failures', 'ad_request_failures'], ['', 0, x => `<a href="/api/runs/${x.id}/report" target="_blank">report</a>`]])}</div><br>
      <div class="card"><h3>Real advertising statistics ${REAL}</h3>${table(await api('/revenue'), [['Network', 'network'], ['Date', 'date'], ['Impressions', 'impressions'], ['Clicks', 'clicks'], ['Revenue', 0, x => `${(+x.revenue_usd).toFixed(2)} ${esc(x.currency || 'USD')}`], ['Source', 'source']])}</div>`; },
  async 'Fraud detection lab'() { const r = await api('/ivt'); const tot = r.reduce((a, x) => a + x.n, 0), flagged = r.filter(x => x.ivt_label === 'ivt').reduce((a, x) => a + x.n, 0);
    return `<div class="note">All lab events are known-synthetic, so ground truth = 100% invalid. Detection rate measures how much of our own bot traffic the classifier catches.</div>
      <div class="grid">${kpi('Synthetic events', n(tot), SYN)}${kpi('Flagged as IVT', n(flagged))}${kpi('Detection rate', tot ? (flagged / tot * 100).toFixed(1) + '%' : '—')}</div>
      <div class="card">${table(r, [['Label', 'ivt_label'], ['Signals', 'ivt_reasons'], ['Events', 'n']])}</div>`; },
  async 'Execution history'() { const r = await api('/runs');
    return `<div class="card">${table(r, [['Created', 0, x => x.created_at.slice(0, 16).replace('T', ' ')], ['Campaign', 'campaign'], ['Mode', 'mode'], ['Trigger', 'trigger'], ['Status', 0, st], ['Visits', 0, x => n(x.visits)], ['Cost', 0, x => usd(x.cost_usd)], ['Runner', 'runner_id'], ['Reason', 'stop_reason'], ['', 0, x => ['queued', 'leased', 'running'].includes(x.status) ? `<button class="sm ghost" data-stop="${x.id}">Stop</button>` : '']])}</div>`; },
  async 'Infrastructure costs'() { const c = await api('/costs');
    return `<div class="card"><h3>Budget</h3>${budgetBars(c.budget)}</div><br><div class="grid">${c.cost_per_1k.map(x => kpi(`Cost / 1k ${x.mode} visits`, x.per_1k_usd != null ? usd(x.per_1k_usd) : '—')).join('')}</div>
      <div class="card"><h3>Daily infrastructure spend</h3>${table(c.daily, [['Date', 'date'], ['USD', 0, x => usd(x.usd)]])}</div>`; },
  async Settings() { const s = await api('/settings');
    return `<div class="card"><h3>Financial controls</h3>${form('settings', [['daily_budget_usd', 'Daily budget (USD)', 'number', s.daily_budget_usd], ['monthly_budget_usd', 'Monthly limit (USD)', 'number', s.monthly_budget_usd], ['max_vus', 'Max VUs', 'number', s.max_vus], ['max_visits_per_run', 'Max visits per run', 'number', s.max_visits_per_run]], 'Save')}
      <p class="muted">When spend reaches either limit, new runs are blocked and running jobs are stopped at the next heartbeat.</p></div>`; },
};
const st = x => `<span class="s-${x.status}">${x.status}</span>`;
const budgetBars = b => [['Today', b.spentToday, b.daily], ['This month', b.spentMonth, b.monthly]].map(([l, s, m]) => { const p = Math.min(100, s / m * 100);
  return `<p>${l}: ${usd(s)} of ${usd(m)}</p><div class="bar"><i class="${p >= 100 ? 'bad' : ''}" style="width:${p}%"></i></div>`; }).join('') + (b.exceeded ? '<p class="err">Limit reached — testing suspended.</p>' : '');

let cur = location.hash.slice(1) ? decodeURIComponent(location.hash.slice(1)) : 'Overview';
async function render() {
  $('#nav').innerHTML = Object.keys(V).map(k => `<a href="#${encodeURIComponent(k)}" class="${k === cur ? 'on' : ''}">${k}</a>`).join('');
  $('#title').textContent = cur;
  try { $('#view').innerHTML = await V[cur](); const b = (await api('/costs')).budget;
    $('#budgetPill').textContent = `${usd(b.spentToday)} / ${usd(b.daily)} today`; $('#budgetPill').className = 'pill' + (b.exceeded ? ' bad' : ''); }
  catch (e) { $('#view').innerHTML = `<p class="err">${esc(e.message)}</p>`; }
}
window.onhashchange = () => { cur = decodeURIComponent(location.hash.slice(1)) || 'Overview'; render(); };
function show(ok) { $('#app').classList.toggle('hidden', !ok); $('#login').classList.toggle('hidden', ok); }
$('#loginForm').onsubmit = async e => { e.preventDefault(); const r = await fetch('/api/login', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ password: $('#pw').value }) });
  if (r.ok) { show(true); render(); } else $('#loginErr').textContent = 'Invalid password'; };
$('#logout').onclick = async () => { await fetch('/api/logout'); show(false); };
document.addEventListener('submit', async e => { const f = e.target, d = fd(f); if (f.id === 'loginForm') return; e.preventDefault();
  try { if (f.id === 'newCamp') await api('/campaigns', { method: 'POST', body: { name: d.name, target_url: d.target_url, mode: d.mode, vus: d.vus, visits_target: d.visits_target, duration_s: d.duration_s, daily_visit_cap: d.daily_visit_cap, interval_minutes: d.interval_minutes || null,
      profile: { viewport: d.viewport, pages: d.pages.split(',').map(s => s.trim()).filter(Boolean), think_time_s: +d.think_time_s, latency_ms: +d.latency_ms, error_injection_rate: +d.error_injection_rate, lab_params: +d.latency_ms > 0 || +d.error_injection_rate > 0 } } });
    if (f.id === 'newTarget') { const r = await api('/targets', { method: 'POST', body: d }); alert(r.instructions + '\n\n' + r.verify_token); }
    if (f.dataset.cfg) { const { enabled, ...config } = d; const r = await api(`/integrations/${f.dataset.cfg}`, { method: 'PUT', body: { enabled: enabled === '1', config } }); alert(r.configured ? 'Saved (configured)' : 'Saved — some required fields are still missing'); }
    if (f.id === 'settings') await api('/settings', { method: 'PUT', body: d });
    render(); } catch (err) { alert(err.message); } });
document.addEventListener('click', async e => { const t = e.target.dataset; if (!t) return;
  try { if (t.run) { const r = await api(`/campaigns/${t.run}/run`, { method: 'POST' }); alert(`Run ${r.status}${r.reason ? ': ' + r.reason : ''} (est. ${usd(r.estimate_usd)})`); }
    if (t.stop) await api(`/runs/${t.stop}/stop`, { method: 'POST' });
    if (t.verify) alert((await api(`/targets/${encodeURIComponent(t.verify)}/verify`, { method: 'POST' })).verified ? 'Verified' : 'Verification failed');
    if (t.sync) alert(JSON.stringify(await api(`/integrations/${t.sync}/sync`, { method: 'POST' })));
    if (t.csv) { const csv = prompt('Paste CSV: date,impressions,clicks,revenue_usd'); if (csv) alert(JSON.stringify(await api(`/integrations/${t.csv}/import-csv`, { method: 'POST', body: csv }))); }
    if (t.run || t.stop || t.verify || t.sync || t.csv) render(); } catch (err) { alert(err.message); } });
api('/overview').then(() => { show(true); render(); }).catch(() => show(false));
