import { ADAPTERS, parseCsv } from './adapters/registry';
import { encryptJson, decryptJson } from './secrets';
import { probeRunnerApi, probeAdminApi } from './smartlinks/probes';
import { reconcile, parseFirstPartyCsv } from './reconcile';
import { smartlinkApi, checkLink, scheduleDue, reportingDiscrepancies } from './smartlinks/routes';
export { RunCoordinator } from './coordinator';

export interface Env {
  DB: D1Database; REPORTS: R2Bucket; JOBS: Queue<any>; COORDINATOR: DurableObjectNamespace; ASSETS: Fetcher;
  ADMIN_PASSWORD: string; SESSION_SECRET: string; RUNNER_TOKEN: string; CREDENTIALS_KEY: string; SAFE_BROWSING_API_KEY?: string; SIEMENS_LINK_CHECKER_URL?: string; SIEMENS_LINK_CHECKER_TOKEN?: string;
  RUNNER_COST_PER_HOUR_USD: string; COST_PER_1K_HTTP_VISITS_USD: string; COST_PER_1K_BROWSER_VISITS_USD: string;
}

const json = (d: unknown, status = 200, h: HeadersInit = {}) =>
  new Response(JSON.stringify(d), { status, headers: { 'content-type': 'application/json', ...h } });
const now = () => new Date().toISOString();
const today = () => now().slice(0, 10);
const uid = () => crypto.randomUUID();

// Domain ownership proof is deliberately not required for test campaigns.
// Still reject obvious private/reserved destinations to prevent runner SSRF.
function publicTestUrl(raw: string): URL | null {
  try {
    const u = new URL(raw);
    if (!['https:', 'http:'].includes(u.protocol) || u.username || u.password) return null;
    const h = u.hostname.toLowerCase();
    if (!h || h === 'localhost' || h.endsWith('.localhost') || h.endsWith('.local') ||
        h.endsWith('.internal') || h.endsWith('.test') || h.endsWith('.invalid') || h.endsWith('.example')) return null;
    if (h.includes(':')) return null; // reject IPv6 literals for external runner jobs
    const p = h.split('.');
    if (p.length === 4 && p.every(x => /^\d{1,3}$/.test(x) && +x <= 255)) {
      const [a,b,c,d] = p.map(Number);
      if (a === 0 || a === 10 || a === 127 || a >= 224 ||
          (a === 169 && b === 254) || (a === 172 && b >= 16 && b <= 31) ||
          (a === 192 && (b === 168 || (b === 0 && (c === 0 || c === 2)))) ||
          (a === 100 && b >= 64 && b <= 127) || (a === 198 && (b === 18 || b === 19 || b === 51)) ||
          (a === 203 && b === 0 && c === 113)) return null;
    }
    return u;
  } catch { return null; }
}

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
    max_checks_per_tick: '500', check_retention_days: '90', default_check_interval_minutes: '60', probe_interval_minutes: '1440', smartlink_respect_robots: '0', fingerprint_injector_enabled: '0', unique_fingerprint_per_visit: '0' };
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
    const artifactMatch = /^\/api\/runner\/autonomous-artifact\/([\w-]+)\/([\w.-]+)$/.exec(p);
    if (artifactMatch && M === 'PUT') {
      const [, runId, name] = artifactMatch;
      if (!/^(evidence\.json|final\.png|step-\d+\.png)$/.test(name)) return json({ error: 'invalid artifact name' }, 400);
      const run = await env.DB.prepare('SELECT status FROM autonomous_runs WHERE id=?').bind(runId).first<any>();
      if (!run || !['leased','running'].includes(run.status)) return json({ error: 'run is not accepting artifacts' }, 409);
      const key = `autonomous/${runId}/${name}`;
      await env.REPORTS.put(key, req.body, { httpMetadata: { contentType: req.headers.get('content-type') ?? 'application/octet-stream' } });
      await env.DB.prepare('UPDATE autonomous_runs SET artifact_count=artifact_count+1 WHERE id=?').bind(runId).run();
      return json({ ok: true, key });
    }
    const body = M === 'POST' ? await req.json<any>() : {};
    if (p === '/api/runner/autonomous-lease' && M === 'POST') {
      const runnerId = String(body.runnerId ?? '');
      if (!runnerId) return json({ error: 'runnerId required' }, 400);
      await registerRunner(env, { runnerId, kind: 'autonomous-browser', region: body.region });
      const r = await coord(env).fetch('https://do/autonomous/lease', { method: 'POST', body: JSON.stringify({ runnerId }) });
      const { runId } = await r.json<any>();
      if (!runId) return json({ job: null });
      const run = await env.DB.prepare("SELECT * FROM autonomous_runs WHERE id=? AND status='queued'").bind(runId).first<any>();
      if (!run) return json({ job: null });
      await env.DB.prepare("UPDATE autonomous_runs SET status='leased', runner_id=?, started_at=? WHERE id=? AND status='queued'").bind(runnerId, now(), runId).run();
      return json({ job: { runId, scope: JSON.parse(run.scope_json), journey: JSON.parse(run.journey_json) } });
    }
    if (p === '/api/runner/autonomous-heartbeat' && M === 'POST') {
      const run = await env.DB.prepare('SELECT * FROM autonomous_runs WHERE id=?').bind(body.runId).first<any>();
      if (!run || run.runner_id !== body.runnerId || !['leased','running'].includes(run.status)) return json({ stop: true, reason: 'unknown run or runner lease' });
      const flag = await (await coord(env).fetch(`https://do/autonomous/stopflag?run=${encodeURIComponent(run.id)}`)).json<any>();
      if (flag.stop) return json({ stop: true, reason: flag.reason ?? 'stopped' });
      await env.DB.prepare("UPDATE autonomous_runs SET status='running' WHERE id=?").bind(run.id).run();
      return json({ stop: false });
    }
    if (p === '/api/runner/autonomous-complete' && M === 'POST') {
      const run = await env.DB.prepare('SELECT * FROM autonomous_runs WHERE id=?').bind(body.runId).first<any>();
      if (!run || run.runner_id !== body.runnerId) return json({ error: 'unknown run or runner mismatch' }, 404);
      const allowed = ['passed','failed','verification_required','stopped'];
      if (!allowed.includes(body.status)) return json({ error: 'invalid autonomous result status' }, 400);
      const key = `autonomous/${run.id}/evidence.json`;
      const evidence = body.evidence ?? {};
      await env.REPORTS.put(key, JSON.stringify({ ...evidence, run_id: run.id, control_plane_status: body.status }), { httpMetadata: { contentType: 'application/json' } });
      await env.DB.prepare('UPDATE autonomous_runs SET status=?, finished_at=?, report_key=?, duration_ms=?, stop_reason=? WHERE id=?')
        .bind(body.status, now(), key, body.duration_ms ?? evidence.duration_ms ?? null, body.stop_reason ?? evidence.error ?? null, run.id).run();
      await registerRunner(env, { runnerId: body.runnerId, kind: 'autonomous-browser', jobDone: true });
      return json({ ok: true, report_key: key });
    }
    if (p === '/api/runner/lease') {
      await registerRunner(env, { runnerId: body.runnerId, kind: 'k6', region: body.region });
      if ((await budgetState(env)).exceeded) return json({ job: null, reason: 'budget' });
      const r = await coord(env).fetch('https://do/lease', { method: 'POST', body: JSON.stringify({ runnerId: body.runnerId }) });
      const { runId } = await r.json<any>(); if (!runId) return json({ job: null });
      const run = await env.DB.prepare('SELECT r.id, r.ingest_key, c.* FROM runs r JOIN campaigns c ON c.id=r.campaign_id WHERE r.id=?').bind(runId).first<any>();
      const s = await settings(env);
      await env.DB.prepare(`UPDATE runs SET status='leased', runner_id=?, started_at=? WHERE id=?`).bind(body.runnerId, now(), runId).run();
      return json({ job: { runId, mode: run.mode, target_url: run.target_url, vus: Math.min(run.vus, +s.max_vus), worker_concurrency: +(s.worker_concurrency) || 50,
        duration_s: run.duration_s, visits_target: Math.min(run.visits_target, +s.max_visits_per_run),
        profile: JSON.parse(run.profile), ingest_key: run.ingest_key,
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
      const networkHar = body.network_har ?? null;
      const harKey = networkHar ? `reports/${run.id}.network.har` : null;
      const { network_har: _networkHar, ...summaryBody } = body;
      await env.REPORTS.put(key, JSON.stringify(summaryBody), { httpMetadata: { contentType: 'application/json' } });
      if (harKey) await env.REPORTS.put(harKey, JSON.stringify(networkHar), { httpMetadata: { contentType: 'application/json' } });
      await env.DB.batch([
        env.DB.prepare(`UPDATE runs SET status=?, finished_at=?, visits=?, http_reqs=?, http_failed=?, p95_ms=?, page_ok=?, page_fail=?,
          ad_containers_rendered=?, ad_request_failures=?, lcp_p90_ms=?, cost_usd=?, report_key=?, network_har_key=?, stop_reason=COALESCE(?,stop_reason) WHERE id=?`)
          .bind(body.status, now(), m.visits ?? 0, m.http_reqs ?? 0, m.http_failed ?? 0, m.p95_ms ?? null, m.page_ok ?? 0, m.page_fail ?? 0,
            m.ad_containers_rendered ?? 0, m.ad_request_failures ?? 0, m.lcp_p90_ms ?? null, cost, key, harKey, body.stop_reason ?? null, run.id),
        env.DB.prepare(`INSERT INTO costs (date, run_id, category, amount_usd) VALUES (?,?,?,?)`).bind(today(), run.id, `runner_${run.mode}`, cost),
      ]);
      return json({ ok: true, cost_usd: cost });
    }
    return json({ error: 'not found' }, 404);
  }

  if (!(await isAdmin(req, env))) return json({ error: 'unauthorized' }, 401);

  // ----- admin endpoints -----
  if (p === '/api/admin/requeue' && M === 'POST') {
    const stuck = await env.DB.prepare(`SELECT id FROM runs WHERE status='queued' ORDER BY created_at ASC LIMIT 100`).all<{id:string}>();
    let n = 0;
    for (const row of stuck.results) {
      await coord(env).fetch('https://do/enqueue', { method: 'POST', body: JSON.stringify({ runId: row.id }) });
      n++;
    }
    return json({ requeued: n });
  }
  if (p.startsWith('/api/smartlinks') || p.startsWith('/api/alerts/')) { const r = (await probeAdminApi(req, env, p)) ?? (await smartlinkApi(req, env, p)); if (r) return r; }
  if (p === '/api/autonomous/runs' && M === 'POST') {
    const input = await req.json<any>();
    const scope = input.scope ?? {}, journey = input.journey ?? {};
    const origins = Array.isArray(scope.allowed_origins) ? scope.allowed_origins : [];
    const limits = scope.limits ?? {};
    if (scope.authorised !== true || !scope.expires_at || !Number.isFinite(Date.parse(scope.expires_at)) || Date.parse(scope.expires_at) <= Date.now()) return json({ error: 'operator permission acknowledgement and future expiry are required' }, 400);
    if (!origins.length || origins.length > 20 || new Set(origins).size !== origins.length) return json({ error: 'allowed_origins must contain 1..20 unique exact origins' }, 400);
    for (const raw of origins) {
      let u: URL;
      try { u = new URL(raw); } catch { return json({ error: `invalid origin: ${raw}` }, 400); }
      if (!['https:','http:'].includes(u.protocol) || u.origin !== raw.replace(/\/$/, '') || u.username || u.password ||
          (u.protocol === 'http:' && !['localhost','127.0.0.1','::1'].includes(u.hostname))) return json({ error: `origin must be an exact HTTPS origin (HTTP only localhost): ${raw}` }, 400);
      if (!publicTestUrl(raw)) return json({ error: `origin must be a public hostname; private, local and reserved targets are blocked: ${u.host}` }, 400);
    }
    if (!Number.isInteger(limits.max_steps) || limits.max_steps < 1 || limits.max_steps > 200 ||
        !Number.isInteger(limits.max_runtime_seconds) || limits.max_runtime_seconds < 1 || limits.max_runtime_seconds > 3600 ||
        !Number.isInteger(limits.max_accounts) || limits.max_accounts < 0 || limits.max_accounts > 20) return json({ error: 'invalid run limits' }, 400);
    if (!Array.isArray(journey.steps) || !journey.steps.length || journey.steps.length > limits.max_steps) return json({ error: 'journey steps missing or exceed max_steps' }, 400);
    const actions = new Set(['goto','click','fill','select','check','wait','assertText','assertVisible','screenshot']);
    for (const [i, step] of journey.steps.entries()) {
      if (!actions.has(step.action)) return json({ error: `unsupported journey action at step ${i+1}` }, 400);
      if (step.action === 'goto') {
        try { if (!origins.includes(new URL(step.url).origin)) return json({ error: `step ${i+1} navigates outside allowed origins` }, 400); }
        catch { return json({ error: `invalid URL at step ${i+1}` }, 400); }
      }
      if (['click','fill','select','check','assertText','assertVisible'].includes(step.action) && !step.selector) return json({ error: `selector required at step ${i+1}` }, 400);
    }
    if (journey.create_test_account === true && limits.max_accounts < 1) return json({ error: 'scope does not permit test account creation' }, 400);
    if (journey.verify_email === true && journey.create_test_account !== true) return json({ error: 'verify_email requires an authorised test account' }, 400);
    const id = uid();
    await env.DB.prepare("INSERT INTO autonomous_runs (id,scope_json,journey_json,status,created_at) VALUES (?,?,?,'queued',?)")
      .bind(id, JSON.stringify({ ...scope, allowed_origins: origins }), JSON.stringify(journey), now()).run();
    await coord(env).fetch('https://do/autonomous/enqueue', { method: 'POST', body: JSON.stringify({ runId: id }) });
    return json({ id, status: 'queued', mode: 'autonomous_authorised' }, 201);
  }
  if (p === '/api/autonomous/runs' && M === 'GET') {
    return json((await env.DB.prepare('SELECT id,status,runner_id,created_at,started_at,finished_at,stop_reason,duration_ms,artifact_count FROM autonomous_runs ORDER BY created_at DESC LIMIT 200').all()).results);
  }
  let autonomousMatch: RegExpExecArray | null;
  if ((autonomousMatch = /^\/api\/autonomous\/runs\/([\w-]+)\/artifacts\/(evidence\.json|final\.png|step-\d+\.png)$/.exec(p)) && M === 'GET') {
    const obj = await env.REPORTS.get(`autonomous/${autonomousMatch[1]}/${autonomousMatch[2]}`);
    return obj ? new Response(obj.body, { headers: { 'content-type': autonomousMatch[2].endsWith('.png') ? 'image/png' : 'application/json', 'cache-control': 'private, max-age=60' } }) : json({ error: 'artifact not found' }, 404);
  }
  if ((autonomousMatch = /^\/api\/autonomous\/runs\/([\w-]+)\/report$/.exec(p)) && M === 'GET') {
    const run = await env.DB.prepare('SELECT report_key FROM autonomous_runs WHERE id=?').bind(autonomousMatch[1]).first<any>();
    if (!run?.report_key) return json({ error: 'report not available' }, 404);
    const obj = await env.REPORTS.get(run.report_key);
    return obj ? new Response(obj.body, { headers: { 'content-type': 'application/json' } }) : json({ error: 'report missing' }, 404);
  }
  if ((autonomousMatch = /^\/api\/autonomous\/runs\/([\w-]+)\/stop$/.exec(p)) && M === 'POST') {
    await coord(env).fetch('https://do/autonomous/stop', { method: 'POST', body: JSON.stringify({ runId: autonomousMatch[1], reason: 'stopped by operator' }) });
    await env.DB.prepare("UPDATE autonomous_runs SET status='stopped',stop_reason='stopped by operator',finished_at=? WHERE id=? AND status='queued'").bind(now(), autonomousMatch[1]).run();
    return json({ ok: true });
  }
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
    const u = publicTestUrl(String(c.target_url ?? '')); if (!u) return json({ error: 'target must be a public HTTP(S) URL; private, local and reserved targets are blocked' }, 400);
    const vus = Number(c.vus), visits = Number(c.visits_target), duration = Number(c.duration_s);
    if (!Number.isInteger(vus) || vus < 1 || vus > 10 || !Number.isInteger(visits) || visits < 1 || visits > 500 ||
        !Number.isInteger(duration) || duration < 1 || duration > 300) return json({ error: 'public unverified tests are capped at 10 VUs, 500 visits per run and 300 seconds' }, 400);
    await env.DB.prepare(`INSERT INTO campaigns (id,name,target_url,mode,vus,duration_s,visits_target,daily_visit_cap,interval_minutes,profile,enabled,created_at)
      VALUES (?,?,?,?,?,?,?,?,?,?,1,?)`).bind(id, c.name, u.toString(), c.mode, vus, duration, visits, Math.min(500, +(c.daily_visit_cap ?? 500)),
      c.interval_minutes != null && c.interval_minutes !== '' ? +c.interval_minutes : 10, JSON.stringify(c.profile ?? {}), now()).run();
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
  if ((m = /^\/api\/runs\/([\w-]+)\/network-har$/.exec(p))) {
    const run = await env.DB.prepare('SELECT network_har_key FROM runs WHERE id=?').bind(m[1]).first<any>();
    if (!run?.network_har_key) return json({ error: 'network HAR not available; enable ADTEST_K6_MITM on the runner' }, 404);
    const o = await env.REPORTS.get(run.network_har_key);
    return o ? new Response(o.body, { headers: { 'content-type': 'application/json', 'content-disposition': `attachment; filename=\"k6-${m[1]}.har\"` } }) : json({ error: 'network HAR missing' }, 404);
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
  if (p === '/api/reconciliation') { const u = new URL(req.url); return json(await reconcile(env, { network: u.searchParams.get('network') ?? undefined, days: +(u.searchParams.get('days') ?? 30) })); }
  if (p === '/api/firstparty' && M === 'GET') return json((await env.DB.prepare('SELECT * FROM first_party_analytics ORDER BY date DESC LIMIT 400').all()).results);
  if ((m = /^\/api\/firstparty\/(\w+)\/import-csv$/.exec(p)) && M === 'POST') {
    const net = m[1];
    try { const rows = parseFirstPartyCsv(await req.text());
      if (rows.length) await env.DB.batch(rows.map(r => env.DB.prepare('INSERT OR REPLACE INTO first_party_analytics (network,date,sessions,ad_requests,clicks,source,imported_at) VALUES (?,?,?,?,?,?,?)')
        .bind(net, r.date, r.sessions, r.ad_requests, r.clicks, 'csv_import', now())));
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
    const allowed = ['daily_budget_usd', 'monthly_budget_usd', 'max_vus', 'max_visits_per_run', 'max_checks_per_tick', 'check_retention_days', 'default_check_interval_minutes', 'probe_interval_minutes', 'smartlink_respect_robots', 'daily_visit_global_cap', 'ramp_up_hours', 'max_concurrent_runs', 'worker_concurrency', 'fingerprint_injector_enabled', 'unique_fingerprint_per_visit'];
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
    // Backfill: any enabled campaign with no interval gets the 10-minute default.
    await env.DB.prepare(`UPDATE campaigns SET interval_minutes=10 WHERE interval_minutes IS NULL AND enabled=1`).run();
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
