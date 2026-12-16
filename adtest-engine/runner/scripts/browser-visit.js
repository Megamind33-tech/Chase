// k6 browser scenario: real Chromium render + ad-placement verification on an authorised site.
import { browser } from 'k6/browser';
import { check } from 'k6';
import { Counter } from 'k6/metrics';

const job = JSON.parse(__ENV.ADTEST_JOB);
const P = job.profile || {};
const VIEWPORTS = { desktop: { width: 1366, height: 768 }, mobile: { width: 390, height: 844 } };
const pageOk = new Counter('adtest_page_ok'), pageFail = new Counter('adtest_page_fail');
const visitOk = new Counter('adtest_visit'), visitAttempt = new Counter('adtest_visit_attempt');
const ORIGIN = job.target_url.match(/^https?:\/\/[^/]+/)[0];
const PATH0 = job.target_url.slice(ORIGIN.length) || '/';
const adContainers = new Counter('adtest_ad_containers'), adRendered = new Counter('adtest_ad_rendered');

export const options = {
  scenarios: { visits: { executor: 'shared-iterations', vus: job.vus, iterations: job.visits_target, maxDuration: `${job.duration_s}s`,
    options: { browser: { type: 'chromium' } } } },
};

// Internal run bookkeeping only. Never append this ID or collector credentials to target URLs.
export default async function () {
  const vp = VIEWPORTS[P.viewport || 'desktop'];
  const ctx = await browser.newContext({ viewport: vp, isMobile: P.viewport === 'mobile' });
  const page = await ctx.newPage();
  try {
    visitAttempt.add(1);
    const internalVisitorId = `synthetic-${job.runId}-${__VU}-${__ITER}`;
    console.log(`AdTest internal synthetic visit ${internalVisitorId}`);
    const pages = P.pages && P.pages.length ? P.pages : [PATH0];
    for (const path of pages) {
      // Preserve the configured target path and its own query string unchanged.
      const targetUrl = `${ORIGIN}${path}`;
      const res = await page.goto(targetUrl, { waitUntil: 'load' });
      if (!res || res.status() !== 200) { pageFail.add(1); continue; }
      pageOk.add(1);
      if (path === pages[0]) visitOk.add(1);
      await page.waitForTimeout(800);
      await page.evaluate(() => window.scrollTo(0, document.body.scrollHeight));
      await page.waitForTimeout((P.session_s ?? 1.5) * 1000);
      const counts = await page.evaluate(() => ({
        slots: document.querySelectorAll('[data-ad-slot]').length,
        rendered: document.querySelectorAll('[data-ad-slot][data-rendered]').length }));
      adContainers.add(counts.slots); adRendered.add(counts.rendered);
      check(counts, { 'all ad slots rendered': c => c.slots > 0 && c.slots === c.rendered });
    }
  } finally { await page.close(); await ctx.close(); }
}
