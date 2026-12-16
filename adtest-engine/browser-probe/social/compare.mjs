#!/usr/bin/env node
// Controlled ON/OFF A/B comparison against the bundled local AdTest fixtures only.
// It never targets a third-party origin. Each arm writes to its own output directory.
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const packageRoot = path.resolve(here, '..');
const outputRoot = path.join(here, 'out', 'ab-comparison');
fs.mkdirSync(outputRoot, { recursive: true });

function runArm(name, injector, unique) {
  const outputDir = path.join(outputRoot, name);
  const env = {
    ...process.env,
    ADTEST_SETTINGS_OVERRIDE: '1',
    ADTEST_FINGERPRINT_INJECTOR: injector ? '1' : '0',
    ADTEST_UNIQUE_FINGERPRINT_PER_VISIT: unique ? '1' : '0',
    ADTEST_OUTPUT_DIR: outputDir,
  };
  console.log('\\n=== A/B arm:', name, 'injector=', injector, 'unique=', unique, '===');
  const child = spawnSync(process.execPath, [path.join(here, 'run.mjs')], {
    cwd: packageRoot, env, stdio: 'inherit', encoding: 'utf8', maxBuffer: 10 * 1024 * 1024,
  });
  if (child.error) throw child.error;
  if (child.status !== 0) throw new Error(`A/B arm ${name} failed with exit code ${child.status}`);
  const file = path.join(outputDir, 'results.json');
  if (!fs.existsSync(file)) throw new Error(`A/B arm ${name} did not produce results.json`);
  return JSON.parse(fs.readFileSync(file, 'utf8'));
}

const off = runArm('off', false, false);
const on = runArm('on', true, true);
const rate = (rows, predicate) => rows.length ? Math.round(100 * rows.filter(predicate).length / rows.length) : null;
const average = rows => {
  const values = rows.map(row => row.latency_ms).filter(Number.isFinite);
  return values.length ? Math.round(values.reduce((sum, value) => sum + value, 0) / values.length) : null;
};
const armMetrics = rows => ({
  visits: rows.length,
  navigation_success_pct: rate(rows, row => row.navigation_ok),
  redirect_success_pct: rate(rows, row => row.redirect_ok),
  landing_success_pct: rate(rows, row => row.landing_ok),
  attribution_success_pct: rate(rows, row => row.attribution_ok),
  avg_latency_ms: average(rows),
  webdriver_visible_pct: rate(rows, row => row.webdriver_visible === true),
  session_cookie_present_on_repeat_pct: rate(rows.filter(row => row.run === 2), row => row.session_cookie_at_start),
  browser_errors: rows.reduce((sum, row) => sum + (row.browser_errors?.length ?? 0), 0),
  blocked_ad_requests: rows.reduce((sum, row) => sum + (row.blocked_ad_requests?.length ?? 0), 0),
});
const summary = {
  label: 'Controlled A/B — bundled local fixtures only; all journeys are labelled simulated automation.',
  generated_at: new Date().toISOString(),
  off: {
    ...armMetrics(off),
    profiles_applied: off.filter(row => row.fingerprint_profile_applied).length,
  },
  on: {
    ...armMetrics(on),
    profiles_applied: on.filter(row => row.fingerprint_profile_applied).length,
    profile_application_success_pct: rate(on.filter(row => row.profile_application?.applied), row => Object.values(row.profile_application.checks).every(Boolean)),
    distinct_profile_ids: new Set(on.map(row => row.fingerprint_profile_id).filter(Boolean)).size,
    isolated_contexts_pct: rate(on, row => row.isolated_context === true),
  },
  interpretation: {
    profile_application: 'ON arm passes only when the browser-measured user agent, viewport, device scale factor and locale match the generated supported Playwright profile options.',
    automation_visibility: 'navigator.webdriver is expected to remain true in both arms.',
    scope: 'This comparison runs the repository-owned local fixtures. It does not send test traffic to third-party ad networks or websites.',
  },
};
const outFile = path.join(outputRoot, 'summary.json');
fs.writeFileSync(outFile, JSON.stringify(summary, null, 2));
console.log('\\nA/B summary written to', outFile);
console.log(JSON.stringify(summary, null, 2));
