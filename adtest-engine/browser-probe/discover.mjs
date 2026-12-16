#!/usr/bin/env node
// Smartlink discovery with Crawlee (PlaywrightCrawler) on a site the operator is authorised to crawl.
// Policy: robots.txt respected, same-hostname only, hard page cap, labelled UA, NO fingerprint
// generation (Crawlee's default is on; disabled here deliberately). Outbound links that match the
// provider patterns become smartlink candidates; they are not visited by the crawler.
//   node discover.mjs <start-url> --pattern '/sl/' [--max 50] [--register --provider X]
import { PlaywrightCrawler, Configuration, playwrightBrowserPool, log } from 'crawlee';
import { chromium } from 'playwright';
import { FetchHttpClient } from '@crawlee/http-client';

// Crawlee's default HTTP client (used for robots.txt) impersonates a desktop browser.
// Replace it with plain fetch carrying our automation label.
class LabelledHttpClient extends FetchHttpClient {
  constructor(ua) { super(); this.ua = ua; }
  async sendRequest(request, options) {
    request.headers.set('user-agent', this.ua); request.headers.set('x-adtest-synthetic', 'discovery');
    return super.sendRequest(request, options);
  }
}

const LABEL = 'AdTestEngine-Discovery/1.0 (+automated crawl)';
export async function discover(startUrl, { patterns, max = 500, concurrency = 8, perMinute = 120 } = {}) {
  const b = await chromium.launch(); const ua = `${await (await b.newPage()).evaluate(() => navigator.userAgent)} ${LABEL}`; await b.close();
  const start = new URL(startUrl); const res = { pages: [], candidates: new Map(), external: new Set(), skipped_by_robots: [] };
  const crawler = new PlaywrightCrawler({
    httpClient: new LabelledHttpClient(LABEL),
    maxRequestsPerCrawl: max, maxConcurrency: concurrency, maxRequestsPerMinute: perMinute, respectRobotsTxtFile: { userAgent: LABEL.split('/')[0] },
    onSkippedRequest: (a) => { if (a?.reason === 'robotsTxt') res.skipped_by_robots.push(a.url ?? a.request?.url); },
    // Crawlee v4: fingerprints are configured on the pool. Disabled: we label, we do not impersonate.
    browserPool: playwrightBrowserPool({ useFingerprints: false,
      launchContext: { userAgent: ua, launchOptions: { args: ['--proxy-bypass-list=<-loopback>'] } } }),
    preNavigationHooks: [async ({ page }) => { await page.setExtraHTTPHeaders({ 'X-AdTest-Synthetic': 'discovery' }); }],
    postNavigationHooks: [],
    async requestHandler({ request, page, enqueueLinks }) {
      res.pages.push({ url: request.loadedUrl, title: await page.title() });
      const links = await page.$$eval('a[href]', as => as.map(a => ({ href: a.href, text: (a.textContent || '').trim().slice(0, 80) })));
      for (const l of links) {
        let u; try { u = new URL(l.href); } catch { continue; }
        if (u.hostname === start.hostname) continue;
        if (patterns.some(p => l.href.includes(p))) {
          const key = u.origin + u.pathname;                                    // de-duplicate sub-id variants
          const c = res.candidates.get(key) ?? { url: l.href, variants: new Set(), found_on: new Set(), anchor_texts: new Set() };
          c.variants.add(l.href); c.found_on.add(request.loadedUrl); c.anchor_texts.add(l.text); res.candidates.set(key, c);
        } else res.external.add(u.hostname);
      }
      await enqueueLinks({ strategy: 'same-hostname' });
    },
  }, new Configuration({ persistStorage: false }));
  await crawler.run([startUrl]);
  return { pages: res.pages, skipped_by_robots: res.skipped_by_robots, external_domains: [...res.external],
    candidates: [...res.candidates.values()].map(c => ({ url: c.url, variants: [...c.variants], found_on: [...c.found_on], anchor_texts: [...c.anchor_texts] })) };
}

if (import.meta.url === `file://${process.argv[1]}`) {
  log.setLevel(log.LEVELS.ERROR);
  const opt = k => { const i = process.argv.indexOf(`--${k}`); return i > 0 ? process.argv[i + 1] : undefined; };
  const patterns = (opt('pattern') ?? '').split(',').filter(Boolean);
  const out = await discover(process.argv[2], { patterns, max: +(opt('max') ?? 500), concurrency: +(opt('concurrency') ?? 8), perMinute: +(opt('per-minute') ?? 120) });
  if (process.argv.includes('--register')) {
    const cp = process.env.CONTROL_PLANE_URL; let cookie = '';
    const r = await fetch(cp + '/api/login', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ password: process.env.ADMIN_PASSWORD }) });
    cookie = r.headers.get('set-cookie').split(';')[0];
    for (const c of out.candidates) {
      const j = await (await fetch(cp + '/api/smartlinks', { method: 'POST', headers: { 'content-type': 'application/json', cookie },
        body: JSON.stringify({ url: c.url, provider: opt('provider') ?? 'discovered', labels: ['discovered'], notes: `found on ${c.found_on.join(', ')}` }) })).json();
      c.registered_id = j.id;
    }
  }
  console.log(JSON.stringify(out, null, 1));
}
