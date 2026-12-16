import { ADAPTERS, parseCsv } from './adapters/registry';
import { encryptJson, decryptJson } from './secrets';
import { probeRunnerApi, probeAdminApi } from './smartlinks/probes';
import { reconcile, parseFirstPartyCsv } from './reconcile';
import { smartlinkApi, checkLink, scheduleDue, reportingDiscrepancies } from './smartlinks/routes';
export { RunCoordinator } from './coordinator';

export interface Env {
  DB: D1Database; REPORTS: R2Bucket; JOBS: Queue<any>; COORDINATOR: DurableObjectNamespace; ASSETS: Fetcher;
  ADMIN_PASSWORD: string; SESSION_SECRET: string; RUNNER_TOKEN: string; CREDENTIALS_KEY: string; SAFE_BROWSING_API_KEY?: string;
  RUNNER_COST_PER_HOUR_USD: string; COST_PER_1K_HTTP_VISITS_USD: string; COST_PER_1K_BROWSER_VISITS_USD: string;
}

const json = (d: unknown, status = 200, h: HeadersInit = {}) =>
  new Response(JSON.stringify(d), { status, headers: { 'content-type': 'application/json', ...h } });
const now = () => new Date().toISOString();
const today = () => now().slice(0, 10);
const uid = () => crypto.randomUUID();

// ---------- auth (HMAC-signed session cookie; runner bearer token) ----------
async function hmac(secret: string, msg: string) {
  const k = await crypto.subtle.importKey('raw', new TextEncoder().encode(secret), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  return btoa(String.fromCharCode(...new Uint8Array(await crypto.subtle.sign('HMAC', k, new TextEncoder().encode(msg))))).replace(/=+$/, '');
}
const safeEq = (a: string, b: string) => { if (a.length !== b.length) return false; let r = 0; for (let i = 0; i < a.length; i++) r |= a.charCodeAt(i) ^ b.charCodeAt(i); return r === 0; };
async function makeSession(env: Env) { const exp = Date.now() + 12 * 3600e3; return `${exp}.${await hmac(env.SESSION_SECRET, String(exp))}`; }
async function isAdmin(req: Request, env: Env) {
  const m = /(?:^|;\s*)sid=([^;]+)/.exec(req.headers.get('cookie') ?? ''); if (!m) return false;
  const [exp, sig] = m[1].split('.'); return +exp > Date.now() && safeEq(sig ?? '', await hmac(env.SESSION_SECRET, exp));
}
const isRunner = (req: Request, env: Env) => safeEq(req.headers.get('authorization') ?? '', `Bearer ${env.RUNNER_TOKEN}`);

// ---------- cost + budget ----------
export function runCost(env: Env, mode: string, visits: number, elapsedS: number) {
  const per1k = +(mode === 'browser' ? env.COST_PER_1K_BROWSER_VISITS_USD : env.COST_PER_1K_HTTP_VISITS_USD);
  return +(visits / 1000 * per1k + elapsedS / 3600 * +env.RUNNER_COST_PER_HOUR_USD).toFixed(6);
}
async function settings(env: Env) {
  const { results } = await env.DB.prepare('SELECT key,value FROM settings').all<{ key: string; value: string }>();
  const defaults = { daily_budget_usd: '50', monthly_budget_usd: '1000', max_vus: '200', max_visits_per_run: '50000', daily_visit_global_cap: '1000000', ramp_up_hours: '4', max_concurrent_runs: '20', worker_concurrency: '50',
    max_checks_per_tick: '500', check_retention_days: '90', default_check_interval_minutes: '60', probe_interval_minutes: '1440', fingerprint_injector_enabled: '0', unique_fingerprint_per_visit: '0' };
  return { ...defaults, ...Object.fromEntries(results.map(r => [r.key, r.value])) };
}
async function spend(env: Env) {
  const d = today(), m = d.slice(0, 7);
  const r = await env.DB.prepare(`SELECT
     COALESCE((SELECT SUM(amount_usd) FROM costs WHERE date=?1),0) AS day_closed,
     COALESCE((SELECT SUM(amount_usd) FROM costs WHERE substr(date,1,7)=?2),0) AS month_closed,
     COALESCE((SELECT SUM(cost_usd) FROM runs WHERE status IN ('leased','running')),0) AS inflight`).bind(d, m).first<any>();
  return { day: r.day_closed + r.inflight, month: r.month_closed + r.inflight };
}
export async function budgetState(env: Env) {
  const s = await settings(env), sp = await spend(env);
  const daily = +s.daily_budget_usd, monthly = +s.monthly_budget_usd;
  return { daily, monthly, spentToday: +sp.day.toFixed(4), spentMonth: +sp.month.toFixed(4),
    exceeded: sp.day >= daily || sp.month >= monthly, remaining: Math.max(0, Math.min(daily - sp.day, monthly - sp.month)) };
}

// ---------- IVT benchmark classifier for synthetic events ----------
async function classify(env: Env, ev: { ua: string; webdriver: boolean; session_id: string }) {
  const reasons: string[] = [];
  if (/headless|k6\/|bot|crawler|spider|playwright|puppeteer/i.test(ev.ua)) reasons.push('ua_automation');
  if (ev.webdriver) reasons.push('navigator_webdriver');
  const r = await env.DB.prepare(`SELECT COUNT(*) n FROM synthetic_events WHERE session_id=? AND ts > ?`)
    .bind(ev.session_id, new Date(Date.now() - 60e3).toISOString()).first<{ n: number }>();
  if ((r?.n ?? 0) >= 20) reasons.push('session_rate');
  return { label: reasons.length ? 'ivt' : 'not_flagged', reasons };
}

// ---------- dispatch ----------
async function verifyHost(host: string, env: Env) {
  const t = await env.DB.prepare('SELECT verify_token FROM authorized_targets WHERE host=?').bind(host).first<{ verify_token: string }>();
  if (!t) return false;
  try {
    const scheme = /^(localhost|127\.0\.0\.1)(:\d+)?$/.test(host) ? 'http' : 'https';
    const r = await fetch(`${scheme}://${host}/.well-known/adtest-verify.txt`, { redirect: 'manual' });
    const ok = r.ok && (await r.text()).trim() === t.verify_token;
    if (ok) await env.DB.prepare('UPDATE authorized_targets SET verified_at=? WHERE host=?').bind(now(), host).run();
    return ok;
  } catch { return false; }
}
async function createRun(env: Env, campaignId: string, trigger: string) {
  const c = await env.DB.prepare('SELECT * FROM campaigns WHERE id=?').bind(campaignId).first<any>();
  if (!c) return { error: 'campaign not found', status: 404 };
  const b = await budgetState(env);
  const est = runCost(env, c.mode, c.visits_target, c.duration_s);
  const id = uid();
  let status = 'queued', reason: string | null = null;
  const s = await settings(env);
  const used = await env.DB.prepare(`SELECT COALESCE(SUM(visits),0) v FROM runs WHERE campaign_id=? AND substr(created_at,1,10)=?`).bind(c.id, today()).first<{ v: number }>();
  // Global daily visit cap (all campaigns combined)
  const globalUsed = await env.DB.prepare(`SELECT COALESCE(SUM(visits),0) v FROM runs WHERE substr(created_at,1,10)=?`).bind(today()).first<{ v: number }>();
  const globalCap = +(s.daily_visit_global_cap) || 1000000;
  // Concurrent run cap
  const concurrent = await env.DB.prepare(`SELECT COUNT(*) n FROM runs WHERE status IN ('queued','leased','running')`).first<{ n: number }>();
  const maxConcurrent = +(s.max_concurrent_runs) || 20;
  // Ramp-up: in the first N hours of the day, cap visits to (elapsed_hours / ramp_hours) * global_cap
  const rampHours = +(s.ramp_up_hours) || 4;
  const hourOfDay = new Date().getUTCHours() + new Date().getUTCMinutes() / 60;
  const rampFraction = Math.min(1, hourOfDay / rampHours);
  const rampCap = Math.floor(globalCap * rampFraction);
  if (b.exceeded || est > b.remaining) { status = 'blocked'; reason = `budget: estimate $${est} > remaining $${b.remaining.toFixed(4)}`; }
  else if ((used?.v ?? 0) + c.visits_target > c.daily_visit_cap) { status = 'blocked'; reason = 'campaign daily visit cap reached'; }
  else if ((globalUsed?.v ?? 0) + c.visits_target > globalCap) { status = 'blocked'; reason = `global daily cap ${globalCap.toLocaleString()} reached`; }
  else if ((globalUsed?.v ?? 0) + c.visits_target > rampCap) { status = 'blocked'; reason = `ramp-up: ${Math.round(rampFraction*100)}% of daily cap available (${rampCap.toLocaleString()} visits); full capacity in ${Math.ceil(rampHours - hourOfDay)}h`; }
  else if ((concurrent?.n ?? 0) >= maxConcurrent) { status = 'blocked'; reason = `max concurrent runs (${maxConcurrent}) reached; wait for running jobs to complete`; }
  await env.DB.prepare(`INSERT INTO runs (id,campaign_id,status,trigger,ingest_key,created_at,stop_reason) VALUES (?,?,?,?,?,?,?)`)
    .bind(id, c.id, status, trigger, uid().replace(/-/g, ''), now(), reason).run();
  if (status === 'queued') await env.JOBS.send({ runId: id });
  return { id, status, reason, estimate_usd: est };
}
const coord = (env: Env) => env.COORDINATOR.get(env.COORDINATOR.idFromName('global'));
async function registerRunner(env: Env, b: { runnerId?: string; kind?: string; region?: string; version?: string; jobDone?: boolean }) {
  if (!b.runnerId) return;
  await env.DB.prepare(`INSERT INTO runners (id, kind, region, version, first_seen, last_seen, jobs_done, last_job_at)
    VALUES (?1,?2,?3,?4,?5,?5,?6,?7)
    ON CONFLICT(id) DO UPDATE SET last_seen=?5, region=?3, kind=?2, version=COALESCE(?4,runners.version),
      jobs_done=runners.jobs_done+?6, last_job_at=COALESCE(?7,runners.last_job_at)`)
    .bind(b.runnerId, b.kind ?? 'k6', b.region ?? 'unspecified', b.version ?? null, now(), b.jobDone ? 1 : 0, b.jobDone ? now() : null).run();
}

// ---------- HTTP ----------
async function api(req: Request, env: Env, url: URL): Promise<Response> {
  const p = url.pathname, M = req.method;

  if (p === '/api/login' && M === 'POST') {
    const { password } = await req.json<any>();
    if (!env.ADMIN_PASSWORD || !safeEq(String(password ?? ''), env.ADMIN_PASSWORD)) return json({ error: 'invalid credentials' }, 401);
    return json({ ok: true }, 200, { 'set-cookie': `sid=${await makeSession(env)}; HttpOnly; Secure; SameSite=Strict; Path=/; Max-Age=43200` });
  }
  if (p === '/api/logout') return json({ ok: true }, 200, { 'set-cookie': 'sid=; Path=/; Max-Age=0' });

  // ----- runner endpoints -----
  if (p.startsWith('/api/runner/')) {
    if (!isRunner(req, env)) return json({ error: 'unauthorized' }, 401);
    if (p.startsWith('/api/runner/probe-')) { const r = await probeRunnerApi(req, env, p); if (r) return r; }
    if (p === '/api/runner/register') { const b = await req.json<any>(); await registerRunner(env, b); return json({ ok: true }); }
    if (p === '/api/runner/browser-settings' && M === 'GET') { const s = await settings(env); return json({ fingerprint_injector_enabled: s.fingerprint_injector_enabled === '1', unique_fingerprint_per_visit: s.unique_fingerprint_per_visit === '1' }); }
    const body = M === 'POST' ? await req.json<any>() : {};
    if (p === '/api/runner/lease') {
      await registerRunner(env, { runnerId: body.runnerId, kind: 'k6', region: body.region });
      if ((await budgetState(env)).exceeded) return json({ job: null, reason: 'budget' });
      const r = await coord(env).fetch('https://do/lease', { method: 'POST', body: JSON.stringify({ runnerId: body.runnerId }) });
      const { runId } = await r.json<any>(); if (!runId) return json({ job: null });
      const run = await env.DB.prepare('SELECT r.id, r.ingest_key, c.* FROM runs r JOIN campaigns c ON c.id=r.campaign_id WHERE r.id=?').bind(runId).first<any>();
      const s = await settings(env);
      await env.DB.prepare(`UPDATE runs SET status='leased', runner_id=?, started_at=? WHERE id=?`).bind(body.runnerId, now(), runId).run();
      const host = new URL(run.target_url).host;
      const auth = await env.DB.prepare('SELECT verify_token FROM authorized_targets WHERE host=?').bind(host).first<any>();
      return json({ job: { runId, mode: run.mode, target_url: run.target_url, vus: Math.min(run.vus, +s.max_vus), worker_concurrency: +(s.worker_concurrency) || 50,
        duration_s: run.duration_s, visits_target: Math.min(run.visits_target, +s.max_visits_per_run),
        profile: JSON.parse(run.profile), ingest_key: run.ingest_key, verify_token: auth?.verify_token ?? null,
        collector: `${url.origin}/e/event` } });
    }
    if (p === '/api/runner/heartbeat') {
      const run = await env.DB.prepare('SELECT r.*, c.mode FROM runs r JOIN campaigns c ON c.id=r.campaign_id WHERE r.id=?').bind(body.runId).first<any>();
      if (!run) return json({ stop: true, reason: 'unknown run' });
      const cost = runCost(env, run.mode, body.visits ?? 0, body.elapsed_s ?? 0);
      await env.DB.prepare(`UPDATE runs SET status='running', visits=?, cost_usd=? WHERE id=?`).bind(body.visits ?? 0, cost, run.id).run();
      const b = await budgetState(env);
      const flag = await (await coord(env).fetch(`https://do/stopflag?run=${run.id}`)).json<any>();
      if (b.exceeded) return json({ stop: true, reason: `budget limit reached ($${b.spentToday} today / $${b.daily})` });
      return json({ stop: !!flag.stop, reason: flag.reason ?? null });
    }
    if (p === '/api/runner/complete') {
      await registerRunner(env, { runnerId: body.runnerId, kind: 'k6', region: body.region, jobDone: true });
      const run = await env.DB.prepare('SELECT r.*, c.mode FROM runs r JOIN campaigns c ON c.id=r.campaign_id WHERE r.id=?').bind(body.runId).first<any>();
      if (!run) return json({ error: 'unknown run' }, 404);
      const m = body.metrics ?? {};
      const cost = runCost(env, run.mode, m.visits ?? 0, m.elapsed_s ?? 0);
      const key = `reports/${run.id}.json`;
      await env.REPORTS.put(key, JSON.stringify(body), { httpMetadata: { contentType: 'application/json' } });
      await env.DB.batch([
        env.DB.prepare(`UPDATE runs SET status=?, finished_at=?, visits=?, http_reqs=?, http_failed=?, p95_ms=?, page_ok=?, page_fail=?,
          ad_containers_rendered=?, ad_request_failures=?, lcp_p90_ms=?, cost_usd=?, report_key=?, stop_reason=COALESCE(?,stop_reason) WHERE id=?`)
          .bind(body.status, now(), m.visits ?? 0, m.http_reqs ?? 0, m.http_failed ?? 0, m.p95_ms ?? null, m.page_ok ?? 0, m.page_fail ?? 0,
            m.ad_containers_rendered ?? 0, m.ad_request_failures ?? 0, m.lcp_p90_ms ?? null, cost, key, body.stop_reason ?? null, run.id),
        env.DB.prepare(`INSERT INTO costs (date, run_id, category, amount_usd) VALUES (?,?,?,?)`).bind(today(), run.id, `runner_${run.mode}`, cost),
      ]);
      return json({ ok: true, cost_usd: cost });
    }
    return json({ error: 'not found' }, 404);
  }

  if (!(await isAdmin(req, env))) return json({ error: 'unauthorized' }, 401);

  // ----- admin endpoints -----
  if (p.startsWith('/api/smartlinks') || p.startsWith('/api/alerts/')) { const r = (await probeAdminApi(req, env, p)) ?? (await smartlinkApi(req, env, p)); if (r) return r; }
  if (p === '/api/overview') {
    const b = await budgetState(env);
    const runs = await env.DB.prepare(`SELECT status, COUNT(*) n, SUM(visits) v FROM runs GROUP BY status`).all();
    const synth = await env.DB.prepare(`SELECT type, ivt_label, COUNT(*) n FROM synthetic_events GROUP BY type, ivt_label`).all();
    const rev = await env.DB.prepare(`SELECT network, currency, SUM(impressions) impressions, SUM(clicks) clicks, SUM(revenue_usd) revenue_usd FROM revenue_reports GROUP BY network, currency`).all();
    const camp = await env.DB.prepare(`SELECT COUNT(*) n FROM campaigns`).first<any>();
    return json({ budget: b, runs: runs.results, synthetic: synth.results, real_revenue: rev.results, campaigns: camp.n });
  }
  if (p === '/api/campaigns' && M === 'GET') return json((await env.DB.prepare('SELECT * FROM campaigns ORDER BY created_at DESC').all()).results);
  if (p === '/api/campaigns' && M === 'POST') {
    const c = await req.json<any>(); const id = uid();
    const u = new URL(c.target_url); if (!/^https?:$/.test(u.protocol)) return json({ error: 'bad url' }, 400);
    const t = await env.DB.prepare('SELECT host FROM authorized_targets WHERE host=?').bind(u.host).first();
    if (!t) return json({ error: `host ${u.host} is not an authorised target` }, 400);
    await env.DB.prepare(`INSERT INTO campaigns (id,name,target_url,mode,vus,duration_s,visits_target,daily_visit_cap,interval_minutes,profile,enabled,created_at)
      VALUES (?,?,?,?,?,?,?,?,?,?,1,?)`).bind(id, c.name, c.target_url, c.mode, +c.vus, +c.duration_s, +c.visits_target, +(c.daily_visit_cap ?? 10000),
      c.interval_minutes ? +c.interval_minutes : null, JSON.stringify(c.profile ?? {}), now()).run();
    return json({ id }, 201);
  }

  if (p === '/api/campaigns/bulk-action' && M === 'POST') {
    const b = await req.json<any>();
    if (b.action === 'start-all') {
      const camps = (await env.DB.prepare('SELECT id FROM campaigns WHERE enabled=1').all<{ id: string }>()).results;
      const results: any[] = [];
      for (const c of camps) { results.push(await createRun(env, c.id, 'bulk-start')); }
      return json({ started: results.filter(r => r.status !== 'blocked').length, blocked: results.filter(r => r.status === 'blocked').length, details: results });
    }
    if (b.action === 'stop-all') {
      const running = (await env.DB.prepare(`SELECT id FROM runs WHERE status IN ('queued','leased','running')`).all<{ id: string }>()).results;
      for (const r of running) {
        await coord(env).fetch('https://do/stop', { method: 'POST', body: JSON.stringify({ runId: r.id, reason: 'bulk stop by operator' }) });
      }
      await env.DB.prepare(`UPDATE runs SET status='stopped', stop_reason='bulk stop by operator', finished_at=? WHERE status IN ('queued','leased','running')`).bind(new Date().toISOString()).run();
      return json({ stopped: running.length });
    }
    return json({ error: 'unknown action; use start-all|stop-all' }, 400);
  }
  let m: RegExpExecArray | null;
  if ((m = /^\/api\/campaigns\/([\w-]+)\/run$/.exec(p)) && M === 'POST') { const r = await createRun(env, m[1], 'manual'); return json(r, (r as any).status && typeof (r as any).status === 'number' ? (r as any).status : 200); }
  if ((m = /^\/api\/campaigns\/([\w-]+)$/.exec(p)) && M === 'PATCH') {
    const c = await req.json<any>();
    await env.DB.prepare('UPDATE campaigns SET enabled=COALESCE(?,enabled), interval_minutes=COALESCE(?,interval_minutes) WHERE id=?').bind(c.enabled ?? null, c.interval_minutes ?? null, m[1]).run();
    return json({ ok: true });
  }
  if (p === '/api/runs') return json((await env.DB.prepare(`SELECT r.*, c.name campaign, c.mode FROM runs r JOIN campaigns c ON c.id=r.campaign_id ORDER BY r.created_at DESC LIMIT 200`).all()).results);
  if ((m = /^\/api\/runs\/([\w-]+)\/stop$/.exec(p)) && M === 'POST') {
    await coord(env).fetch('https://do/stop', { method: 'POST', body: JSON.stringify({ runId: m[1], reason: 'stopped by operator' }) });
    await env.DB.prepare(`UPDATE runs SET status='stopped', stop_reason='stopped by operator', finished_at=? WHERE id=? AND status IN ('queued')`).bind(now(), m[1]).run();
    return json({ ok: true });
  }
  if ((m = /^\/api\/runs\/([\w-]+)\/report$/.exec(p))) {
    const o = await env.REPORTS.get(`reports/${m[1]}.json`); return o ? new Response(o.body, { headers: { 'content-type': 'application/json' } }) : json({ error: 'no report' }, 404);
  }
  if ((m = /^\/api\/runs\/([\w-]+)\/events$/.exec(p))) {
    const r = await env.DB.prepare(`SELECT type, ivt_label, COUNT(*) n FROM synthetic_events WHERE run_id=? GROUP BY type, ivt_label`).bind(m[1]).all();
    return json(r.results);
  }
  if (p === '/api/ivt') {
    const r = await env.DB.prepare(`SELECT ivt_label, ivt_reasons, COUNT(*) n FROM synthetic_events GROUP BY ivt_label, ivt_reasons ORDER BY n DESC`).all();
    return json(r.results);
  }
  if (p === '/api/targets' && M === 'GET') return json((await env.DB.prepare('SELECT * FROM authorized_targets').all()).results);
  if (p === '/api/targets' && M === 'POST') {
    const { host, note } = await req.json<any>(); const token = `adtest-${uid()}`;
    await env.DB.prepare('INSERT OR REPLACE INTO authorized_targets (host, verify_token, note) VALUES (?,?,?)').bind(host, token, note ?? null).run();
    return json({ host, verify_token: token, instructions: `Serve this token at https://${host}/.well-known/adtest-verify.txt` });
  }
  if ((m = /^\/api\/targets\/([^/]+)\/verify$/.exec(p)) && M === 'POST') return json({ verified: await verifyHost(decodeURIComponent(m[1]), env) });
  if (p === '/api/integrations') {
    const rows = (await env.DB.prepare('SELECT network, enabled, status, last_sync_at, last_success_at, last_error, config FROM integrations').all<any>()).results;
    return json(ADAPTERS.map(a => { const r = rows.find(x => x.network === a.id);
      return { id: a.id, name: a.name, capabilities: a.capabilities, configFields: a.configFields, canFetch: !!a.fetchDaily,
        enabled: !!r?.enabled, status: r?.status ?? 'not_configured', configured: !!r && r.config !== '{}',
        last_sync_at: r?.last_sync_at ?? null, last_success_at: r?.last_success_at ?? null, last_error: r?.last_error ?? null }; }));
  }
  if ((m = /^\/api\/integrations\/(\w+)$/.exec(p)) && M === 'PUT') {
    const a = ADAPTERS.find(x => x.id === m![1]); if (!a) return json({ error: 'unknown network' }, 404);
    const b = await req.json<any>();
    const existing = await env.DB.prepare('SELECT config FROM integrations WHERE network=?').bind(a.id).first<any>();
    // Merge so the UI can toggle `enabled` without re-sending secrets. Only declared fields are kept.
    const prev = existing ? await decryptJson(env.CREDENTIALS_KEY, existing.config) : {};
    const cfg: Record<string, string> = { ...prev };
    for (const [k, v] of Object.entries(b.config ?? {})) if (a.configFields.includes(k) || k === 'api_base' || k === 'token_url') if (v !== '' && v != null) cfg[k] = String(v);
    const configured = a.configFields.filter(f => f !== 'currency').every(f => cfg[f]);
    await env.DB.prepare(`INSERT INTO integrations (network, enabled, config, status) VALUES (?,?,?,?)
      ON CONFLICT(network) DO UPDATE SET enabled=excluded.enabled, config=excluded.config,
      status=CASE WHEN integrations.status IN ('ok','error') AND ? THEN integrations.status ELSE excluded.status END`)
      .bind(a.id, b.enabled ? 1 : 0, await encryptJson(env.CREDENTIALS_KEY, cfg), configured ? 'configured' : 'not_configured', configured ? 1 : 0).run();
    return json({ ok: true, configured });
  }
  if ((m = /^\/api\/integrations\/(\w+)\/import-csv$/.exec(p)) && M === 'POST') {
    const net = m[1]; if (!ADAPTERS.find(x => x.id === net)) return json({ error: 'unknown network' }, 404);
    const started = now();
    try { const rows = parseCsv(await req.text()); await saveRevenue(env, net, rows, 'csv_import');
      await logSync(env, net, 'csv', started, true, rows.length, rows[0]?.date, rows.at(-1)?.date, null); return json({ imported: rows.length }); }
    catch (e: any) { await logSync(env, net, 'csv', started, false, 0, null, null, e.message); return json({ error: e.message }, 400); }
  }
  if ((m = /^\/api\/integrations\/(\w+)\/sync$/.exec(p)) && M === 'POST') {
    const b = await req.json<any>().catch(() => ({}));
    const r = await syncNetwork(env, m[1], b.start, b.end); return json(r, 'error' in r ? 502 : 200);
  }
  if ((m = /^\/api\/integrations\/(\w+)\/history$/.exec(p)))
    return json((await env.DB.prepare('SELECT * FROM integration_syncs WHERE network=? ORDER BY id DESC LIMIT 50').bind(m[1]).all()).results);
  if (p === '/api/runners') {
    const rows = (await env.DB.prepare(`SELECT *, (strftime('%s','now') - strftime('%s', last_seen)) AS seconds_since FROM runners ORDER BY region, kind`).all<any>()).results;
    const runners = rows.map(r => ({ ...r, online: r.seconds_since < 120 }));
    const byRegion: Record<string, any> = {};
    for (const r of runners) { const g = (byRegion[r.region] ??= { region: r.region, total: 0, online: 0, kinds: {} });
      g.total++; if (r.online) g.online++; g.kinds[r.kind] = (g.kinds[r.kind] || 0) + 1; }
    return json({ runners, regions: Object.values(byRegion) });
  }
  if ((m = /^\/api\/reconciliation\/receipt\/(\w+)\/(\d{4}-\d{2}-\d{2})$/.exec(p)) && M === 'GET') {
    const result = await reconcile(env, { network: m[1], days: 180 });
    const row = result.rows.find(x => x.date === m![2]);
    if (!row?.evidence_receipt) return json({ error: 'evidence receipt not found' }, 404);
    const filename = `chase-receipt-${m[1]}-${m[2]}.json`;
    return new Response(JSON.stringify(row.evidence_receipt, null, 2), { headers: {
      'content-type': 'application/json; charset=utf-8',
      'content-disposition': `attachment; filename="${filename}"`,
      'cache-control': 'no-store',
    } });
  }
  if (p === '/api/reconciliation/report' && M === 'GET') {
    const u = new URL(req.url);
    const result = await reconcile(env, { network: u.searchParams.get('network') ?? undefined, days: +(u.searchParams.get('days') ?? 60) });
    const htmlEntities: Record<string, string> = { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' };
    const escHtml = (v: unknown) => String(v ?? '').replace(/[&<>"']/g, ch => htmlEntities[ch] ?? ch);
    const money = (v: number | null) => v == null ? 'Not measurable' : 'US
  if (p === '/api/firstparty' && M === 'GET') return json((await env.DB.prepare('SELECT * FROM first_party_analytics ORDER BY date DESC LIMIT 400').all()).results);
  if ((m = /^\/api\/firstparty\/(\w+)\/import-csv$/.exec(p)) && M === 'POST') {
    const net = m[1];
    try { const rows = parseFirstPartyCsv(await req.text());
      if (rows.length) await env.DB.batch(rows.map(r => env.DB.prepare('INSERT OR REPLACE INTO first_party_analytics (network,date,sessions,ad_requests,clicks,source,imported_at,impressions) VALUES (?,?,?,?,?,?,?,?)')
        .bind(net, r.date, r.sessions, r.ad_requests, r.clicks, 'csv_import', now(), r.impressions)));
      return json({ imported: rows.length }); }
    catch (e: any) { return json({ error: e.message }, 400); }
  }
  if (p === '/api/revenue') return json((await env.DB.prepare('SELECT * FROM revenue_reports ORDER BY date DESC LIMIT 400').all()).results);
  if (p === '/api/costs') {
    const daily = await env.DB.prepare(`SELECT date, SUM(amount_usd) usd FROM costs GROUP BY date ORDER BY date DESC LIMIT 60`).all();
    const per1k = await env.DB.prepare(`SELECT c.mode, SUM(r.cost_usd) usd, SUM(r.visits) visits FROM runs r JOIN campaigns c ON c.id=r.campaign_id WHERE r.visits>0 GROUP BY c.mode`).all<any>();
    return json({ budget: await budgetState(env), daily: daily.results,
      cost_per_1k: per1k.results.map(r => ({ mode: r.mode, visits: r.visits, usd: r.usd, per_1k_usd: r.visits ? +(r.usd / r.visits * 1000).toFixed(5) : null })) });
  }
  if (p === '/api/settings' && M === 'GET') return json(await settings(env));
  if (p === '/api/settings' && M === 'PUT') {
    const b = await req.json<Record<string, string>>();
    const current = await settings(env);
    const injectorEnabled = String(b.fingerprint_injector_enabled ?? current.fingerprint_injector_enabled);
    const uniqueEnabled = String(b.unique_fingerprint_per_visit ?? current.unique_fingerprint_per_visit);
    if (uniqueEnabled === '1' && injectorEnabled !== '1')
      return json({ error: 'Unique fingerprint per visit requires Fingerprint Injector to be ON.' }, 400);
    const allowed = ['daily_budget_usd', 'monthly_budget_usd', 'max_vus', 'max_visits_per_run', 'max_checks_per_tick', 'check_retention_days', 'default_check_interval_minutes', 'probe_interval_minutes', 'daily_visit_global_cap', 'ramp_up_hours', 'max_concurrent_runs', 'worker_concurrency', 'fingerprint_injector_enabled', 'unique_fingerprint_per_visit'];
    await env.DB.batch(Object.entries(b).filter(([k]) => allowed.includes(k)).map(([k, v]) => env.DB.prepare('INSERT OR REPLACE INTO settings VALUES (?,?)').bind(k, String(+v))));
    return json(await settings(env));
  }
  return json({ error: 'not found' }, 404);
}

async function saveRevenue(env: Env, network: string, rows: { date: string; impressions: number; clicks: number; revenue_usd: number; currency?: string }[], source: string) {
  if (!rows.length) return;
  await env.DB.batch(rows.map(r => env.DB.prepare(`INSERT OR REPLACE INTO revenue_reports (network,date,impressions,clicks,revenue_usd,source,imported_at,currency) VALUES (?,?,?,?,?,?,?,?)`)
    .bind(network, r.date, r.impressions, r.clicks, r.revenue_usd, source, now(), r.currency ?? 'USD')));
}
async function logSync(env: Env, network: string, kind: string, started: string, ok: boolean, rows: number, s: string | null | undefined, e: string | null | undefined, error: string | null) {
  const t = now();
  await env.DB.batch([
    env.DB.prepare('INSERT INTO integration_syncs (network,started_at,finished_at,kind,ok,rows,range_start,range_end,error) VALUES (?,?,?,?,?,?,?,?,?)')
      .bind(network, started, t, kind, ok ? 1 : 0, rows, s ?? null, e ?? null, error),
    env.DB.prepare(`INSERT INTO integrations (network, enabled, config, status, last_sync_at, last_success_at, last_error) VALUES (?,0,'{}',?,?,?,?)
      ON CONFLICT(network) DO UPDATE SET status=excluded.status, last_sync_at=excluded.last_sync_at,
      last_success_at=COALESCE(excluded.last_success_at, integrations.last_success_at), last_error=excluded.last_error`)
      .bind(network, ok ? 'ok' : 'error', t, ok ? t : null, error),
  ]);
}
async function syncNetwork(env: Env, network: string, start?: string, end?: string): Promise<{ imported: number } | { error: string }> {
  const a = ADAPTERS.find(x => x.id === network); if (!a?.fetchDaily) return { error: `${network} has no API adapter; use CSV import` };
  const row = await env.DB.prepare('SELECT config, enabled FROM integrations WHERE network=?').bind(network).first<any>();
  if (!row?.enabled) return { error: 'integration not enabled' };
  end ??= today(); start ??= new Date(Date.now() - 7 * 864e5).toISOString().slice(0, 10);
  const started = now();
  try {
    const rows = await a.fetchDaily(await decryptJson(env.CREDENTIALS_KEY, row.config), start, end);
    await saveRevenue(env, network, rows, `${network}_api`);
    await logSync(env, network, 'api', started, true, rows.length, start, end, null);
    return { imported: rows.length };
  } catch (err: any) {
    const msg = String(err?.message ?? err).slice(0, 500);
    await logSync(env, network, 'api', started, false, 0, start, end, msg);
    return { error: msg };
  }
}

async function collector(req: Request, env: Env, url: URL) {
  const cors = { 'access-control-allow-origin': '*', 'access-control-allow-headers': 'content-type' };
  if (req.method === 'OPTIONS') return new Response(null, { headers: cors });
  const b = await req.json<any>().catch(() => null);
  if (!b?.run || !b?.k || !['impression', 'click'].includes(b.type)) return json({ error: 'bad event' }, 400, cors);
  const run = await env.DB.prepare(`SELECT ingest_key, status FROM runs WHERE id=?`).bind(b.run).first<any>();
  if (!run || !safeEq(run.ingest_key, String(b.k))) return json({ error: 'bad key' }, 403, cors);
  const ua = req.headers.get('user-agent') ?? '';
  const ivt = await classify(env, { ua, webdriver: !!b.webdriver, session_id: String(b.session ?? '') });
  await env.DB.prepare(`INSERT INTO synthetic_events (run_id,type,placement,session_id,ts,ua,webdriver,ivt_label,ivt_reasons) VALUES (?,?,?,?,?,?,?,?,?)`)
    .bind(b.run, b.type, String(b.placement ?? ''), String(b.session ?? ''), now(), ua.slice(0, 200), b.webdriver ? 1 : 0, ivt.label, ivt.reasons.join(',')).run();
  return json({ ok: true, synthetic: true, ivt: ivt.label }, 200, cors);
}

export default {
  async fetch(req: Request, env: Env): Promise<Response> {
    const url = new URL(req.url);
    try {
      if (url.pathname.startsWith('/api/')) return await api(req, env, url);
      if (url.pathname === '/e/event') return await collector(req, env, url);
      return env.ASSETS.fetch(req);
    } catch (e: any) { return json({ error: String(e?.message ?? e) }, 500); }
  },
  async queue(batch: MessageBatch<any>, env: Env) {
    for (const msg of batch.messages) {
      if (msg.body.kind === 'smartlink') { try { await checkLink(env, msg.body.linkId); msg.ack(); } catch { msg.retry({ delaySeconds: 60 }); } continue; }
      await coord(env).fetch('https://do/enqueue', { method: 'POST', body: JSON.stringify(msg.body) });
      msg.ack();
    }
  },
  async scheduled(_c: ScheduledController, env: Env) {
    // 1) schedule due campaigns; 2) expire stale leases; 3) daily revenue sync for enabled API adapters.
    const due = await env.DB.prepare(`SELECT id FROM campaigns WHERE enabled=1 AND interval_minutes IS NOT NULL AND
      (last_scheduled_at IS NULL OR datetime(last_scheduled_at, '+' || interval_minutes || ' minutes') <= datetime('now'))`).all<{ id: string }>();
    for (const c of due.results) {
      await createRun(env, c.id, 'schedule');
      await env.DB.prepare('UPDATE campaigns SET last_scheduled_at=? WHERE id=?').bind(now().replace('T', ' ').slice(0, 19), c.id).run();
    }
    await env.DB.prepare(`UPDATE runs SET status='failed', stop_reason='runner lease expired', finished_at=? WHERE status IN ('leased','running')
      AND started_at < ?`).bind(now(), new Date(Date.now() - 3 * 3600e3).toISOString()).run();
    await scheduleDue(env);
    if (new Date().getUTCHours() === 2 && new Date().getUTCMinutes() < 5) {
      const days = +((await settings(env)).check_retention_days) || 90;
      const cutoff = new Date(Date.now() - days * 86400e3).toISOString();
      await env.DB.prepare('DELETE FROM smartlink_hops WHERE check_id IN (SELECT id FROM smartlink_checks WHERE ts < ?)').bind(cutoff).run();
      await env.DB.prepare('DELETE FROM smartlink_checks WHERE ts < ?').bind(cutoff).run();
    }
    if (new Date().getUTCHours() === 4 && new Date().getUTCMinutes() < 5) await reportingDiscrepancies(env);
    if (new Date().getUTCHours() === 3 && new Date().getUTCMinutes() < 5)
      for (const a of (await env.DB.prepare('SELECT network FROM integrations WHERE enabled=1').all<any>()).results)
        await syncNetwork(env, a.network).catch(() => {});
  },
};
 + Number(v).toFixed(2);
    const rowsHtml = result.rows.map((row: any) => '<tr><td>' + escHtml(row.date) + '</td><td>' + escHtml(row.network) +
      '</td><td>' + escHtml(row.status.replace(/_/g, ' ')) + '</td><td>' + escHtml(row.reported?.impressions ?? '—') +
      '</td><td>' + escHtml(row.first_party?.impressions ?? '—') + '</td><td>' + escHtml(row.missing_impressions ?? '—') +
      '</td><td>' + escHtml(row.observed_ecpm_usd == null ? '—' : 'US
  if (p === '/api/firstparty' && M === 'GET') return json((await env.DB.prepare('SELECT * FROM first_party_analytics ORDER BY date DESC LIMIT 400').all()).results);
  if ((m = /^\/api\/firstparty\/(\w+)\/import-csv$/.exec(p)) && M === 'POST') {
    const net = m[1];
    try { const rows = parseFirstPartyCsv(await req.text());
      if (rows.length) await env.DB.batch(rows.map(r => env.DB.prepare('INSERT OR REPLACE INTO first_party_analytics (network,date,sessions,ad_requests,clicks,source,imported_at,impressions) VALUES (?,?,?,?,?,?,?,?)')
        .bind(net, r.date, r.sessions, r.ad_requests, r.clicks, 'csv_import', now(), r.impressions)));
      return json({ imported: rows.length }); }
    catch (e: any) { return json({ error: e.message }, 400); }
  }
  if (p === '/api/revenue') return json((await env.DB.prepare('SELECT * FROM revenue_reports ORDER BY date DESC LIMIT 400').all()).results);
  if (p === '/api/costs') {
    const daily = await env.DB.prepare(`SELECT date, SUM(amount_usd) usd FROM costs GROUP BY date ORDER BY date DESC LIMIT 60`).all();
    const per1k = await env.DB.prepare(`SELECT c.mode, SUM(r.cost_usd) usd, SUM(r.visits) visits FROM runs r JOIN campaigns c ON c.id=r.campaign_id WHERE r.visits>0 GROUP BY c.mode`).all<any>();
    return json({ budget: await budgetState(env), daily: daily.results,
      cost_per_1k: per1k.results.map(r => ({ mode: r.mode, visits: r.visits, usd: r.usd, per_1k_usd: r.visits ? +(r.usd / r.visits * 1000).toFixed(5) : null })) });
  }
  if (p === '/api/settings' && M === 'GET') return json(await settings(env));
  if (p === '/api/settings' && M === 'PUT') {
    const b = await req.json<Record<string, string>>();
    const current = await settings(env);
    const injectorEnabled = String(b.fingerprint_injector_enabled ?? current.fingerprint_injector_enabled);
    const uniqueEnabled = String(b.unique_fingerprint_per_visit ?? current.unique_fingerprint_per_visit);
    if (uniqueEnabled === '1' && injectorEnabled !== '1')
      return json({ error: 'Unique fingerprint per visit requires Fingerprint Injector to be ON.' }, 400);
    const allowed = ['daily_budget_usd', 'monthly_budget_usd', 'max_vus', 'max_visits_per_run', 'max_checks_per_tick', 'check_retention_days', 'default_check_interval_minutes', 'probe_interval_minutes', 'daily_visit_global_cap', 'ramp_up_hours', 'max_concurrent_runs', 'worker_concurrency', 'fingerprint_injector_enabled', 'unique_fingerprint_per_visit'];
    await env.DB.batch(Object.entries(b).filter(([k]) => allowed.includes(k)).map(([k, v]) => env.DB.prepare('INSERT OR REPLACE INTO settings VALUES (?,?)').bind(k, String(+v))));
    return json(await settings(env));
  }
  return json({ error: 'not found' }, 404);
}

async function saveRevenue(env: Env, network: string, rows: { date: string; impressions: number; clicks: number; revenue_usd: number; currency?: string }[], source: string) {
  if (!rows.length) return;
  await env.DB.batch(rows.map(r => env.DB.prepare(`INSERT OR REPLACE INTO revenue_reports (network,date,impressions,clicks,revenue_usd,source,imported_at,currency) VALUES (?,?,?,?,?,?,?,?)`)
    .bind(network, r.date, r.impressions, r.clicks, r.revenue_usd, source, now(), r.currency ?? 'USD')));
}
async function logSync(env: Env, network: string, kind: string, started: string, ok: boolean, rows: number, s: string | null | undefined, e: string | null | undefined, error: string | null) {
  const t = now();
  await env.DB.batch([
    env.DB.prepare('INSERT INTO integration_syncs (network,started_at,finished_at,kind,ok,rows,range_start,range_end,error) VALUES (?,?,?,?,?,?,?,?,?)')
      .bind(network, started, t, kind, ok ? 1 : 0, rows, s ?? null, e ?? null, error),
    env.DB.prepare(`INSERT INTO integrations (network, enabled, config, status, last_sync_at, last_success_at, last_error) VALUES (?,0,'{}',?,?,?,?)
      ON CONFLICT(network) DO UPDATE SET status=excluded.status, last_sync_at=excluded.last_sync_at,
      last_success_at=COALESCE(excluded.last_success_at, integrations.last_success_at), last_error=excluded.last_error`)
      .bind(network, ok ? 'ok' : 'error', t, ok ? t : null, error),
  ]);
}
async function syncNetwork(env: Env, network: string, start?: string, end?: string): Promise<{ imported: number } | { error: string }> {
  const a = ADAPTERS.find(x => x.id === network); if (!a?.fetchDaily) return { error: `${network} has no API adapter; use CSV import` };
  const row = await env.DB.prepare('SELECT config, enabled FROM integrations WHERE network=?').bind(network).first<any>();
  if (!row?.enabled) return { error: 'integration not enabled' };
  end ??= today(); start ??= new Date(Date.now() - 7 * 864e5).toISOString().slice(0, 10);
  const started = now();
  try {
    const rows = await a.fetchDaily(await decryptJson(env.CREDENTIALS_KEY, row.config), start, end);
    await saveRevenue(env, network, rows, `${network}_api`);
    await logSync(env, network, 'api', started, true, rows.length, start, end, null);
    return { imported: rows.length };
  } catch (err: any) {
    const msg = String(err?.message ?? err).slice(0, 500);
    await logSync(env, network, 'api', started, false, 0, start, end, msg);
    return { error: msg };
  }
}

async function collector(req: Request, env: Env, url: URL) {
  const cors = { 'access-control-allow-origin': '*', 'access-control-allow-headers': 'content-type' };
  if (req.method === 'OPTIONS') return new Response(null, { headers: cors });
  const b = await req.json<any>().catch(() => null);
  if (!b?.run || !b?.k || !['impression', 'click'].includes(b.type)) return json({ error: 'bad event' }, 400, cors);
  const run = await env.DB.prepare(`SELECT ingest_key, status FROM runs WHERE id=?`).bind(b.run).first<any>();
  if (!run || !safeEq(run.ingest_key, String(b.k))) return json({ error: 'bad key' }, 403, cors);
  const ua = req.headers.get('user-agent') ?? '';
  const ivt = await classify(env, { ua, webdriver: !!b.webdriver, session_id: String(b.session ?? '') });
  await env.DB.prepare(`INSERT INTO synthetic_events (run_id,type,placement,session_id,ts,ua,webdriver,ivt_label,ivt_reasons) VALUES (?,?,?,?,?,?,?,?,?)`)
    .bind(b.run, b.type, String(b.placement ?? ''), String(b.session ?? ''), now(), ua.slice(0, 200), b.webdriver ? 1 : 0, ivt.label, ivt.reasons.join(',')).run();
  return json({ ok: true, synthetic: true, ivt: ivt.label }, 200, cors);
}

export default {
  async fetch(req: Request, env: Env): Promise<Response> {
    const url = new URL(req.url);
    try {
      if (url.pathname.startsWith('/api/')) return await api(req, env, url);
      if (url.pathname === '/e/event') return await collector(req, env, url);
      return env.ASSETS.fetch(req);
    } catch (e: any) { return json({ error: String(e?.message ?? e) }, 500); }
  },
  async queue(batch: MessageBatch<any>, env: Env) {
    for (const msg of batch.messages) {
      if (msg.body.kind === 'smartlink') { try { await checkLink(env, msg.body.linkId); msg.ack(); } catch { msg.retry({ delaySeconds: 60 }); } continue; }
      await coord(env).fetch('https://do/enqueue', { method: 'POST', body: JSON.stringify(msg.body) });
      msg.ack();
    }
  },
  async scheduled(_c: ScheduledController, env: Env) {
    // 1) schedule due campaigns; 2) expire stale leases; 3) daily revenue sync for enabled API adapters.
    const due = await env.DB.prepare(`SELECT id FROM campaigns WHERE enabled=1 AND interval_minutes IS NOT NULL AND
      (last_scheduled_at IS NULL OR datetime(last_scheduled_at, '+' || interval_minutes || ' minutes') <= datetime('now'))`).all<{ id: string }>();
    for (const c of due.results) {
      await createRun(env, c.id, 'schedule');
      await env.DB.prepare('UPDATE campaigns SET last_scheduled_at=? WHERE id=?').bind(now().replace('T', ' ').slice(0, 19), c.id).run();
    }
    await env.DB.prepare(`UPDATE runs SET status='failed', stop_reason='runner lease expired', finished_at=? WHERE status IN ('leased','running')
      AND started_at < ?`).bind(now(), new Date(Date.now() - 3 * 3600e3).toISOString()).run();
    await scheduleDue(env);
    if (new Date().getUTCHours() === 2 && new Date().getUTCMinutes() < 5) {
      const days = +((await settings(env)).check_retention_days) || 90;
      const cutoff = new Date(Date.now() - days * 86400e3).toISOString();
      await env.DB.prepare('DELETE FROM smartlink_hops WHERE check_id IN (SELECT id FROM smartlink_checks WHERE ts < ?)').bind(cutoff).run();
      await env.DB.prepare('DELETE FROM smartlink_checks WHERE ts < ?').bind(cutoff).run();
    }
    if (new Date().getUTCHours() === 4 && new Date().getUTCMinutes() < 5) await reportingDiscrepancies(env);
    if (new Date().getUTCHours() === 3 && new Date().getUTCMinutes() < 5)
      for (const a of (await env.DB.prepare('SELECT network FROM integrations WHERE enabled=1').all<any>()).results)
        await syncNetwork(env, a.network).catch(() => {});
  },
};
 + row.observed_ecpm_usd.toFixed(4)) +
      '</td><td>' + escHtml(money(row.estimated_revenue_exposure_usd)) + '</td><td>' +
      (row.evidence_receipt ? '<a href="/api/reconciliation/receipt/' + encodeURIComponent(row.network) + '/' + encodeURIComponent(row.date) + '">JSON receipt</a>' : 'Insufficient evidence') + '</td></tr>').join('');
    const exposure = result.financial_evidence.estimated_revenue_exposure_usd;
    const html = '<!doctype html><html lang="en"><meta charset="utf-8"><meta name="viewport" content="width=device-width"><title>Chase Financial Impact Assessment</title>' +
      '<style>body{font:15px system-ui,sans-serif;color:#182230;margin:36px;line-height:1.5}h1,h2{margin-bottom:8px}.muted{color:#586579}.metric{font-size:32px;font-weight:700}table{width:100%;border-collapse:collapse;margin-top:20px;font-size:13px}th,td{border-bottom:1px solid #d9e0e8;padding:9px;text-align:left}th{background:#f2f5f8}section{margin:24px 0}.warning{border-left:4px solid #c58b22;padding:12px;background:#fff8e8}@media print{body{margin:12mm}a{color:#000;text-decoration:none}}</style>' +
      '<body><h1>Business Financial Impact Assessment</h1><p class="muted">Generated ' + escHtml(new Date().toISOString()) + ' · Evidence window ' + result.window_days + ' days from ' + escHtml(result.since) + '</p>' +
      '<section><h2>Indicative revenue exposure</h2><div class="metric">' + escHtml(money(exposure)) + '</div><p>' +
      escHtml(result.financial_evidence.label) + ' · ' + result.financial_evidence.days_with_estimate + ' days with comparable evidence.</p></section>' +
      '<section class="warning"><b>Important limitation</b><p>This is an investigative estimate, not confirmed lost revenue, a debt, proof of provider underpayment, or a promise of recoverability. It is calculated only where publisher-measured impressions, provider-reported impressions and same-day USD provider revenue are comparable. Ad requests, sessions and synthetic test traffic are not used as impression substitutes.</p>' +
      '<p>Validate eligibility, fill, invalid-traffic adjustments, reporting windows, timezone and contractual counting definitions before making a commercial claim.</p></section>' +
      '<section><h2>Daily reconciliation evidence</h2><table><thead><tr><th>Date</th><th>Network</th><th>Finding</th><th>Provider imps</th><th>Publisher imps</th><th>Missing imps</th><th>Observed eCPM</th><th>Exposure</th><th>Receipt</th></tr></thead><tbody>' +
      (rowsHtml || '<tr><td colspan="9">No reconciliation records in this period.</td></tr>') + '</tbody></table></section>' +
      '<section><h2>Method</h2><p>' + escHtml(result.financial_evidence.formula) + '</p><p class="muted">Every estimate links to a JSON evidence receipt containing the underlying source labels, counts, calculation and limitations. Figures are shown in USD only where the source revenue is explicitly denominated in USD.</p></section>' +
      '<p class="muted">Chase · Evidence-led systems assessment · This report does not constitute an audit opinion or a guarantee of recoverable revenue.</p></body></html>';
    return new Response(html, { headers: { 'content-type': 'text/html; charset=utf-8',
      'content-disposition': 'attachment; filename="chase-financial-impact-report.html"', 'cache-control': 'no-store' } });
  }
  if (p === '/api/reconciliation') { const u = new URL(req.url); return json(await reconcile(env, { network: u.searchParams.get('network') ?? undefined, days: +(u.searchParams.get('days') ?? 30) })); }
  if (p === '/api/firstparty' && M === 'GET') return json((await env.DB.prepare('SELECT * FROM first_party_analytics ORDER BY date DESC LIMIT 400').all()).results);
  if ((m = /^\/api\/firstparty\/(\w+)\/import-csv$/.exec(p)) && M === 'POST') {
    const net = m[1];
    try { const rows = parseFirstPartyCsv(await req.text());
      if (rows.length) await env.DB.batch(rows.map(r => env.DB.prepare('INSERT OR REPLACE INTO first_party_analytics (network,date,sessions,ad_requests,clicks,source,imported_at,impressions) VALUES (?,?,?,?,?,?,?,?)')
        .bind(net, r.date, r.sessions, r.ad_requests, r.clicks, 'csv_import', now(), r.impressions)));
      return json({ imported: rows.length }); }
    catch (e: any) { return json({ error: e.message }, 400); }
  }
  if (p === '/api/revenue') return json((await env.DB.prepare('SELECT * FROM revenue_reports ORDER BY date DESC LIMIT 400').all()).results);
  if (p === '/api/costs') {
    const daily = await env.DB.prepare(`SELECT date, SUM(amount_usd) usd FROM costs GROUP BY date ORDER BY date DESC LIMIT 60`).all();
    const per1k = await env.DB.prepare(`SELECT c.mode, SUM(r.cost_usd) usd, SUM(r.visits) visits FROM runs r JOIN campaigns c ON c.id=r.campaign_id WHERE r.visits>0 GROUP BY c.mode`).all<any>();
    return json({ budget: await budgetState(env), daily: daily.results,
      cost_per_1k: per1k.results.map(r => ({ mode: r.mode, visits: r.visits, usd: r.usd, per_1k_usd: r.visits ? +(r.usd / r.visits * 1000).toFixed(5) : null })) });
  }
  if (p === '/api/settings' && M === 'GET') return json(await settings(env));
  if (p === '/api/settings' && M === 'PUT') {
    const b = await req.json<Record<string, string>>();
    const current = await settings(env);
    const injectorEnabled = String(b.fingerprint_injector_enabled ?? current.fingerprint_injector_enabled);
    const uniqueEnabled = String(b.unique_fingerprint_per_visit ?? current.unique_fingerprint_per_visit);
    if (uniqueEnabled === '1' && injectorEnabled !== '1')
      return json({ error: 'Unique fingerprint per visit requires Fingerprint Injector to be ON.' }, 400);
    const allowed = ['daily_budget_usd', 'monthly_budget_usd', 'max_vus', 'max_visits_per_run', 'max_checks_per_tick', 'check_retention_days', 'default_check_interval_minutes', 'probe_interval_minutes', 'daily_visit_global_cap', 'ramp_up_hours', 'max_concurrent_runs', 'worker_concurrency', 'fingerprint_injector_enabled', 'unique_fingerprint_per_visit'];
    await env.DB.batch(Object.entries(b).filter(([k]) => allowed.includes(k)).map(([k, v]) => env.DB.prepare('INSERT OR REPLACE INTO settings VALUES (?,?)').bind(k, String(+v))));
    return json(await settings(env));
  }
  return json({ error: 'not found' }, 404);
}

async function saveRevenue(env: Env, network: string, rows: { date: string; impressions: number; clicks: number; revenue_usd: number; currency?: string }[], source: string) {
  if (!rows.length) return;
  await env.DB.batch(rows.map(r => env.DB.prepare(`INSERT OR REPLACE INTO revenue_reports (network,date,impressions,clicks,revenue_usd,source,imported_at,currency) VALUES (?,?,?,?,?,?,?,?)`)
    .bind(network, r.date, r.impressions, r.clicks, r.revenue_usd, source, now(), r.currency ?? 'USD')));
}
async function logSync(env: Env, network: string, kind: string, started: string, ok: boolean, rows: number, s: string | null | undefined, e: string | null | undefined, error: string | null) {
  const t = now();
  await env.DB.batch([
    env.DB.prepare('INSERT INTO integration_syncs (network,started_at,finished_at,kind,ok,rows,range_start,range_end,error) VALUES (?,?,?,?,?,?,?,?,?)')
      .bind(network, started, t, kind, ok ? 1 : 0, rows, s ?? null, e ?? null, error),
    env.DB.prepare(`INSERT INTO integrations (network, enabled, config, status, last_sync_at, last_success_at, last_error) VALUES (?,0,'{}',?,?,?,?)
      ON CONFLICT(network) DO UPDATE SET status=excluded.status, last_sync_at=excluded.last_sync_at,
      last_success_at=COALESCE(excluded.last_success_at, integrations.last_success_at), last_error=excluded.last_error`)
      .bind(network, ok ? 'ok' : 'error', t, ok ? t : null, error),
  ]);
}
async function syncNetwork(env: Env, network: string, start?: string, end?: string): Promise<{ imported: number } | { error: string }> {
  const a = ADAPTERS.find(x => x.id === network); if (!a?.fetchDaily) return { error: `${network} has no API adapter; use CSV import` };
  const row = await env.DB.prepare('SELECT config, enabled FROM integrations WHERE network=?').bind(network).first<any>();
  if (!row?.enabled) return { error: 'integration not enabled' };
  end ??= today(); start ??= new Date(Date.now() - 7 * 864e5).toISOString().slice(0, 10);
  const started = now();
  try {
    const rows = await a.fetchDaily(await decryptJson(env.CREDENTIALS_KEY, row.config), start, end);
    await saveRevenue(env, network, rows, `${network}_api`);
    await logSync(env, network, 'api', started, true, rows.length, start, end, null);
    return { imported: rows.length };
  } catch (err: any) {
    const msg = String(err?.message ?? err).slice(0, 500);
    await logSync(env, network, 'api', started, false, 0, start, end, msg);
    return { error: msg };
  }
}

async function collector(req: Request, env: Env, url: URL) {
  const cors = { 'access-control-allow-origin': '*', 'access-control-allow-headers': 'content-type' };
  if (req.method === 'OPTIONS') return new Response(null, { headers: cors });
  const b = await req.json<any>().catch(() => null);
  if (!b?.run || !b?.k || !['impression', 'click'].includes(b.type)) return json({ error: 'bad event' }, 400, cors);
  const run = await env.DB.prepare(`SELECT ingest_key, status FROM runs WHERE id=?`).bind(b.run).first<any>();
  if (!run || !safeEq(run.ingest_key, String(b.k))) return json({ error: 'bad key' }, 403, cors);
  const ua = req.headers.get('user-agent') ?? '';
  const ivt = await classify(env, { ua, webdriver: !!b.webdriver, session_id: String(b.session ?? '') });
  await env.DB.prepare(`INSERT INTO synthetic_events (run_id,type,placement,session_id,ts,ua,webdriver,ivt_label,ivt_reasons) VALUES (?,?,?,?,?,?,?,?,?)`)
    .bind(b.run, b.type, String(b.placement ?? ''), String(b.session ?? ''), now(), ua.slice(0, 200), b.webdriver ? 1 : 0, ivt.label, ivt.reasons.join(',')).run();
  return json({ ok: true, synthetic: true, ivt: ivt.label }, 200, cors);
}

export default {
  async fetch(req: Request, env: Env): Promise<Response> {
    const url = new URL(req.url);
    try {
      if (url.pathname.startsWith('/api/')) return await api(req, env, url);
      if (url.pathname === '/e/event') return await collector(req, env, url);
      return env.ASSETS.fetch(req);
    } catch (e: any) { return json({ error: String(e?.message ?? e) }, 500); }
  },
  async queue(batch: MessageBatch<any>, env: Env) {
    for (const msg of batch.messages) {
      if (msg.body.kind === 'smartlink') { try { await checkLink(env, msg.body.linkId); msg.ack(); } catch { msg.retry({ delaySeconds: 60 }); } continue; }
      await coord(env).fetch('https://do/enqueue', { method: 'POST', body: JSON.stringify(msg.body) });
      msg.ack();
    }
  },
  async scheduled(_c: ScheduledController, env: Env) {
    // 1) schedule due campaigns; 2) expire stale leases; 3) daily revenue sync for enabled API adapters.
    const due = await env.DB.prepare(`SELECT id FROM campaigns WHERE enabled=1 AND interval_minutes IS NOT NULL AND
      (last_scheduled_at IS NULL OR datetime(last_scheduled_at, '+' || interval_minutes || ' minutes') <= datetime('now'))`).all<{ id: string }>();
    for (const c of due.results) {
      await createRun(env, c.id, 'schedule');
      await env.DB.prepare('UPDATE campaigns SET last_scheduled_at=? WHERE id=?').bind(now().replace('T', ' ').slice(0, 19), c.id).run();
    }
    await env.DB.prepare(`UPDATE runs SET status='failed', stop_reason='runner lease expired', finished_at=? WHERE status IN ('leased','running')
      AND started_at < ?`).bind(now(), new Date(Date.now() - 3 * 3600e3).toISOString()).run();
    await scheduleDue(env);
    if (new Date().getUTCHours() === 2 && new Date().getUTCMinutes() < 5) {
      const days = +((await settings(env)).check_retention_days) || 90;
      const cutoff = new Date(Date.now() - days * 86400e3).toISOString();
      await env.DB.prepare('DELETE FROM smartlink_hops WHERE check_id IN (SELECT id FROM smartlink_checks WHERE ts < ?)').bind(cutoff).run();
      await env.DB.prepare('DELETE FROM smartlink_checks WHERE ts < ?').bind(cutoff).run();
    }
    if (new Date().getUTCHours() === 4 && new Date().getUTCMinutes() < 5) await reportingDiscrepancies(env);
    if (new Date().getUTCHours() === 3 && new Date().getUTCMinutes() < 5)
      for (const a of (await env.DB.prepare('SELECT network FROM integrations WHERE enabled=1').all<any>()).results)
        await syncNetwork(env, a.network).catch(() => {});
  },
};
