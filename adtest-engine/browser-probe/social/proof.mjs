// Live browser proof. Every profile assertion is measured inside a real Chromium page.
import { chromium, webkit } from 'playwright';
import { SessionPool, Configuration } from 'crawlee';
import { BROWSER_MATRIX, CAPABILITY_PROBE, contextOptions, inspectFingerprintConfig, browserEngineFor } from './capabilities.mjs';
import { generateFingerprintProfile, generateUniqueFingerprintProfile } from './fingerprint-runtime.mjs';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';

const here = path.dirname(new URL(import.meta.url).pathname);
let pass = 0, fail = 0;
const ok = (name, condition, detail) => {
  if (condition) pass++; else fail++;
  console.log(`${condition ? 'PASS' : 'FAIL'} ${name}`, condition ? '' : JSON.stringify(detail ?? '').slice(0, 500));
};

// 1. Crawlee and fingerprint generator initialize.
const pool = new SessionPool({ maxPoolSize: 5, sessionOptions: { maxUsageCount: 10, maxAgeSecs: 3600 } }, new Configuration({ persistStorage: false }));
ok('1. Crawlee SessionPool initializes', typeof pool.getSession === 'function');
const inspected = inspectFingerprintConfig({ browsers: ['chrome'], operatingSystems: ['linux'], devices: ['desktop'] });
ok('2. Fingerprint profile can be generated and inspected', inspected.available_fields.length > 5 && !!inspected.summary.userAgent, inspected);
ok('3. Inspection is explicitly distinguished from browser application', inspected.inspection_only === true && /NOT injected/i.test(inspected.note));

// 2. Existing session/cookie persistence proof.
const session = await pool.getSession();
session.userData.label = 'adtest-proof';
session.markGood();
const store = fs.mkdtempSync(path.join(os.tmpdir(), 'adtest-proof-'));
const browser = await chromium.launch({ headless: true });
const webkitBrowser = await webkit.launch({ headless: true });
let persistent;
try {
  persistent = await chromium.launchPersistentContext(store, { headless: true, ...contextOptions('desktop-chromium-en-US') });
  await persistent.addCookies([{ name: 'adtest_probe', value: '1', url: 'http://127.0.0.1', expires: Math.floor(Date.now() / 1000) + 3600 }]);
  await persistent.close();
  persistent = await chromium.launchPersistentContext(store, { headless: true, ...contextOptions('desktop-chromium-en-US') });
  const persisted = (await persistent.cookies('http://127.0.0.1')).some(c => c.name === 'adtest_probe');
  ok('4. Crawlee session remains usable during the proof', session.isUsable() && session.usageCount >= 1, { usable: session.isUsable(), usageCount: session.usageCount });
  ok('4a. Persistent browser cookie survives a clean context reopen', persisted, { persisted, cookie_names: (await persistent.cookies('http://127.0.0.1')).map(c => c.name) });
  await persistent.close();
  persistent = null;

  // 3. Baseline OFF: measure actual unmodified Playwright Chromium.
  const baselineContext = await browser.newContext(contextOptions('desktop-chromium-en-US'));
  const baselinePage = await baselineContext.newPage();
  await baselinePage.setContent('<!doctype html><title>AdTest baseline</title>');
  const baseline = await baselinePage.evaluate(CAPABILITY_PROBE);
  await baselineContext.close();
  ok('5. Baseline browser is live and automation remains visible', !!baseline.user_agent && baseline.webdriver === true, {
    user_agent: baseline.user_agent, webdriver: baseline.webdriver,
  });

  // 4. Generate two distinct profiles and prove per-visit context isolation.
  const seen = new Set();
  const profileA = generateUniqueFingerprintProfile(seen);
  const profileB = generateUniqueFingerprintProfile(seen);
  ok('6. Unique-per-visit generates distinct profile IDs', profileA.id !== profileB.id && seen.size === 2, { first: profileA.id, second: profileB.id });
  ok('6a. Injector OFF baseline remains different from the generated profile', baseline.user_agent !== profileA.options.userAgent && baseline.webdriver === true, {
    baseline_user_agent: baseline.user_agent, generated_user_agent: profileA.options.userAgent, webdriver: baseline.webdriver,
  });

  // 5. ON: apply generated profile through supported Playwright options and measure the live page.
  const appliedContext = await browser.newContext({ ...contextOptions('desktop-chromium-en-US'), ...profileA.options });
  const appliedPage = await appliedContext.newPage();
  await appliedPage.setContent('<!doctype html><title>AdTest applied profile</title>');
  const measured = await appliedPage.evaluate(CAPABILITY_PROBE);
  const checks = {
    userAgent: measured.user_agent === profileA.options.userAgent,
    viewportWidth: measured.viewport.width === profileA.options.viewport.width,
    viewportHeight: measured.viewport.height === profileA.options.viewport.height,
    deviceScaleFactor: measured.viewport.dpr === profileA.options.deviceScaleFactor,
    locale: measured.locale.toLowerCase() === profileA.options.locale.toLowerCase(),
    automationVisible: measured.webdriver === true,
  };
  ok('7. Generated profile applied and independently measured in Chromium', Object.values(checks).every(Boolean), {
    profile_id: profileA.id, expected: profileA.options, measured: {
      user_agent: measured.user_agent, viewport: measured.viewport, locale: measured.locale, webdriver: measured.webdriver,
    }, checks,
  });
  await appliedContext.close();

  // 5a. Generate and apply engine-matched profiles on Android Chromium and iOS WebKit.
  const mobileProfileEvidence = {};
  for (const configName of ['mobile-pixel7-en-GB', 'mobile-iphone14-ja-JP']) {
    const profile = generateFingerprintProfile(configName);
    const engine = browserEngineFor(configName) === 'webkit' ? webkitBrowser : browser;
    const expectedDevice = contextOptions(configName);
    const mobileContext = await engine.newContext({ ...expectedDevice, ...profile.options });
    const mobilePage = await mobileContext.newPage();
    await mobilePage.setContent('<!doctype html><meta name="viewport" content="width=device-width, initial-scale=1"><title>Mobile profile proof</title>');
    const mobileMeasured = await mobilePage.evaluate(CAPABILITY_PROBE);
    const mobileChecks = {
      userAgent: mobileMeasured.user_agent === profile.options.userAgent,
      locale: String(mobileMeasured.locale ?? '').toLowerCase() === profile.options.locale.toLowerCase(),
      // Chromium mobile viewport dimensions require a viewport meta tag (included above).
      deviceViewportPreserved: browserEngineFor(configName) === 'webkit' ? null :
        mobileMeasured.viewport.width === expectedDevice.viewport.width && mobileMeasured.viewport.height === expectedDevice.viewport.height,
      // Playwright's headless WebKit does not expose physical iOS DPR/touch hardware; record, do not claim.
      deviceScaleFactorPreserved: browserEngineFor(configName) === 'webkit' ? null :
        mobileMeasured.viewport.dpr === expectedDevice.deviceScaleFactor,
      touchCapabilityPreserved: browserEngineFor(configName) === 'webkit' ? null :
        (mobileMeasured.hardware?.touchPoints ?? 0) > 0,
      automationVisible: mobileMeasured.webdriver === true,
    };
    const requiredMobileChecks = Object.entries(mobileChecks).filter(([key, value]) => value !== null);
    ok(`7a. ${configName} profile applied on ${browserEngineFor(configName)}; supported device settings verified`,
      requiredMobileChecks.every(([, value]) => value === true), {
        checks: mobileChecks,
        expected: { userAgent: profile.options.userAgent, locale: profile.options.locale,
          viewport: expectedDevice.viewport, deviceScaleFactor: expectedDevice.deviceScaleFactor },
        measured: { userAgent: mobileMeasured.user_agent, locale: mobileMeasured.locale,
          viewport: mobileMeasured.viewport, touchPoints: mobileMeasured.hardware?.touchPoints,
          webdriver: mobileMeasured.webdriver },
      });
    mobileProfileEvidence[configName] = { profile_id: profile.id, applied_fields: profile.appliedFields, measured: mobileMeasured, checks: mobileChecks };
    await mobileContext.close();
  }

  // 6. Unique visits receive isolated cookie jars.
  const visitA = await browser.newContext({ ...contextOptions('desktop-chromium-en-US'), ...profileA.options });
  const visitB = await browser.newContext({ ...contextOptions('desktop-chromium-en-US'), ...profileB.options });
  await visitA.addCookies([{ name: 'visit_scope', value: 'A', url: 'http://127.0.0.1' }]);
  const visitBCookies = await visitB.cookies('http://127.0.0.1');
  ok('8. Unique visit contexts do not share cookies', !visitBCookies.some(c => c.name === 'visit_scope'));
  await visitA.close();
  await visitB.close();

  // 7. The live profile measurement is stored for inspection.
  const out = path.join(here, 'out');
  fs.mkdirSync(out, { recursive: true });
  const proofResult = { baseline, mobile_profiles: mobileProfileEvidence, generated_profile: { id: profileA.id, summary: profileA.summary, applied_fields: profileA.appliedFields, observed_only_fields: profileA.observedOnlyFields }, measured, checks };
  fs.writeFileSync(path.join(out, 'proof-capabilities.json'), JSON.stringify(proofResult, null, 2));
  ok('9. Baseline, requested profile and measured browser evidence stored', fs.existsSync(path.join(out, 'proof-capabilities.json')));

} finally {
  if (persistent) await persistent.close().catch(() => {});
  await webkitBrowser.close();
  await browser.close();
  await pool.teardown();
  fs.rmSync(store, { recursive: true, force: true });
}
console.log(`\\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
