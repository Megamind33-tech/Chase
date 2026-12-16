// Mandatory proof of functionality (section 6). Each item is demonstrated with real execution.
import { chromium } from 'playwright';
import { SessionPool, Configuration } from 'crawlee';
import { BROWSER_MATRIX, CAPABILITY_PROBE, contextOptions, inspectFingerprintConfig } from './capabilities.mjs';
import { generateUniqueFingerprintProfile } from './fingerprint-runtime.mjs';
import fs from 'node:fs'; import path from 'node:path'; import os from 'node:os';

const here = path.dirname(new URL(import.meta.url).pathname);
let pass = 0, fail = 0; const ok = (n, c, info) => { c ? pass++ : fail++; console.log(`${c ? 'PASS' : 'FAIL'} ${n}`, c ? '' : JSON.stringify(info ?? '').slice(0, 300)); };

// 1. Crawlee initializes
const pool = new SessionPool({ maxPoolSize: 5, sessionOptions: { maxUsageCount: 10, maxAgeSecs: 3600 } }, new Configuration({ persistStorage: false }));
ok('1. Crawlee SessionPool initializes', typeof pool.getSession === 'function');

// 2. Fingerprint Suite dependency works + 3. fingerprint configurations can be inspected (read-only)
const fp = inspectFingerprintConfig({ browsers: ['chrome'], operatingSystems: ['linux'], devices: ['desktop'] });
ok('2. Fingerprint Suite (fingerprint-generator) works', fp.available_fields.length > 5 && !!fp.summary.userAgent, fp);
ok('3. Fingerprint configuration inspected (not injected)', fp.inspection_only === true && /not injected/i.test(fp.note));

// 4. Session + cookie persistence (Crawlee session state + Playwright persistent context)
const sess = await pool.getSession();
sess.userData.label = 'adtest-probe'; sess.markGood();
const store = fs.mkdtempSync(path.join(os.tmpdir(), 'proof-'));
let ctx = await chromium.launchPersistentContext(store, { headless: true, ...contextOptions('desktop-chromium-en-US') });
await ctx.addCookies([{ name: 'adtest_probe', value: '1', domain: '127.0.0.1', path: '/', expires: Math.floor(Date.now() / 1000) + 3600 }]);
await ctx.close();
ctx = await chromium.launchPersistentContext(store, { headless: true, ...contextOptions('desktop-chromium-en-US') });   // reopen same profile
const persisted = (await ctx.cookies()).some(c => c.name === 'adtest_probe');
ok('4. Session + cookie persistence', sess.isUsable() && sess.usageCount >= 1 && persisted, { usable: sess.isUsable(), usageCount: sess.usageCount, persisted });

// 5. Playwright executes a journey + 6. results stored + 7. distinguishable from genuine traffic
const page = ctx.pages()[0] ?? await ctx.newPage();
await page.setContent('<!doctype html><title>probe</title><h1>capability probe</h1>');
const cap = await page.evaluate(CAPABILITY_PROBE);
await ctx.close();
ok('5. Playwright executes and measures a configured browser', cap.webgl?.available === true && !!cap.timezone && cap.viewport.width === 1366, cap);
const outFile = path.join(here, 'out', 'proof-capabilities.json'); fs.mkdirSync(path.dirname(outFile), { recursive: true });
fs.writeFileSync(outFile, JSON.stringify({ matrix: Object.keys(BROWSER_MATRIX), sample_capabilities: cap, fingerprint_inspection: fp }, null, 2));
ok('6. Results stored and inspectable', fs.existsSync(outFile) && JSON.parse(fs.readFileSync(outFile)).matrix.length === 4);
ok('7. Test session distinguishable from genuine traffic (navigator.webdriver = true)', cap.webdriver === true, { webdriver: cap.webdriver });

// 8. Unique profile generation produces distinct, inspectable profiles.
const seenProfiles = new Set();
const uniqueA = generateUniqueFingerprintProfile(seenProfiles);
const uniqueB = generateUniqueFingerprintProfile(seenProfiles);
ok('9. Unique-per-visit profiles are distinct', uniqueA.id !== uniqueB.id && seenProfiles.size === 2, {
  first: uniqueA.id, second: uniqueB.id, count: seenProfiles.size,
});

// 9. Generated profile is applied to a real Chromium context using supported Playwright options.
// Automation remains explicitly visible; no navigator/canvas/WebGL anti-detection overrides occur.
const runtimeBrowser = await chromium.launch({ headless: true });
const baselineContext = await runtimeBrowser.newContext(contextOptions('desktop-chromium-en-US'));
const baselinePage = await baselineContext.newPage();
await baselinePage.setContent('<!doctype html><title>baseline profile proof</title>');
const baseline = await baselinePage.evaluate(CAPABILITY_PROBE);
ok('8. Injector OFF preserves the standard Playwright profile', baseline.webdriver === true &&
  baseline.user_agent !== uniqueA.options.userAgent, { baseline_user_agent: baseline.user_agent, generated_user_agent: uniqueA.options.userAgent });
await baselineContext.close();

const appliedContext = await runtimeBrowser.newContext({ ...contextOptions('desktop-chromium-en-US'), ...uniqueA.options });
const appliedPage = await appliedContext.newPage();
await appliedPage.setContent('<!doctype html><title>profile application proof</title>');
const applied = await appliedPage.evaluate(CAPABILITY_PROBE);
ok('10. Generated profile applied to real Chromium context', applied.user_agent === uniqueA.options.userAgent &&
  applied.viewport.width === uniqueA.options.viewport.width && applied.viewport.height === uniqueA.options.viewport.height &&
  applied.webdriver === true, { expected: uniqueA.summary, measured: applied });
await appliedContext.close();

// 10. Fresh contexts have isolated cookies (unique-per-visit storage isolation).
const isolatedA = await runtimeBrowser.newContext();
const isolatedB = await runtimeBrowser.newContext();
await isolatedA.addCookies([{ name: 'visit_scope', value: 'A', url: 'http://127.0.0.1' }]);
const isolatedCookies = await isolatedB.cookies('http://127.0.0.1');
ok('11. Unique visit contexts do not share cookies', !isolatedCookies.some(c => c.name === 'visit_scope'));
await isolatedA.close(); await isolatedB.close(); await runtimeBrowser.close();

await pool.teardown();
console.log(`\n${pass} passed, ${fail} failed`); process.exit(fail ? 1 : 0);
