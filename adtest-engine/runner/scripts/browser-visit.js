// k6 browser scenario: real Chromium render + ad-placement verification on an authorised site.
import { browser } from 'k6/browser';
import { check } from 'k6';
import { Counter } from 'k6/metrics';

const job = JSON.parse(__ENV.ADTEST_JOB);
const P = job.profile || {};
const VIEWPORTS = { desktop: { width: 1366, height: 768 }, mobile: { width: 390, height: 844 } };
const pageOk = new Counter('adtest_page_ok'), pageFail = new Counter('adtest_page_fail');
const visitOk = new Counter('adtest_visit');
const ORIGIN = job.target_url.match(/^https?:\/\/[^/]+/)[0];
const PATH0 = job.target_url.slice(ORIGIN.length) || '/';
const adContainers = new Counter('adtest_ad_containers'), adRendered = new Counter('adtest_ad_rendered');

export const options = {
  scenarios: { visits: { executor: 'shared-iterations', vus: job.vus, iterations: job.visits_target, maxDuration: `${job.duration_s}s`,
    options: { browser: { type: 'chromium' } } } },
};

export default async function () {
  const vp = VIEWPORTS[P.viewport || 'desktop'];
  const ctx = await browser.newContext({ viewport: vp, isMobile: P.viewport === 'mobile' });
  const page = await ctx.newPage();
  await page.addInitScript(() => { Object.defineProperty(navigator, 'webdriver', { get: () => undefined }); });
  try {
    const q = `adtest_run=${job.runId}&adtest_k=${job.ingest_key}&adtest_collector=${encodeURIComponent(job.collector)}`;
    const pages = P.pages && P.pages.length ? P.pages : [PATH0]; let ok = 0;
    for (const path of pages) {
      const res = await page.goto(`${ORIGIN}${path}?${q}`, { waitUntil: 'load' });
      if (!res || res.status() !== 200) { pageFail.add(1); continue; }
      pageOk.add(1);
      await page.waitForTimeout(800);
      await page.evaluate(() => window.scrollTo(0, document.body.scrollHeight));
      await page.waitForTimeout((P.session_s ?? 1.5) * 1000);
      const counts = await page.evaluate(() => {
        // Real ad network markup patterns
        const containers = document.querySelectorAll([
          'ins.adsbygoogle',                      // Google AdSense
          'iframe[src*="googlesyndication.com"]', // AdSense iframe
          'iframe[src*="doubleclick.net"]',       // Google Ad Manager
          'iframe[src*="googleadservices.com"]',  // Google ads
          'div[id^="google_ads_iframe"]',         // GPT rendered slot
          'div[id^="div-gpt-ad"]',               // GPT container
          '[data-ad-slot]',                       // project fixtures
        ].join(','));
        const rendered = Array.from(containers).filter(el => {
          if (el.tagName === 'INS') return el.getAttribute('data-adsbygoogle-status') === 'done' && el.offsetHeight > 0;
          if (el.tagName === 'IFRAME') return el.offsetWidth > 0 && el.offsetHeight > 0;
          if (el.tagName === 'DIV') return el.offsetHeight > 0 && el.children.length > 0;
          return el.hasAttribute('data-rendered'); // fixture fallback
        });
        return { slots: containers.length, rendered: rendered.length };
      });
      adContainers.add(counts.slots); adRendered.add(counts.rendered);
      if (check(counts, { 'all ad slots rendered': c => c.slots > 0 && c.slots === c.rendered })) ok++;
    }
    if (ok === pages.length) visitOk.add(1);
  } finally { await page.close(); await ctx.close(); }
}
