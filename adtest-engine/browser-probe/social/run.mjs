#!/usr/bin/env node
// Social-origin browser simulation. Playwright persistent contexts (desktop + mobile), two runs per
// profile so session continuity is measured. Every navigation is recorded; the smartlink chain and
// UTM parameters are checked on arrival; ad and tracking hosts are answered locally with 204.
import { chromium, webkit } from 'playwright';
import { spawn } from 'node:child_process';
import fs from 'node:fs'; import path from 'node:path';
import { PROFILES, SITE, CAMPAIGN } from './profiles.mjs';
import { BROWSER_MATRIX, CAPABILITY_PROBE, contextOptions, browserEngineFor } from './capabilities.mjs';
import { generateFingerprintProfile, generateUniqueFingerprintProfile, loadCaseStudySettings } from './fingerprint-runtime.mjs';

const here = path.dirname(new URL(import.meta.url).pathname);
const OUT = process.env.ADTEST_OUTPUT_DIR ? path.resolve(process.env.ADTEST_OUTPUT_DIR) : path.join(here, 'out'); fs.mkdirSync(OUT, { recursive: true });
const STORE = path.join(here, '..', 'storage', `social-${Date.now()}`);   // unique per invocation; nothing is deleted
const sleep = ms => new Promise(r => setTimeout(r, ms));
const AD = /(^|\.)(doubleclick\.net|googlesyndication\.com|googleadservices\.com|google-analytics\.com|googletagmanager\.com|facebook\.net|adnxs\.com|taboola\.com|outbrain\.com|monetag\.com|propellerads\.com|ezoic\.net)$/;

async function runJourney(profile, configName, runIndex, experiment, sharedProfiles, seenProfileIds) {
  const P = PROFILES[profile];
  // A unique visit always receives an applied generated profile; otherwise the injector toggle
  // controls application and the generated profile is reused for repeatability.
  if (experiment.unique_fingerprint_per_visit && !experiment.fingerprint_injector_enabled) throw new Error('Unique fingerprint per visit requires Fingerprint Injector to be ON');
  const applyGenerated = experiment.fingerprint_injector_enabled;
  const browserType = browserEngineFor(configName) === 'webkit' ? webkit : chromium;
  let generatedProfile = null;
  if (applyGenerated && experiment.unique_fingerprint_per_visit) {
    generatedProfile = configName.startsWith('desktop-')
      ? generateUniqueFingerprintProfile(seenProfileIds, configName)
      : generateFingerprintProfile(configName); // mobile profiles preserve device emulation; isolate context without claiming a distinct hardware profile
  } else if (applyGenerated) {
    if (!sharedProfiles.has(configName)) sharedProfiles.set(configName, generateFingerprintProfile(configName));
    generatedProfile = sharedProfiles.get(configName);
  }
  const options = { ...contextOptions(configName), ...(generatedProfile?.options ?? {}) };
  let ctx, browserInstance = null;
  if (experiment.unique_fingerprint_per_visit) {
    browserInstance = await browserType.launch({ headless: true });
    ctx = await browserInstance.newContext(options); // fresh, isolated storage for this visit
  } else {
    ctx = await browserType.launchPersistentContext(path.join(STORE, `${profile}-${configName}`), { headless: true, ...options });
  }
  const events = []; const ev = (type, data = {}) => events.push({ t: Date.now(), type, ...data });
  const blocked = [];
  await ctx.route(u => AD.test(new URL(u).hostname), r => { blocked.push(new URL(r.request().url()).hostname); return r.fulfill({ status: 204, body: '' }); });
  const page = ctx.pages()[0] ?? await ctx.newPage();
  page.on('pageerror', e => ev('browser_error', { message: e.message.slice(0, 200) }));
  page.on('console', m => { if (m.type() === 'error') ev('console_error', { text: m.text().slice(0, 200) }); });
  const navs = [];
  page.on('response', r => { if (r.request().isNavigationRequest() && r.frame() === page.mainFrame())
    navs.push({ url: r.url(), status: r.status(), location: r.headers()['location'] ?? null }); });

  const cookiesBefore = (await ctx.cookies()).map(c => c.name);
  const sessionCookieAtStart = cookiesBefore.includes('sim_visitor');   // persistent (24 h) cookie: survives browser restarts
  let error = null, landed = null, latency = null, selected = null, chainStart = 0, landingTitle = null;
  try {
    await page.goto(SITE + P.path, { waitUntil: 'load' }); ev('start_page', { url: page.url() });
    var capabilities = await page.evaluate(CAPABILITY_PROBE).catch(e => ({ error: String(e) }));
    var profileApplication = generatedProfile ? {
      applied: true,
      profile_id: generatedProfile.id,
      supported_fields: generatedProfile.appliedFields,
      observed_only_fields: generatedProfile.observedOnlyFields,
      checks: {
        userAgent: capabilities.user_agent === generatedProfile.options.userAgent,
        ...(generatedProfile.appliedFields.includes('viewport.width') ? {
          viewportWidth: capabilities.viewport?.width === generatedProfile.options.viewport.width,
          viewportHeight: capabilities.viewport?.height === generatedProfile.options.viewport.height,
          deviceScaleFactor: capabilities.viewport?.dpr === generatedProfile.options.deviceScaleFactor,
        } : {}),
        locale: String(capabilities.locale ?? '').toLowerCase() === generatedProfile.options.locale.toLowerCase(),
        automationVisible: capabilities.webdriver === true,
      },
    } : { applied: false, reason: 'Fingerprint Injector is OFF; baseline browser configuration retained.' };
    for (const s of P.steps) { await page.getByText(s, { exact: true }).first().click(); ev('click', { text: s }); await page.waitForLoadState('load'); }
    const link = page.getByText(P.cta, { exact: true }).first();
    selected = { text: P.cta, href: await link.getAttribute('href') }; ev('selected_link', selected);
    chainStart = navs.length;
    const tc = Date.now();
    await Promise.all([page.waitForURL(u => u.hostname === 'localhost' && u.pathname === '/landing', { timeout: 20000 }), link.click()]);
    await page.waitForLoadState('load'); latency = Date.now() - tc; landed = page.url();
    landingTitle = await page.title(); ev('landed', { url: landed, title: landingTitle });
  } catch (e) { error = String(e.message).split('\n')[0]; ev('error', { message: error }); }

  const perf = landed ? await page.evaluate(() => { const n = performance.getEntriesByType('navigation')[0];
    return n ? { load_ms: Math.round(n.loadEventEnd), ttfb_ms: Math.round(n.responseStart) } : null; }).catch(() => null) : null;
  const chain = navs.slice(chainStart);
  const finalNav = chain.at(-1);
  const cookiesAfter = await ctx.cookies();
  const params = landed ? Object.fromEntries([...new URL(landed).searchParams].filter(([k]) => k.startsWith('utm_'))) : {};
  const result = {
    profile, label: P.label, browser_config: configName, browser_engine: browserEngineFor(configName), config: BROWSER_MATRIX[configName], run: runIndex, labelled: 'SIMULATED',
    experiment_settings: { fingerprint_injector_enabled: !!experiment.fingerprint_injector_enabled, unique_fingerprint_per_visit: !!experiment.unique_fingerprint_per_visit, settings_source: experiment.settings_source },
    fingerprint_profile_id: generatedProfile?.id ?? null, fingerprint_profile: generatedProfile?.summary ?? null, fingerprint_profile_applied: !!generatedProfile, profile_application: typeof profileApplication !== 'undefined' ? profileApplication : null,
    isolated_context: !!experiment.unique_fingerprint_per_visit, start: SITE + P.path, selected_link: selected,
    chain, final_url: landed, final_status: finalNav?.status ?? null, landing_title: landingTitle, campaign_params: params,
    navigation_ok: !error && !!landed,
    redirect_ok: chain.length >= 2 && chain.filter(h => h.status >= 300 && h.status < 400).every(h => h.location) && chain.every(h => h.status < 400),
    landing_ok: finalNav?.status === 200 && !!landingTitle,
    attribution_ok: params.utm_campaign === CAMPAIGN && params.utm_source === P.utm_source,
    latency_ms: latency, page_load: perf,
    cookies: { before: cookiesBefore.length, after: cookiesAfter.length, changed: cookiesAfter.map(c => c.name).filter(n => !cookiesBefore.includes(n)) },
    session_cookie_at_start: sessionCookieAtStart,
    browser_errors: events.filter(e => e.type === 'browser_error' || e.type === 'console_error'),
    blocked_ad_requests: blocked, capabilities: typeof capabilities !== 'undefined' ? capabilities : null, webdriver_visible: (typeof capabilities !== 'undefined' && capabilities) ? capabilities.webdriver === true : null, events, error,
  };
  await ctx.close();
  if (browserInstance) await browserInstance.close();
  return result;
}

const pct = (a, f) => a.length ? Math.round(100 * a.filter(f).length / a.length) : null;
const avg = a => { const x = a.map(r => r.latency_ms).filter(Number.isFinite); return x.length ? Math.round(x.reduce((s, v) => s + v, 0) / x.length) : null; };
function summarise(rs) {
  const groups = {}; for (const r of rs) (groups[`${r.profile}/${r.browser_config}`] ??= []).push(r);
  const rows = Object.entries(groups).map(([key, a]) => {
    const second = a.filter(r => r.run === 2);
    return { journey: key, label: a[0].label, browser_engine: a[0].browser_engine, runs: a.length, navigation_success_pct: pct(a, r => r.navigation_ok),
      redirect_reliability_pct: pct(a, r => r.redirect_ok), landing_availability_pct: pct(a, r => r.landing_ok),
      avg_latency_ms: avg(a), attribution_preserved_pct: pct(a, r => r.attribution_ok),
      session_continuity_pct: second.length ? pct(second, r => r.session_cookie_at_start) : null,
      browser_errors: a.reduce((s, r) => s + r.browser_errors.length, 0), blocked_ad_requests: a.reduce((s, r) => s + r.blocked_ad_requests.length, 0),
      profile_application_success_pct: pct(a.filter(r => r.profile_application?.applied), r => Object.values(r.profile_application.checks).every(Boolean)),
      unique_profile_count: new Set(a.map(r => r.fingerprint_profile_id).filter(Boolean)).size,
      webgl: a[0].capabilities?.webgl?.available ?? null, canvas: a[0].capabilities?.canvas?.available ?? null, audio: a[0].capabilities?.audio?.available ?? null,
      measured_locale: a[0].capabilities?.locale ?? null, measured_timezone: a[0].capabilities?.timezone ?? null, labelled_automation_pct: pct(a, r => r.webdriver_visible === true) };
  });
  return { labelled: 'SIMULATED JOURNEYS — controlled AdTest fixtures, not real platform traffic', generated_at: new Date().toISOString(), campaign: CAMPAIGN, experiment_settings: rs[0]?.experiment_settings ?? null, rows };
}
const esc = s => String(s ?? '').replace(/[&<>"]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
function html(sum, rs) {
  const cols = ['journey', 'runs', 'navigation_success_pct', 'redirect_reliability_pct', 'landing_availability_pct', 'avg_latency_ms', 'attribution_preserved_pct', 'session_continuity_pct', 'webgl', 'canvas', 'audio', 'measured_timezone', 'labelled_automation_pct', 'browser_errors', 'blocked_ad_requests'];
  const runRows = rs.map(r => `<tr><td>${r.profile}/${r.browser_config}</td><td>${r.run}</td><td>${r.navigation_ok ? 'yes' : 'no'}</td><td>${r.chain.map(h => h.status).join(' → ')}</td><td>${esc(r.final_url)}</td><td>${r.latency_ms ?? '—'}</td><td>${r.attribution_ok ? 'yes' : 'no'}</td><td>${r.session_cookie_at_start ? 'yes' : 'no'}</td></tr>`).join('');
  return `<!doctype html><meta charset=utf-8><title>Social-origin journey comparison</title><style>body{font:14px system-ui;margin:24px;color:#1b2333}table{border-collapse:collapse;margin-bottom:24px}td,th{border-bottom:1px solid #e3e7ee;padding:6px 10px;text-align:left}.lab{background:#fff3cd;padding:8px;margin-bottom:16px}</style>
<h1>Social-origin journey comparison</h1><div class=lab>${esc(sum.labelled)} · campaign ${esc(sum.campaign)} · ${esc(sum.generated_at)}</div>
<h2>Comparison</h2><table><tr>${cols.map(c => `<th>${c.replace(/_/g, ' ')}</th>`).join('')}</tr>${sum.rows.map(r => `<tr>${cols.map(c => `<td>${esc(r[c] ?? '—')}</td>`).join('')}</tr>`).join('')}</table>
<h2>Every run</h2><table><tr><th>journey</th><th>run</th><th>navigated</th><th>status chain</th><th>final URL</th><th>latency ms</th><th>attribution kept</th><th>session cookie at start</th></tr>${runRows}</table>`;
}

async function main() {
  const servers = [spawn('node', [path.join(here, '..', 'test', 'fixture-site.mjs')], { stdio: 'ignore' }), spawn('node', [path.join(here, 'fixtures.mjs')], { stdio: 'ignore' })];
  await sleep(1200);
  const rs = [];
  const experiment = await loadCaseStudySettings();
  const sharedProfiles = new Map(), seenProfileIds = new Set();
  console.log('Browser case-study settings:', JSON.stringify(experiment));
  try {
    for (const p of Object.keys(PROFILES)) for (const cfg of Object.keys(BROWSER_MATRIX)) for (const run of [1, 2]) {
      const r = await runJourney(p, cfg, run, experiment, sharedProfiles, seenProfileIds); rs.push(r);
      console.log(`${p}/${cfg} run${run}: nav=${r.navigation_ok} chain=[${r.chain.map(h => h.status).join(',')}] ${r.latency_ms}ms attr=${r.attribution_ok} webgl=${r.capabilities?.webgl?.available} webdriver=${r.capabilities?.webdriver} tz=${r.capabilities?.timezone}`);
    }
  } finally { servers.forEach(s => s.kill()); }
  const sum = summarise(rs);
  fs.writeFileSync(path.join(OUT, 'results.json'), JSON.stringify(rs, null, 2));
  fs.writeFileSync(path.join(OUT, 'comparison.json'), JSON.stringify(sum, null, 2));
  fs.writeFileSync(path.join(OUT, 'comparison.html'), html(sum, rs));
  console.table(sum.rows.map(({ label, ...r }) => r));
}
main().catch(e => { console.error(e); process.exit(1); });
