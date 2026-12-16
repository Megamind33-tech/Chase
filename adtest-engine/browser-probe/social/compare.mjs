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
const summary = {
  label: 'Controlled A/B — bundled local fixtures only; all journeys are labelled simulated automation.',
  generated_at: new Date().toISOString(),
  off: {
    visits: off.length,
    navigation_success_pct: rate(off, r => r.navigation_ok),
    attribution_success_pct: rate(off, r => r.attribution_ok),
    webdriver_visible_pct: rate(off, r => r.webdriver_visible === true),
    profiles_applied: off.filter(r => r.fingerprint_profile_applied).length,
  },
  on: {
    visits: on.length,
    navigation_success_pct: rate(on, r => r.navigation_ok),
    attribution_success_pct: rate(on, r => r.attribution_ok),
    webdriver_visible_pct: rate(on, r => r.webdriver_visible === true),
    profiles_applied: on.filter(r => r.fingerprint_profile_applied).length,
    profile_application_success_pct: rate(on.filter(r => r.profile_application?.applied), r => Object.values(r.profile_application.checks).every(Boolean)),
    distinct_profile_ids: new Set(on.map(r => r.fingerprint_profile_id).filter(Boolean)).size,
    isolated_contexts_pct: rate(on, r => r.isolated_context === true),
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
