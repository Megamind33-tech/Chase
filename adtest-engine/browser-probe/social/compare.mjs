#!/usr/bin/env node
// Controlled comparison against bundled local AdTest fixtures only.
// Three arms separate the injector effect from the unique-per-visit context effect.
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
  console.log('\n=== A/B arm:', name, 'injector=', injector, 'unique=', unique, '===');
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
const on = runArm('on', true, false);
const unique = runArm('unique', true, true);
const rate = (rows, predicate) => rows.length ? Math.round(100 * rows.filter(predicate).length / rows.length) : null;
const average = rows => {
  const values = rows.map(row => row.latency_ms).filter(Number.isFinite);
  return values.length ? Math.round(values.reduce((sum, value) => sum + value, 0) / values.length) : null;
};
const armMetrics = (rows, uniquePerVisit = false) => {
  const applied = rows.filter(row => row.profile_application?.applied);
  return {
    visits: rows.length,
    navigation_success_pct: rate(rows, row => row.navigation_ok),
    redirect_success_pct: rate(rows, row => row.redirect_ok),
    landing_success_pct: rate(rows, row => row.landing_ok),
    attribution_success_pct: rate(rows, row => row.attribution_ok),
    avg_latency_ms: average(rows),
    webdriver_visible_pct: rate(rows, row => row.webdriver_visible === true),
    session_continuity_applicable: !uniquePerVisit,
    session_cookie_present_on_repeat_pct: uniquePerVisit ? null : rate(rows.filter(row => row.run === 2), row => row.session_cookie_at_start),
    browser_errors: rows.reduce((sum, row) => sum + (row.browser_errors?.length ?? 0), 0),
    blocked_ad_requests: rows.reduce((sum, row) => sum + (row.blocked_ad_requests?.length ?? 0), 0),
    profiles_applied: applied.length,
    profile_application_success_pct: rate(applied, row => Object.values(row.profile_application.checks).every(Boolean)),
    distinct_profile_ids: new Set(rows.map(row => row.fingerprint_profile_id).filter(Boolean)).size,
    isolated_contexts_pct: rate(rows, row => row.isolated_context === true),
    profile_application_not_supported_count: rows.filter(row => row.profile_application?.applied === false &&
      String(row.profile_application.reason || '').includes('currently supported only')).length,
  };
};
const summary = {
  label: 'Controlled comparison — bundled local fixtures only; every browser journey is labelled simulated automation.',
  generated_at: new Date().toISOString(),
  arms: {
    off: { settings: { fingerprint_injector_enabled: false, unique_fingerprint_per_visit: false }, ...armMetrics(off, false) },
    on: { settings: { fingerprint_injector_enabled: true, unique_fingerprint_per_visit: false }, ...armMetrics(on, false) },
    unique_visit: { settings: { fingerprint_injector_enabled: true, unique_fingerprint_per_visit: true }, ...armMetrics(unique, true) },
  },
  interpretation: {
    primary_comparison: 'OFF versus ON holds visit context strategy constant, isolating the effect of applying supported generated desktop Chromium context options.',
    unique_visit_comparison: "The separate unique_visit arm measures fresh isolated browser contexts. Desktop generated profile instances may differ; mobile profiles deliberately retain the device descriptor's stable user agent/locale and are not claimed to be unique hardware fingerprints. Session continuity is not applicable because each visit has a separate cookie jar.",
    profile_application: 'A profile passes only when live browser measurements of supported Playwright fields match the generated profile options. Mobile device emulation is retained and is not overwritten by a desktop profile.',
    automation_visibility: 'navigator.webdriver is expected to remain true in every arm.',
    scope: 'This comparison runs repository-owned local fixtures. It does not send test traffic to third-party origins or create ad impressions/clicks.',
  },
};
const outFile = path.join(outputRoot, 'summary.json');
fs.writeFileSync(outFile, JSON.stringify(summary, null, 2));
console.log('\nA/B summary written to', outFile);
console.log(JSON.stringify(summary, null, 2));
