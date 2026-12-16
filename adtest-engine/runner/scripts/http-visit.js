// k6 HTTP visit scenario (unmodified upstream k6). Config via env ADTEST_JOB (JSON).
import http from 'k6/http';
import { check, sleep } from 'k6';
import { Counter, Trend } from 'k6/metrics';
import { parseHTML } from 'k6/html';

const job = JSON.parse(__ENV.ADTEST_JOB);
const P = job.profile || {};
// Visitor identity pool: each VU picks a unique identity
const visitors = __ENV.ADTEST_VISITORS ? JSON.parse(open(__ENV.ADTEST_VISITORS)) : [];
function myIdentity() { return visitors[(__VU - 1) % (visitors.length || 1)] || null; }
const pageOk = new Counter('adtest_page_ok'), pageFail = new Counter('adtest_page_fail');
const adContainers = new Counter('adtest_ad_containers'), adReqFail = new Counter('adtest_ad_request_failures');
const synthImp = new Counter('adtest_synthetic_impressions'), synthFail = new Counter('adtest_synthetic_ingest_failures');
const pageTime = new Trend('adtest_page_load_ms', true);
const visitOk = new Counter('adtest_visit');
// k6 has no WHATWG URL global; minimal origin/path helpers.
const ORIGIN = job.target_url.match(/^https?:\/\/[^/]+/)[0];
const PATH0 = job.target_url.slice(ORIGIN.length) || '/';
const resolve = src => /^https?:/.test(src) ? src : src.startsWith('/') ? ORIGIN + src : ORIGIN + '/' + src;

export const options = {
  scenarios: { visits: { executor: 'shared-iterations', vus: job.vus, iterations: job.visits_target, maxDuration: `${job.duration_s}s` } },
  summaryTrendStats: ['avg', 'p(50)', 'p(95)', 'max'],
  userAgent: `AdTestEngine-k6/1.0 (synthetic; +run ${job.runId})`,
};

function withLab(url) {
  if (!P.lab_params) return url;
  const u = url + (url.includes('?') ? '&' : '?');
  return `${u}latency=${P.latency_ms || 0}&fail_rate=${P.error_injection_rate || 0}`;
}

export default function () {
  const me = myIdentity();
  const pages = (P.pages && P.pages.length) ? P.pages : [PATH0];
  // Each visitor may visit fewer pages based on their max_pages_per_visit
  const maxPages = me ? Math.min(pages.length, me.behavior.max_pages_per_visit) : pages.length;
  const visitPages = pages.slice(0, maxPages);
  // Visitor-specific headers (locale, viewport hints)
  const vHeaders = me ? {
    'Accept-Language': me.locale.replace('-', '_') + ',' + me.locale.split('-')[0] + ';q=0.9,en;q=0.5',
    'Sec-CH-UA-Mobile': me.device_type === 'mobile' ? '?1' : '?0',
  } : {};
  let ok = 0;
  for (let pi = 0; pi < visitPages.length; pi++) {
    const path = visitPages[pi];
    // Bounce check: visitor may leave after first page
    if (me && pi === 0 && Math.random() < me.behavior.bounce_probability && visitPages.length > 1) {
      visitOk.add(0); return; // bounced
    }
    const url = `${ORIGIN}${path}`;
    const res = http.get(withLab(url), { headers: vHeaders, tags: { page: path } });
    pageTime.add(res.timings.duration);
    if (!check(res, { 'page 200': r => r.status === 200 })) { pageFail.add(1); continue; }
    pageOk.add(1); ok++;
    const doc = parseHTML(res.body);
    const slots = doc.find('[data-ad-slot]');
    adContainers.add(slots.size());
    // ad request = fetch the (lab) ad tag scripts referenced by the page
    doc.find('script[src]').each((_, s) => {
      const src = s.attributes().src && s.attributes().src.value;
      if (src && new RegExp(P.ad_request_pattern || 'adtag').test(src)) {
        const r = http.get(resolve(src), { tags: { kind: 'ad_request' } });
        if (r.status !== 200) adReqFail.add(1);
      }
    });
    // Synthetic impression pipeline: one event per slot, sent ONLY to our collector.
    const visitorId = me ? me.id : `${__VU}-${__ITER}`;
    slots.each((_, el) => {
      const r = http.post(job.collector, JSON.stringify({ run: job.runId, k: job.ingest_key, type: 'impression',
        placement: el.attributes()['data-ad-slot'].value, session: visitorId,
        visitor: me ? { id: me.id, locale: me.locale, device: me.device_type, persona: me.personality_hash } : null,
        webdriver: false }),
        { headers: { 'content-type': 'application/json' }, tags: { kind: 'synthetic_event' } });
      if (r.status === 200) synthImp.add(1); else synthFail.add(1);
    });
    // Visitor-specific think time with variance
    const baseThink = me ? me.behavior.dwell_time_base_s : (P.think_time_s ?? 1);
    const variance = me ? me.behavior.dwell_variance : 0.5;
    const thinkSec = baseThink * (1 - variance + Math.random() * 2 * variance);
    // Idle pause: some visitors get distracted
    const idleSec = (me && Math.random() < me.behavior.idle_pause_probability) ? me.behavior.idle_pause_duration_s * (0.5 + Math.random()) : 0;
    sleep(Math.max(0.3, thinkSec + idleSec));
  }
  if (ok === pages.length) visitOk.add(1);
}
