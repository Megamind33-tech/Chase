// k6 HTTP visit scenario (unmodified upstream k6). Config via env ADTEST_JOB (JSON).
import http from 'k6/http';
import { check, sleep } from 'k6';
import { Counter, Trend } from 'k6/metrics';
import { parseHTML } from 'k6/html';

const job = JSON.parse(__ENV.ADTEST_JOB);
const P = job.profile || {};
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
  const pages = (P.pages && P.pages.length) ? P.pages : [PATH0];
  let ok = 0;
  for (const path of pages) {
    const url = `${ORIGIN}${path}`;
    const res = http.get(withLab(url), { tags: { page: path } });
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
    slots.each((_, el) => {
      const r = http.post(job.collector, JSON.stringify({ run: job.runId, k: job.ingest_key, type: 'impression',
        placement: el.attributes()['data-ad-slot'].value, session: `${__VU}-${__ITER}`, webdriver: false }),
        { headers: { 'content-type': 'application/json' }, tags: { kind: 'synthetic_event' } });
      if (r.status === 200) synthImp.add(1); else synthFail.add(1);
    });
    sleep((P.think_time_s ?? 1) * (0.5 + Math.random()));
  }
  if (ok === pages.length) visitOk.add(1);
}
