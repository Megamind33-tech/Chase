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
const pick = arr => arr[Math.floor(Math.random() * arr.length)];

const REFERRERS = [
  'https://www.google.com/',
  'https://www.google.com/search?q=africa+news+today',
  'https://www.google.com/search?q=latest+news+africa',
  'https://www.facebook.com/',
  'https://www.twitter.com/',
  'https://www.reddit.com/',
  '', // direct navigation
  '', // direct navigation
];

const TIMEZONES = [
  'America/New_York', 'America/Chicago', 'America/Los_Angeles',
  'Europe/London', 'Europe/Paris', 'Africa/Nairobi', 'Africa/Lagos',
];

const vuContexts = new Map();

async function getOrCreateContext(vu, vp) {
  if (vuContexts.has(vu)) return vuContexts.get(vu);
  const isMobile = P.viewport === 'mobile';
  const ctx = await browser.newContext({
    viewport: vp,
    isMobile,
    userAgent: isMobile
      ? 'Mozilla/5.0 (iPhone; CPU iPhone OS 17_4 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.4 Mobile/15E148 Safari/604.1'
      : 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36',
    extraHTTPHeaders: {
      'Accept-Language': 'en-US,en;q=0.9',
      'Accept': 'text/html,application/xhtml+xml,application/xml;q=0.9,image/avif,image/webp,*/*;q=0.8',
    },
    locale: 'en-US',
    timezoneId: pick(TIMEZONES),
  });
  vuContexts.set(vu, ctx);
  return ctx;
}

async function humanScroll(page, vp) {
  const height = await page.evaluate(() => document.body.scrollHeight);
  if (height <= vp.height) return;
  const style = pick(['smooth_reader', 'section_jumper', 'methodical']);
  if (style === 'smooth_reader') {
    for (let y = 0; y < height; y += Math.round(vp.height * 0.55)) {
      await page.evaluate(y => window.scrollTo({ top: y, behavior: 'smooth' }), y);
      await sleep(rand(900, 2200));
    }
  } else if (style === 'section_jumper') {
    const positions = await page.evaluate(() =>
      [...document.querySelectorAll('h1,h2,h3,p')].map(el => el.getBoundingClientRect().top + window.scrollY));
    for (const pos of positions.slice(0, 7)) {
      await page.evaluate(y => window.scrollTo({ top: y, behavior: 'smooth' }), pos);
      await sleep(rand(1000, 2800));
    }
  } else {
    const step = Math.round(vp.height * 0.75);
    for (let y = 0; y < height; y += step) {
      await page.evaluate(y => window.scrollTo({ top: y, behavior: 'smooth' }), y);
      await sleep(rand(1500, 3200));
    }
  }
  // Real readers scroll back up sometimes
  if (Math.random() < 0.45) {
    await sleep(rand(600, 1200));
    await page.evaluate(() => window.scrollTo({ top: 0, behavior: 'smooth' }));
    await sleep(rand(800, 1500));
  }
}

async function humanMouse(page, vp) {
  const moves = 4 + Math.floor(Math.random() * 6);
  for (let i = 0; i < moves; i++) {
    const x = Math.round(rand(vp.width * 0.1, vp.width * 0.9));
    const y = Math.round(rand(vp.height * 0.1, vp.height * 0.85));
    await page.mouse.move(x, y, { steps: 8 + Math.floor(Math.random() * 10) });
    await sleep(rand(250, 700));
  }
}

async function browseInternalLink(page, vp) {
  try {
    const href = await page.evaluate((origin) => {
      const links = [...document.querySelectorAll('a[href]')]
        .filter(a => {
          try { return a.href.startsWith(origin) && a.href !== window.location.href && !a.href.includes('#'); }
          catch (_) { return false; }
        });
      if (!links.length) return null;
      return links[Math.floor(Math.random() * Math.min(links.length, 12))].href;
    }, ORIGIN);
    if (!href) return;
    await sleep(rand(600, 1500));
    const res = await page.goto(href, { waitUntil: 'networkidle' });
    if (!res || res.status() !== 200) return;
    await sleep(rand(1500, 3500));
    await humanMouse(page, vp);
    await humanScroll(page, vp);
  } catch (_) {}
}

export const options = {
  scenarios: { visits: { executor: 'shared-iterations', vus: job.vus, iterations: job.visits_target, maxDuration: `${job.duration_s}s`,
    options: { browser: { type: 'chromium', args: ['--no-sandbox', '--disable-blink-features=AutomationControlled'] } } } },
};

export default async function () {
  // Stagger VU starts so they don't all land simultaneously
  await sleep(rand(0, 4000));

  const vp = VIEWPORTS[P.viewport || 'desktop'];
  const ctx = await getOrCreateContext(__VU, vp);
  const page = await ctx.newPage();

  // Set a realistic referrer for this visit
  const referrer = pick(REFERRERS);
  if (referrer) {
    try { await page.setExtraHTTPHeaders({ 'Referer': referrer }); } catch (_) {}
  }

  try {
    visitAttempt.add(1);
    const pages = P.pages && P.pages.length ? P.pages : [PATH0];
    for (let pi = 0; pi < pages.length; pi++) {
      const path = pages[pi];
      // networkidle ensures analytics JS (GA, Blogger stats widget) has time to fire
      const res = await page.goto(`${ORIGIN}${path}`, { waitUntil: 'networkidle' });
      if (!res || res.status() !== 200) { pageFail.add(1); continue; }
      pageOk.add(1);

      // Dismiss cookie/consent banners
      try {
        const consentSelectors = [
          'button[id*="accept"]', 'button[class*="accept"]',
          'button[id*="consent"]', 'button[class*="consent"]',
          'button[id*="agree"]', 'button[class*="agree"]',
          '[aria-label*="Accept"]', '[aria-label*="Agree"]',
        ];
        for (const sel of consentSelectors) {
          const btn = await page.$(sel);
          if (btn) { await btn.click(); await sleep(700); break; }
        }
      } catch (_) {}

      // Initial pause — simulates user reading above the fold
      await sleep(rand(1200, 3000));
      await humanMouse(page, vp);
      await humanScroll(page, vp);

      // 55% chance to click through to another page on the same site
      if (Math.random() < 0.55) {
        await browseInternalLink(page, vp);
      }

      // Final dwell time before leaving
      await sleep(rand((P.session_s ?? 3) * 1000, (P.session_s ?? 3) * 2200));

      const counts = await page.evaluate(() => {
        const containers = document.querySelectorAll([
          'ins.adsbygoogle',
          'iframe[src*="googlesyndication.com"]',
          'iframe[src*="doubleclick.net"]',
          'iframe[src*="googleadservices.com"]',
          'div[id^="google_ads_iframe"]',
          'div[id^="div-gpt-ad"]',
          '[data-ad-slot]',
        ].join(','));
        const rendered = Array.from(containers).filter(el => {
          if (el.tagName === 'INS') return el.getAttribute('data-adsbygoogle-status') === 'done' && el.offsetHeight > 0;
          if (el.tagName === 'IFRAME') return el.offsetWidth > 0 && el.offsetHeight > 0;
          if (el.tagName === 'DIV') return el.offsetHeight > 0 && el.children.length > 0;
          return el.hasAttribute('data-rendered');
        });
        return { slots: containers.length, rendered: rendered.length };
      });
      adContainers.add(counts.slots); adRendered.add(counts.rendered);
      check(counts, { 'all ad slots rendered': c => c.slots > 0 && c.slots === c.rendered });
      visitOk.add(1);
    }
  } finally {
    await page.close();
    // Context stays open — cookies accumulate across iterations for this VU
  }
}
