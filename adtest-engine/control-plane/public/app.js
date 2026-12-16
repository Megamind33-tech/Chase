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
    const runs = await api('/runs');
    const active = runs.filter(r => ['queued','leased','running'].includes(r.status));
    const activeRuns = active.length;
    armLivePoll(activeRuns > 0);
    return `<div class="card"><h3>New campaign</h3>${form('newCamp', [['name', 'Name'], ['target_url', 'Public test URL (no ownership verification)'], ['mode', 'Mode', 'select', 'http', ['http', 'browser']], ['vus', 'Virtual users', 'number', 1], ['visits_target', 'Visits per run', 'number', 10], ['duration_s', 'Max duration (s)', 'number', 30], ['daily_visit_cap', 'Daily visit cap', 'number', 100], ['interval_minutes', 'Schedule every N min (blank=manual)', 'number', ''], ['viewport', 'Viewport', 'select', 'desktop', ['desktop', 'mobile']], ['pages', 'Pages (comma separated)', 'text', '/,/article'], ['think_time_s', 'Think time (s)', 'number', 1], ['latency_ms', 'Injected latency ms (lab only)', 'number', 0], ['error_injection_rate', 'Error injection 0–1 (lab only)', 'number', 0]], 'Create')}</div><br>
      <div class="card" style="margin-bottom:12px;display:flex;gap:8px;flex-wrap:wrap;align-items:center"><h3 style="margin:0 12px 0 0">Fleet control</h3>
        <button class="sm" data-campbulk="start-all">▶ Start all campaigns</button>
        <button class="sm ghost" data-campbulk="stop-all">⏹ Stop all runs</button>
        <span class="muted" style="font-size:12px">${c.length} campaigns · ${activeRuns} active run${activeRuns !== 1 ? 's' : ''}${activeRuns ? ' · auto-refreshing' : ''}</span></div>
      ${activeRuns ? `<div class="card"><h3>Live runs</h3>${table(active, [['Campaign','campaign'],['Status',0,st],['Target','target_url'],['Visits so far',0,x=>n(x.visits)],['Spend',0,x=>usd(x.cost_usd)],['Runner','runner_id'],['Started',0,x=>x.started_at?x.started_at.slice(11,19):'—'],['',0,x=>['queued','leased','running'].includes(x.status)?`<button class="sm ghost" data-stop="${x.id}">Stop</button>`:'']])}</div><br>` : ''}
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
    return `<div class="note">No DNS, file, or ownership verification is required for public-site smoke tests. Create a campaign with a public HTTP(S) URL and run it immediately. Smoke-test limits are capped to 5 virtual users, 100 visits and 60 seconds. Private, local and reserved network targets are blocked.</div>
      <div class="card"><h3>Test execution limits</h3><p class="muted">Configured global limits: ${s.max_vus} VUs · ${n(s.max_visits_per_run)} visits/run. Public unverified smoke tests are additionally capped to 5 VUs, 100 visits and 60 seconds. Geographic regions show where runners are deployed.</p></div>`; },
  async 'Autonomous agents'() {
    const runs = await api('/autonomous/runs');
    const recent = runs.map(x => ({...x, status: x.status.replace(/_/g, ' ')}));
    return `<div class="note">Autonomous customer-journey testing no longer requires DNS, file, or ownership verification. You declare that you have permission when queuing a run; enter exact allowed origins and an expiry. Runs remain bounded and synthetic. CAPTCHA pauses for human verification; it is never bypassed.</div>
      <div class="card"><h3>Queue an autonomous journey</h3>
        <form class="f" id="autonomousRun">
          <label>Permission note (optional)<input name="authorization_ref" placeholder="Optional internal note"></label>
          <label>Authorisation expiry<input name="expires_at" type="datetime-local" required></label>
          <label>Allowed origins (JSON array)<textarea name="allowed_origins" rows="2" required>["https://staging.example.com"]</textarea></label>
          <label>Run limits (JSON object)<textarea name="limits" rows="2" required>{"max_steps":20,"max_runtime_seconds":300,"max_accounts":1}</textarea></label>
          <label>Journey (JSON object)<textarea name="journey" rows="10" required>{
  "create_test_account": true,
  "verify_email": true,
  "steps": [
    {"action":"goto","url":"https://staging.example.com/register"},
    {"action":"fill","selector":"input[name=email]","value":"$TEST_EMAIL"},
    {"action":"fill","selector":"input[name=password]","value":"$TEST_PASSWORD"},
    {"action":"click","selector":"button[type=submit]"},
    {"action":"assertVisible","selector":"[data-testid=welcome]"},
    {"action":"screenshot"}
  ]
}</textarea></label>
          <button>Queue autonomous run</button>
        </form>
        <p class="muted">For account creation, configure the browser runner with CHASE_TEST_EMAIL_DOMAIN, CHASE_INBOX_API_URL, CHASE_INBOX_API_TOKEN and CHASE_VAULT_KEY. The inbox domain must be yours.</p>
      </div><br>
      <div class="card"><h3>Autonomous run history <button class="sm ghost" data-autonomous-refresh>Refresh</button></h3>${table(recent, [['Created','created_at'],['Run ID','id'],['Status',0,x=>esc(x.status)],['Runner','runner_id'],['Duration',0,x=>x.duration_ms ? n(x.duration_ms)+' ms' : '—'],['Evidence',0,x=>x.status==='queued'||x.status==='leased'||x.status==='running'?'—':`<a href="/api/autonomous/runs/${encodeURIComponent(x.id)}/report" target="_blank">JSON evidence</a>${x.artifact_count>1 ? ` · <a href="/api/autonomous/runs/${encodeURIComponent(x.id)}/artifacts/final.png" target="_blank">Screenshot</a>` : ''}`],['Artifacts','artifact_count'],['',0,x=>['queued','leased','running'].includes(x.status.replace(/ /g,'_'))?`<button class="sm ghost" data-autonomous-stop="${esc(x.id)}">Stop</button>`: '']])}</div>`;
  },
  async 'Browser testing'() { const r = (await api('/runs')).filter(x => x.mode === 'browser');
    return `<div class="card"><h3>Browser runs (k6 browser / Chromium)</h3>${table(r, [['Campaign', 'campaign'], ['Status', 0, st], ['Pages OK', 'page_ok'], ['Ad slots rendered', 'ad_containers_rendered'], ['LCP p90', 0, x => x.lcp_p90_ms ? Math.round(x.lcp_p90_ms) + ' ms' : '—'], ['When', 0, x => x.created_at.slice(0, 16).replace('T', ' ')]])}</div>`; },
  async 'Performance analytics'() { const r = (await api('/runs')).filter(x => x.status === 'succeeded' || x.status === 'stopped');
    return `<div class="card"><h3>Per-run metrics ${SYN}</h3>${table(r, [['Campaign', 'campaign'], ['Visits', 0, x => n(x.visits)], ['HTTP reqs', 0, x => n(x.http_reqs)], ['HTTP failed', 'http_failed'], ['p95', 0, x => x.p95_ms ? x.p95_ms.toFixed(1) + ' ms' : '—'], ['Page OK/fail', 0, x => `${n(x.page_ok)} / ${n(x.page_fail)}`], ['Ad containers', 0, x => n(x.ad_containers_rendered)], ['Ad req failures', 'ad_request_failures'], ['', 0, x => `<a href="/api/runs/${x.id}/report" target="_blank">report</a> ${x.network_har_key ? `· <a href="/api/runs/${x.id}/network-har" target="_blank">HAR</a>` : ''}`]])}</div><br>
      <div class="card"><h3>Real advertising statistics ${REAL}</h3>${table(await api('/revenue'), [['Network', 'network'], ['Date', 'date'], ['Impressions', 'impressions'], ['Clicks', 'clicks'], ['Revenue', 0, x => `${(+x.revenue_usd).toFixed(2)} ${esc(x.currency || 'USD')}`], ['Source', 'source']])}</div>`; },
  async Reconciliation() { const r = await api('/reconciliation?days=60');
    const sevCls = s => s === 'critical' ? 's-failed' : s === 'warning' ? 's-stopped' : s === 'ok' ? 's-succeeded' : 'muted';
    const stat = x => `<span class="${sevCls(x.severity)}">${esc(x.status.replace(/_/g, ' '))}</span>`;
    const delta = v => v == null ? '—' : `<span class="${v <= -25 ? 's-failed' : v >= 50 ? 's-stopped' : ''}">${v > 0 ? '+' : ''}${v}%</span>`;
    const rev = s => Object.entries(s.revenue_by_currency || {}).map(([c, v]) => `${v.toFixed(2)} ${c}`).join(', ') || '—';
    return `<div class="note">Compares <b>real</b> provider reports against your <b>first-party</b> analytics of real visitors. It finds reporting/attribution gaps ("leaks") — it does not infer earnings, and uses no synthetic test traffic.</div>
    <div class="grid">${kpi('Days compared', r.totals.compared)}${kpi('Leaks (under-reported)', r.totals.leaks, r.totals.leaks ? '<span class="tag" style="background:#3a1a20;color:var(--bad)">ACTION</span>' : '')}${kpi('Over-reported days', r.totals.over)}${kpi('Missing provider reports', r.totals.missing_reports)}</div>
    <div class="card"><h3>Import first-party analytics ${REAL}</h3><p class="muted">CSV columns: <code>date,sessions,ad_requests,clicks</code> — from your own site analytics.</p>
      ${form('fpImport', [['network', 'Network', 'select', 'propellerads', ['adsense', 'admanager', 'monetag', 'ezoic', 'propellerads']]], 'Paste CSV & import')}</div><br>
    <div class="card"><h3>Per-network variance</h3>${table(r.summary, [['Network', 'network'], ['Days', 'days'], ['Reconciled', 'reconciled'], ['Leaks', 'under_reported'], ['Reported impressions', 0, x => n(x.reported_impressions)], ['First-party ad requests', 0, x => n(x.first_party_ad_requests)], ['Impression variance', 0, x => delta(x.impression_variance_pct)], ['Click variance', 0, x => delta(x.click_variance_pct)], ['Revenue', 0, rev]])}</div><br>
    <div class="card"><h3>Daily reconciliation (last 60 days)</h3>${table(r.rows, [['Date', 'date'], ['Network', 'network'], ['Status', 0, stat], ['Reported impr.', 0, x => x.reported ? n(x.reported.impressions) : '—'], ['First-party req.', 0, x => x.first_party ? n(x.first_party.ad_requests || x.first_party.sessions) : '—'], ['Impr Δ', 0, x => delta(x.impDelta)], ['Clicks rep/fp', 0, x => `${x.reported ? n(x.reported.clicks) : '—'} / ${x.first_party ? n(x.first_party.clicks) : '—'}`], ['Finding', 'note']])}</div>`; },
  async 'Fraud detection lab'() { const r = await api('/ivt'); const tot = r.reduce((a, x) => a + x.n, 0), flagged = r.filter(x => x.ivt_label === 'ivt').reduce((a, x) => a + x.n, 0);
    return `<div class="note">All lab events are known-synthetic, so ground truth = 100% invalid. Detection rate measures how much of our own bot traffic the classifier catches.</div>
      <div class="grid">${kpi('Synthetic events', n(tot), SYN)}${kpi('Flagged as IVT', n(flagged))}${kpi('Detection rate', tot ? (flagged / tot * 100).toFixed(1) + '%' : '—')}</div>
      <div class="card">${table(r, [['Label', 'ivt_label'], ['Signals', 'ivt_reasons'], ['Events', 'n']])}</div>`; },
  async 'Execution history'() { const r = await api('/runs');
    return `<div class="card">${table(r, [['Created', 0, x => x.created_at.slice(0, 16).replace('T', ' ')], ['Campaign', 'campaign'], ['Mode', 'mode'], ['Trigger', 'trigger'], ['Status', 0, st], ['Visits', 0, x => n(x.visits)], ['Cost', 0, x => usd(x.cost_usd)], ['Runner', 'runner_id'], ['Reason', 'stop_reason'], ['', 0, x => ['queued', 'leased', 'running'].includes(x.status) ? `<button class="sm ghost" data-stop="${x.id}">Stop</button>` : '']])}</div>`; },
  async 'Infrastructure costs'() { const c = await api('/costs'); const rr = await api('/runners');
    return `<div class="grid">${rr.regions.map(g => kpi(`Region ${esc(g.region)}`, `${g.online}/${g.total} <span class="muted" style="font-size:13px">online</span>`, Object.entries(g.kinds).map(([k, n]) => `<span class="tag syn">${esc(k)}×${n}</span>`).join(''))).join('') || '<div class="card muted">No runners registered yet. Deploy with deploy/deploy-runners.sh.</div>'}</div>
      <div class="card"><h3>Runners</h3>${table(rr.runners, [['Runner', 'id'], ['Kind', 'kind'], ['Region', 0, x => esc(x.region || x.requested_region || 'waiting for runner')], ['Status', 0, x => x.online ? '<span class="s-succeeded">online</span>' : '<span class="s-failed">offline</span>'], ['Jobs done', 'jobs_done'], ['Last seen', 0, x => x.last_seen.slice(0, 16).replace('T', ' ')]])}</div><br>
      <div class="card"><h3>Budget</h3>${budgetBars(c.budget)}</div><br><div class="grid">${c.cost_per_1k.map(x => kpi(`Cost / 1k ${x.mode} visits`, x.per_1k_usd != null ? usd(x.per_1k_usd) : '—')).join('')}</div>
      <div class="card"><h3>Daily infrastructure spend</h3>${table(c.daily, [['Date', 'date'], ['USD', 0, x => usd(x.usd)]])}</div>`; },
  async Settings() { const s = await api('/settings');
    return `<div class="grid wide">
      <div class="card"><h3>Financial controls</h3>${form('settings', [['daily_budget_usd', 'Daily budget (USD)', 'number', s.daily_budget_usd], ['monthly_budget_usd', 'Monthly limit (USD)', 'number', s.monthly_budget_usd], ['max_vus', 'Max VUs per run', 'number', s.max_vus], ['max_visits_per_run', 'Max visits per run', 'number', s.max_visits_per_run]], 'Save financial controls')}
        <p class="muted">When spend reaches either limit, new runs are blocked and running jobs are stopped at the next heartbeat. Per-run caps clamp what runners execute, whatever a campaign requests.</p></div>
      <div class="card"><h3>Smartlink monitoring</h3>${form('settings', [['max_checks_per_tick', 'Max redirect checks per scheduled tick', 'number', s.max_checks_per_tick], ['default_check_interval_minutes', 'Default check interval (min)', 'number', s.default_check_interval_minutes], ['probe_interval_minutes', 'Default browser-probe interval (min)', 'number', s.probe_interval_minutes], ['check_retention_days', 'Check history retention (days)', 'number', s.check_retention_days]], 'Save monitoring settings')}
        <p class="muted">The per-tick cap throttles outbound monitoring load; oldest-checked links are serviced first. History older than the retention window is pruned nightly. Checks always identify themselves and obey robots.txt.</p></div>
      <div class="card"><h3>Scale & concurrency</h3>${form('settings', [['daily_visit_global_cap', 'Global daily visit cap (all campaigns)', 'number', s.daily_visit_global_cap], ['ramp_up_hours', 'Ramp-up period (hours from midnight UTC)', 'number', s.ramp_up_hours], ['max_concurrent_runs', 'Max simultaneous runs', 'number', s.max_concurrent_runs], ['worker_concurrency', 'Worker concurrency (VUs per runner)', 'number', s.worker_concurrency]], 'Save scale settings')}
        <p class="muted"><b>Ramp-up</b> gradually increases the allowed daily volume over the first N hours of the day (UTC). At hour 0 the cap is 0; at hour N the full daily cap is available. This prevents sudden traffic spikes.<br><b>Worker concurrency</b> is passed to runners on lease — it controls how many virtual users each runner instance executes in parallel.<br><b>Global cap</b> blocks all new runs once the day's total visits across all campaigns reach the limit, regardless of per-campaign caps.</p></div>
      <div class="card"><h3>Browser identity case study</h3>
        <form class="f" id="settings">
          <label>Fingerprint Injector
            <select name="fingerprint_injector_enabled">
              <option value="0" ${s.fingerprint_injector_enabled === '0' ? 'selected' : ''}>OFF — standard browser profile</option>
              <option value="1" ${s.fingerprint_injector_enabled === '1' ? 'selected' : ''}>ON — apply generated compatibility profile</option>
            </select>
          </label>
          <label>Unique fingerprint per visit
            <select name="unique_fingerprint_per_visit">
              <option value="0" ${s.unique_fingerprint_per_visit === '0' ? 'selected' : ''}>OFF — reuse the configured profile</option>
              <option value="1" ${s.unique_fingerprint_per_visit === '1' ? 'selected' : ''}>ON — fresh profile and isolated context (requires Injector ON)</option>
            </select>
          </label>
          <button>Save browser experiment settings</button>
        </form>
        <p class="muted">Applies only to the labelled local AdTest fixture runner. Playwright's supported context settings are used; automation remains visible (navigator.webdriver stays true). This does not disguise traffic or create genuine ad impressions.</p>
      </div>
    </div>`; },
};

// ---------------- Smartlink Intelligence ----------------
const SL = {};
const slOut = o => `<span class="s-${o === 'ok' ? 'succeeded' : o === 'blocked_by_robots' ? 'stopped' : 'failed'}">${esc(o ?? '—')}</span>`;
const sev = s => `<span class="sev sev-${s}">${s}</span>`;
const t16 = x => (x ?? '').slice(0, 16).replace('T', ' ');
const hbar = (rows, k, label) => { const max = Math.max(1, ...rows.map(r => r[k])); return rows.map(r => `<div class="hb"><span>${esc(label(r))}</span><div class="bar"><i style="width:${r[k] / max * 100}%"></i></div><b>${n(r[k])}</b></div>`).join(''); };
SL['Smartlink Overview'] = async () => { const o = await api('/smartlinks/overview'); const open = o.alerts.filter(a => !a.resolved_at);
  return `<div class="note">Monitoring checks are low-frequency, identify themselves, obey robots.txt, never run page JavaScript and never click or submit anything. No earnings are inferred from them.</div>
  <div class="grid">${kpi('Smartlinks', `${n(o.links.monitored)} <span class="muted" style="font-size:13px">/ ${n(o.links.total)} monitored</span>`)}${kpi('Checks (24 h)', n(o.last24h.n))}${kpi('Redirect success (24 h)', o.last24h.success_pct != null ? o.last24h.success_pct + '%' : '—')}${kpi('Avg redirect latency', o.last24h.avg_ms != null ? o.last24h.avg_ms + ' ms' : '—')}${kpi('Broken / loops (24 h)', `${n(o.last24h.broken)} / ${n(o.last24h.loops)}`)}${kpi('Open alerts', n(open.length))}</div>
  <div class="card"><h3>Providers</h3>${table(o.providers, [['Provider', 'provider'], ['Links', 'links'], ['Checks', 'checks'], ['Success', 0, x => x.success_pct != null ? x.success_pct + '%' : '—'], ['Avg latency', 0, x => x.avg_ms != null ? x.avg_ms + ' ms' : '—'], ['Avg hops', 'avg_hops']])}</div>`; };
SL['Link Registry'] = async () => { const l = await api('/smartlinks');
  return `<div class="grid wide"><div class="card"><h3>Register smartlink</h3>${form('newLink', [['url', 'Smartlink URL'], ['provider', 'Provider'], ['campaign', 'Campaign'], ['labels', 'Labels (comma separated)'], ['owner', 'Owner'], ['network', 'Reporting integration', 'select', '', ['', 'adsense', 'admanager', 'monetag', 'ezoic', 'propellerads']], ['interval_minutes', 'Check every', 'select', '60', ['5', '15', '60', '1440']], ['notes', 'Notes']], 'Register')}</div>
  <div class="card"><h3>Bulk upload (CSV)</h3><form id="bulkLinks"><textarea name="csv" rows="6" placeholder="url,provider,campaign,labels,owner,network,interval_minutes,notes&#10;https://example.com/link1,monetag,camp-a,,ops,,60,&#10;https://example.com/link2,adsense,camp-b,,ops,,60," style="width:100%;font-family:monospace;font-size:12px"></textarea><br><button>Upload CSV</button></form>
    <p class="muted">Max 5,000 links per upload. Required columns: <code>url</code>, <code>provider</code>. Optional: campaign, labels, owner, network, interval_minutes, notes.</p></div></div>
  <div class="card" style="margin-top:12px;display:flex;gap:8px;flex-wrap:wrap;align-items:center"><h3 style="margin:0 12px 0 0">Bulk actions</h3>
    <button class="sm" data-slbulk="check-all">▶ Check all now</button>
    <button class="sm" data-slbulk="pause-all">⏸ Pause all</button>
    <button class="sm" data-slbulk="resume-all">▶ Resume all</button>
    <button class="sm ghost" data-slbulk="delete-disabled">🗑 Delete disabled</button>
    <span class="muted" style="font-size:12px">${l.length} links registered</span></div><br>
  <div class="card">${table(l, [['Provider', 'provider'], ['Campaign', 'campaign'], ['URL', 0, x => `<span class="mono">${esc(x.url)}</span>`], ['Labels', 'labels'], ['Owner', 'owner'], ['Every', 0, x => x.interval_minutes >= 1440 ? 'daily' : x.interval_minutes + ' min'], ['Last', 0, x => slOut(x.last_outcome)], ['Destination', 'last_domain'], ['Avail.', 0, x => x.availability_pct != null ? x.availability_pct + '%' : '—'], ['Alerts', 'open_alerts'],
    ['', 0, x => `<button class="sm" data-slcheck="${x.id}">Check now</button> <button class="sm ghost" data-slprobe="${x.id}">Browser probe</button> <a class="sm" style="text-decoration:none" href="/api/smartlinks/${x.id}/link-report.html" target="_blank">Report</a> <button class="sm ghost" data-sltoggle="${x.id}" data-en="${x.enabled}">${x.enabled ? 'Pause' : 'Resume'}</button>`]])}</div>`; };
SL['Redirect Explorer'] = async () => { const h = await api('/smartlinks/history'); const sel = +(sessionStorage.slcheck || h[0]?.id || 0);
  const hops = sel ? await api(`/smartlinks/checks/${sel}/hops`) : [];
  return `<div class="card"><h3>Check #${sel || '—'} redirect chain</h3>${hops.length ? `<ol class="chain">${hops.map(x => `<li><span class="code c${String(x.status ?? 'x')[0]}">${x.status ?? '×'}</span> <b>${esc(x.domain)}</b> <span class="muted">${x.latency_ms} ms · ${x.kind}</span><div class="mono muted">${esc(x.url)}</div></li>`).join('')}</ol>` : '<p class="muted">Select a check below.</p>'}</div><br>
  <div class="card"><h3>Recent checks</h3>${table(h.slice(0, 60), [['When', 0, x => t16(x.ts)], ['Provider', 'provider'], ['Outcome', 0, x => slOut(x.outcome)], ['Hops', 'hops'], ['Latency', 0, x => x.total_ms != null ? x.total_ms + ' ms' : '—'], ['Final', 'final_domain'], ['', 0, x => `<button class="sm ghost" data-slhops="${x.id}">Chain</button>`]])}</div>`; };
SL['Destination Intelligence'] = async () => { const o = await api('/smartlinks/overview');
  return `<div class="grid wide"><div class="card"><h3>Destination distribution</h3>${hbar(o.destinations, 'n', r => r.final_domain) || '<p class="muted">No data</p>'}</div>
  <div class="card"><h3>Categories</h3>${hbar(Object.entries(o.destinations.reduce((a, d) => (a[d.category] = (a[d.category] || 0) + d.n, a), {})).map(([c, k]) => ({ c, k })), 'k', r => r.c) || '<p class="muted">No data</p>'}</div></div>
  <div class="card">${table(o.destinations, [['Domain', 'final_domain'], ['Category (heuristic)', 'category'], ['Checks', 'n'], ['TLS', 0, x => x.ssl_min == null ? 'http' : x.ssl_min ? 'valid' : '<span class=err>invalid</span>'], ['Reputation', 0, x => esc((x.reputation || '').split(':')[0])], ['Last seen', 0, x => t16(x.last_seen)]])}</div>`; };
SL['Geographic Monitoring'] = async () => { const o = await api('/smartlinks/overview');
  return `<div class="note">Locations are <b>actual</b> measurement points (the Cloudflare data centre that ran the check). No location is simulated. To add regions, run checks from runners deployed in those regions.</div>
  <div class="card">${table(o.locations, [['Location', 'location'], ['Checks', 'checks'], ['Success', 0, x => x.success_pct + '%'], ['Avg latency', 0, x => x.avg_ms != null ? x.avg_ms + ' ms' : '—']])}</div>`; };
SL['Performance Analytics'] = async () => { const o = await api('/smartlinks/overview'); const rev = await api('/revenue');
  return `<div class="card"><h3>Provider comparison <span class="tag syn">MONITORING</span></h3>${table(o.providers, [['Provider', 'provider'], ['Links', 'links'], ['Availability', 0, x => x.success_pct != null ? x.success_pct + '%' : '—'], ['Avg latency', 0, x => x.avg_ms != null ? x.avg_ms + ' ms' : '—'], ['Avg depth', 'avg_hops']])}</div><br>
  <div class="card"><h3>Genuine provider reporting <span class="tag real">REAL</span></h3>${table(rev.slice(0, 40), [['Network', 'network'], ['Date', 'date'], ['Impressions', 0, x => n(x.impressions)], ['Clicks', 0, x => n(x.clicks)], ['Revenue', 0, x => `${(+x.revenue_usd).toFixed(2)} ${esc(x.currency || 'USD')}`], ['Source', 'source']])}</div>`; };
SL['Anomaly Detection'] = async () => { const o = await api('/smartlinks/overview');
  return `<div class="card">${table(o.alerts, [['When', 0, x => t16(x.created_at)], ['Severity', 0, x => sev(x.severity)], ['Type', 'type'], ['Link / provider', 0, x => esc(x.url || x.provider || '')], ['What happened', 'message'], ['Recommended action', 'recommendation'],
    ['', 0, x => x.resolved_at ? `<span class="muted">resolved ${t16(x.resolved_at)}</span>` : `${x.type === 'destination_change' ? `<button class="sm" data-slaccept="${x.link_id}">Accept destination</button> ` : ''}<button class="sm ghost" data-resolve="${x.id}">Resolve</button>`]])}</div>`; };
SL['Provider Integrations'] = () => V['Network integrations']();
SL['Checker Comparison'] = async () => {
  const rows = await api('/smartlinks/checker-results');
  return `<div class="card"><h3>Independent link-checker comparison</h3>
    <p class="muted">Siemens is an independent cached HTTP-health signal. Chase's native result remains the source of redirect-hop history. A disagreement is evidence to investigate, not an automatic override.</p>
    ${table(rows, [['Checked', 0, x => t16(x.checked_at)], ['Provider', 'provider'], ['URL', 0, x => `<span class="mono">${esc(x.url)}</span>`], ['Chase', 'native_outcome'], ['Siemens', 0, x => `<b>${esc(x.status)}</b>`], ['HTTP', 'http_status'], ['Error', 'error'], ['Service', 0, x => esc(x.service_url)]])}
    ${rows.length ? '' : '<p class="muted">No Siemens results yet. Configure SIEMENS_LINK_CHECKER_URL and run a Smartlink check.</p>'}
  </div>`;
};
SL['Browser Probe Reports'] = async () => {
  const probes = await api('/smartlinks/probes');
  const queued = probes.filter(x => x.status === 'queued').length;
  const leased = probes.filter(x => x.status === 'leased').length;
  const done = probes.filter(x => x.status === 'done').length;
  return `<div class="grid">${kpi('Browser probes', n(probes.length))}${kpi('Queued', n(queued))}${kpi('Running', n(leased))}${kpi('Completed', n(done))}</div>
    <div class="card"><div style="display:flex;align-items:center;justify-content:space-between;gap:10px"><h3>Playwright + mitmproxy evidence</h3><button class="sm ghost" data-probesrefresh>Refresh</button></div>
    <p class="muted">Reports include redirect hops, browser profile measurements, consent signals, performance, cookies and network evidence. HAR files are stored in R2.</p>
    ${table(probes, [['Requested', 0, x => t16(x.requested_at)], ['Provider', 'provider'], ['Target', 0, x => `<span class="mono">${esc(x.url)}</span>`], ['Region', 'region'], ['Status', 0, x => `<span class="${x.status === 'done' ? 's-succeeded' : x.status === 'failed' ? 's-failed' : x.status === 'leased' ? 's-running' : 's-queued'}">${esc(x.status)}</span>`], ['Outcome', 'outcome'], ['Load', 0, x => x.load_ms != null ? x.load_ms + ' ms' : '—'], ['LCP', 0, x => x.lcp_ms != null ? x.lcp_ms + ' ms' : '—'], ['Blocked', 'blocked_requests'], ['Evidence', 0, x => x.report_key ? `<a href="/api/smartlinks/probes/${x.id}/report" target="_blank">JSON</a> ${x.har_key ? `· <a href="/api/smartlinks/probes/${x.id}/har" target="_blank">HAR</a>` : ''}` : '—']])}
    </div>`;
};
SL['Monitoring History'] = async () => { const h = await api('/smartlinks/history');
  return `<div class="card">${table(h, [['When', 0, x => t16(x.ts)], ['Location', 'location'], ['Provider', 'provider'], ['Outcome', 0, x => slOut(x.outcome)], ['Hops', 'hops'], ['Latency', 0, x => x.total_ms != null ? x.total_ms + ' ms' : '—'], ['Status', 'final_status'], ['Destination', 'final_domain'], ['Category', 'category'], ['Note', 'error']])}</div>`; };
SL['Smartlink Analyst'] = async () => { const s = await api('/smartlinks/analyst');
  return `<div class="card"><h3>Ask about collected evidence</h3><form id="ask" class="askf"><input name="q" placeholder="e.g. Which links need investigation?"><button>Ask</button></form>
  <p>${s.suggested.map(q => `<button class="sm ghost" data-ask="${esc(q)}">${esc(q)}</button>`).join(' ')}</p><div id="answer"></div></div>`; };
Object.assign(V, Object.fromEntries(Object.entries(SL).map(([k, f]) => ['◆ ' + k, f])));
async function showAnswer(q) { const a = await api('/smartlinks/analyst', { method: 'POST', body: { question: q } });
  $('#answer').innerHTML = `<h3>${esc(q)}</h3><pre class="ans">${esc(a.answer)}</pre><p class="muted">Window: ${esc(a.query_window)} · ${a.evidence.length} evidence row(s)</p>${a.evidence.length ? `<details><summary class="muted">Evidence</summary><pre class="mono">${esc(JSON.stringify(a.evidence, null, 1))}</pre></details>` : ''}`; }
const st = x => `<span class="s-${x.status}">${x.status}</span>`;
const budgetBars = b => [['Today', b.spentToday, b.daily], ['This month', b.spentMonth, b.monthly]].map(([l, s, m]) => { const p = Math.min(100, s / m * 100);
  return `<p>${l}: ${usd(s)} of ${usd(m)}</p><div class="bar"><i class="${p >= 100 ? 'bad' : ''}" style="width:${p}%"></i></div>`; }).join('') + (b.exceeded ? '<p class="err">Limit reached — testing suspended.</p>' : '');

const NAV_GROUPS = [
  ['Testing', ['Overview', 'Test campaigns', 'Autonomous agents', 'Traffic simulator', 'Browser testing', 'Performance analytics', 'Fraud detection lab', 'Execution history']],
  ['Smartlink Intelligence', ['◆ Smartlink Overview', '◆ Link Registry', '◆ Redirect Explorer', '◆ Destination Intelligence', '◆ Geographic Monitoring', '◆ Performance Analytics', '◆ Anomaly Detection', '◆ Checker Comparison', '◆ Browser Probe Reports', '◆ Monitoring History', '◆ Smartlink Analyst']],
  ['Revenue & reporting', ['Network integrations', '◆ Provider Integrations', 'Reconciliation']],
  ['Operations', ['Infrastructure costs', 'Settings']],
];
const NAV_LABEL = { 'Infrastructure costs': 'Infrastructure', 'Performance analytics': 'Performance', '◆ Provider Integrations': 'Provider reporting' };
function groupOf(key) { const g = NAV_GROUPS.find(([, ks]) => ks.includes(key)); return g ? g[0] : NAV_GROUPS[0][0]; }
function navOpen() { try { return JSON.parse(localStorage.navOpen || 'null') || [groupOf(cur)]; } catch { return [groupOf(cur)]; } }
function renderNav() { const open = new Set(navOpen()); open.add(groupOf(cur));
  return NAV_GROUPS.map(([g, keys]) => { const isOpen = open.has(g);
    return `<div class="navg"><button class="navh ${isOpen ? 'open' : ''}" data-navg="${esc(g)}"><span>${esc(g)}</span><span class="chev">${isOpen ? '▾' : '▸'}</span></button>`
      + `<div class="navitems" ${isOpen ? '' : 'hidden'}>` + keys.filter(k => V[k]).map(k => `<a href="#${encodeURIComponent(k)}" class="${k === cur ? 'on' : ''}">${esc(NAV_LABEL[k] || k.replace('◆ ', ''))}</a>`).join('') + `</div></div>`;
  }).join(''); }
function toggleNav(g) { const o = navOpen(); const i = o.indexOf(g); if (i >= 0) o.splice(i, 1); else o.push(g); localStorage.navOpen = JSON.stringify(o); $('#nav').innerHTML = renderNav(); }

let cur = location.hash.slice(1) ? decodeURIComponent(location.hash.slice(1)) : 'Overview';
let livePollTimer = null;
function armLivePoll(active) {
  if (active && !livePollTimer) livePollTimer = setInterval(() => { if (!document.hidden) render(); }, 3000);
  if (!active && livePollTimer) { clearInterval(livePollTimer); livePollTimer = null; }
}
async function render() {
  $('#nav').innerHTML = renderNav();
  $('#title').textContent = NAV_LABEL[cur] || cur.replace('◆ ', '');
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
    if (f.id === 'autonomousRun') {
      const origins = JSON.parse(d.allowed_origins), limits = JSON.parse(d.limits), journey = JSON.parse(d.journey);
      const expires = new Date(d.expires_at).toISOString();
      const r = await api('/autonomous/runs', { method: 'POST', body: { scope: { authorised: true, authorization_ref: d.authorization_ref, expires_at: expires, allowed_origins: origins, limits }, journey } });
      alert(`Autonomous run queued: ${r.id}`);
    }
    if (f.id === 'newLink') { const r = await api('/smartlinks', { method: 'POST', body: { ...d, labels: d.labels.split(',').map(x => x.trim()).filter(Boolean), network: d.network || null } }); if (r.id) await api(`/smartlinks/${r.id}/check`, { method: 'POST' }); }
    if (f.id === 'ask') { await showAnswer(d.q); return; }
    if (f.dataset.cfg) { const { enabled, ...config } = d; const r = await api(`/integrations/${f.dataset.cfg}`, { method: 'PUT', body: { enabled: enabled === '1', config } }); alert(r.configured ? 'Saved (configured)' : 'Saved — some required fields are still missing'); }
    if (f.id === 'bulkLinks') { const r = await fetch('/api/smartlinks/bulk', { method: 'POST', headers: { 'content-type': 'text/csv' }, body: d.csv, credentials: 'include' });
      const j = await r.json(); alert('Imported: ' + j.imported + ' of ' + j.total_rows + ' rows' + (j.errors && j.errors.length ? '\nErrors: ' + j.errors.join(', ') : '')); }
    if (f.id === 'fpImport') { const csv = prompt('Paste first-party CSV: date,sessions,ad_requests,clicks'); if (csv) alert(JSON.stringify(await api(`/firstparty/${d.network}/import-csv`, { method: 'POST', body: csv }))); }
    if (f.id === 'settings') await api('/settings', { method: 'PUT', body: d });
    render(); } catch (err) { alert(err.message); } });
document.addEventListener('click', async e => {
  const ng = e.target.closest && e.target.closest('[data-navg]'); if (ng) { toggleNav(ng.dataset.navg); return; }
  const t = e.target.dataset; if (!t) return;
  if (t.slbulk) { if (!confirm('Run "' + t.slbulk + '" on all smartlinks?')) return;
    try { const r = await api('/smartlinks/bulk-action', { method: 'POST', body: { action: t.slbulk } }); alert(JSON.stringify(r, null, 2)); render(); } catch (err) { alert(err.message); } return; }
  if (t.campbulk) { if (!confirm('Run "' + t.campbulk + '" on all campaigns?')) return;
    try { const r = await api('/campaigns/bulk-action', { method: 'POST', body: { action: t.campbulk } }); alert(JSON.stringify(r, null, 2)); render(); } catch (err) { alert(err.message); } return; }
  try { if (t.run) { const r = await api(`/campaigns/${t.run}/run`, { method: 'POST' }); alert(`Run ${r.status}${r.reason ? ': ' + r.reason : ''} (est. ${usd(r.estimate_usd)})`); }
    if (t.stop) await api(`/runs/${t.stop}/stop`, { method: 'POST' });
    if (t.autonomousStop) await api(`/autonomous/runs/${t.autonomousStop}/stop`, { method: 'POST' });
    if (t.autonomousRefresh) render();
    if (t.sync) alert(JSON.stringify(await api(`/integrations/${t.sync}/sync`, { method: 'POST' })));
    if (t.csv) { const csv = prompt('Paste CSV: date,impressions,clicks,revenue_usd'); if (csv) alert(JSON.stringify(await api(`/integrations/${t.csv}/import-csv`, { method: 'POST', body: csv }))); }
    if (t.slprobe) { const q = await api(`/smartlinks/${t.slprobe}/probe`, { method: 'POST' }); alert(`Browser probes queued for ${q.regions.join(', ')} (${q.probe_ids.length} regional job${q.probe_ids.length === 1 ? '' : 's'})`); render(); return; }
  if (t.probesrefresh) { render(); return; }
  if (t.ask) { await showAnswer(t.ask); return; }
    if (t.slcheck) { const r = await api(`/smartlinks/${t.slcheck}/check`, { method: 'POST' }); alert(`${r.outcome ?? r.skipped}${r.final_url ? ' → ' + r.final_url : ''}`); }
    if (t.sltoggle) await api(`/smartlinks/${t.sltoggle}`, { method: 'PATCH', body: { enabled: t.en !== '1' } });
    if (t.slhops) sessionStorage.slcheck = t.slhops;
    if (t.slaccept) await api(`/smartlinks/${t.slaccept}/accept-destination`, { method: 'POST' });
    if (t.resolve) await api(`/alerts/${t.resolve}/resolve`, { method: 'POST' });
    if (t.run || t.stop || t.autonomousStop || t.autonomousRefresh || t.sync || t.csv || t.slcheck || t.sltoggle || t.slhops || t.slaccept || t.resolve) render(); } catch (err) { alert(err.message); } });
api('/overview').then(() => { show(true); render(); }).catch(() => show(false));
