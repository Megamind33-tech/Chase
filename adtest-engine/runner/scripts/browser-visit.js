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

const sleep = ms => new Promise(r => setTimeout(r, ms));
const rand = (min, max) => min + Math.random() * (max - min);

async function humanScroll(page, vp) {
  const height = await page.evaluate(() => document.body.scrollHeight);
  if (height <= vp.height) return;
  const styles = ['smooth_reader', 'section_jumper', 'methodical'];
  const style = styles[Math.floor(Math.random() * styles.length)];
  if (style === 'smooth_reader') {
    for (let y = 0; y < height; y += Math.round(vp.height * 0.6)) {
      await page.evaluate(y => window.scrollTo({ top: y, behavior: 'smooth' }), y);
      await sleep(rand(600, 1400));
    }
  } else if (style === 'section_jumper') {
    const positions = await page.evaluate(() =>
      [...document.querySelectorAll('h1,h2,h3')].map(el => el.getBoundingClientRect().top + window.scrollY));
    for (const pos of positions.slice(0, 5)) {
      await page.evaluate(y => window.scrollTo({ top: y, behavior: 'smooth' }), pos);
      await sleep(rand(800, 2000));
    }
  } else {
    const step = Math.round(vp.height * 0.8);
    for (let y = 0; y < height; y += step) {
      await page.evaluate(y => window.scrollTo({ top: y, behavior: 'smooth' }), y);
      await sleep(rand(1200, 2200));
    }
  }
}

async function humanMouse(page, vp) {
  const moves = 3 + Math.floor(Math.random() * 4);
  for (let i = 0; i < moves; i++) {
    const x = Math.round(rand(vp.width * 0.1, vp.width * 0.9));
    const y = Math.round(rand(vp.height * 0.1, vp.height * 0.7));
    await page.mouse.move(x, y, { steps: 5 + Math.floor(Math.random() * 6) });
    await sleep(rand(200, 600));
  }
}

export const options = {
  scenarios: { visits: { executor: 'shared-iterations', vus: job.vus, iterations: job.visits_target, maxDuration: `${job.duration_s}s`,
    options: { browser: { type: 'chromium', args: ['--no-sandbox', '--disable-blink-features=AutomationControlled'] } } } },
};

export default async function () {
  const vp = VIEWPORTS[P.viewport || 'desktop'];
  const ctx = await browser.newContext({ viewport: vp, isMobile: P.viewport === 'mobile',
    userAgent: P.viewport === 'mobile' ? 'Mozilla/5.0 (iPhone; CPU iPhone OS 17_4 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.4 Mobile/15E148 Safari/604.1' : 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36' });
  const page = await ctx.newPage();
  try {
    visitAttempt.add(1);
    const internalVisitorId = `synthetic-${job.runId}-${__VU}-${__ITER}`;
    console.log(`AdTest internal synthetic visit ${internalVisitorId}`);
    const pages = P.pages && P.pages.length ? P.pages : [PATH0];
    for (let pi = 0; pi < pages.length; pi++) {
      const path = pages[pi];
      // Target receives only its configured URL; internal IDs and collector credentials stay private.
      const res = await page.goto(`${ORIGIN}${path}`, { waitUntil: 'load' });
      if (!res || res.status() !== 200) { pageFail.add(1); continue; }
      pageOk.add(1);
      await sleep(rand(400, 900));
      await humanMouse(page, vp);
      await humanScroll(page, vp);
      await sleep(rand((P.session_s ?? 2) * 800, (P.session_s ?? 2) * 1200));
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
      check(counts, { 'all ad slots rendered': c => c.slots > 0 && c.slots === c.rendered });
    }

  } finally { await page.close(); await ctx.close(); }
}
