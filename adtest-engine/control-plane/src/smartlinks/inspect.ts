// Redirect inspection engine. Follows HTTP redirects (and <meta refresh>, which is a declarative
// redirect) one hop at a time with redirect:'manual', so every hop is recorded.
// It does NOT execute JavaScript, submit forms, click anything or load sub-resources.
// JS-driven redirects are detected and reported, not followed.

export const MONITOR_UA = 'AdTestEngine-SmartlinkMonitor/1.0 (+monitoring; no-js; no-clicks)';
export const MAX_HOPS = 10;

export interface Hop { n: number; url: string; domain: string; status: number | null; latency_ms: number; kind: 'http' | 'meta_refresh' | 'js_detected' | 'final'; location_header: string | null }
export interface Inspection {
  outcome: 'ok' | 'broken' | 'loop' | 'too_many_hops' | 'ssl_error' | 'network_error' | 'timeout';
  hops: Hop[]; total_ms: number; final_url: string | null; final_domain: string | null; final_status: number | null;
  ssl_ok: boolean | null; title: string | null; page_bytes: number | null; body_sample: string; error: string | null;
  chain_signature: string;
}

export const domainOf = (u: string) => { try { return new URL(u).hostname.toLowerCase(); } catch { return ''; } };

function metaRefresh(html: string, base: string): string | null {
  const m = /<meta[^>]+http-equiv=["']?refresh["']?[^>]*content=["']?\s*\d+\s*;\s*url=([^"'>\s]+)/i.exec(html);
  if (!m) return null;
  try { return new URL(m[1].replace(/&amp;/g, '&'), base).toString(); } catch { return null; }
}
const jsRedirect = (html: string) => /(?:window\.|document\.|top\.)?location(?:\.href)?\s*=|location\.(?:replace|assign)\s*\(/i.test(html);

export async function inspect(startUrl: string, opts: { timeoutMs?: number; fetcher?: typeof fetch } = {}): Promise<Inspection> {
  const f = opts.fetcher ?? fetch;
  const hops: Hop[] = []; const seen = new Set<string>();
  const t0 = Date.now(); let url = startUrl; let sslOk: boolean | null = null;
  const done = (outcome: Inspection['outcome'], extra: Partial<Inspection> = {}): Inspection => {
    const last = hops.at(-1);
    return { outcome, hops, total_ms: Date.now() - t0, final_url: last?.url ?? null, final_domain: last?.domain ?? null,
      final_status: last?.status ?? null, ssl_ok: sslOk, title: null, page_bytes: null, body_sample: '', error: null,
      chain_signature: hops.map(h => `${h.domain}:${h.status ?? 'x'}`).join('>'), ...extra };
  };

  for (let n = 0; n <= MAX_HOPS; n++) {
    if (seen.has(url)) { hops.push({ n, url, domain: domainOf(url), status: null, latency_ms: 0, kind: 'http', location_header: null }); return done('loop', { error: `redirect loop back to ${url}` }); }
    if (n === MAX_HOPS) return done('too_many_hops', { error: `more than ${MAX_HOPS} redirects` });
    seen.add(url);
    const h0 = Date.now(); let res: Response;
    try {
      res = await f(url, { method: 'GET', redirect: 'manual', headers: { 'user-agent': MONITOR_UA, accept: 'text/html,*/*;q=0.5' },
        signal: AbortSignal.timeout(opts.timeoutMs ?? 10000) });
    } catch (e: any) {
      const msg = String(e?.message ?? e);
      hops.push({ n, url, domain: domainOf(url), status: null, latency_ms: Date.now() - h0, kind: 'final', location_header: null });
      if (/timeout|abort/i.test(msg)) return done('timeout', { error: msg });
      if (/ssl|tls|certificate|handshake/i.test(msg)) { sslOk = false; return done('ssl_error', { error: msg }); }
      return done('network_error', { error: msg });
    }
    if (url.startsWith('https:')) sslOk = sslOk === false ? false : true;   // TLS handshake succeeded (Workers validate certs)
    const latency = Date.now() - h0; const loc = res.headers.get('location');
    if (res.status >= 300 && res.status < 400 && loc) {
      hops.push({ n, url, domain: domainOf(url), status: res.status, latency_ms: latency, kind: 'http', location_header: loc });
      await res.body?.cancel();
      try { url = new URL(loc, url).toString(); } catch { return done('broken', { error: `invalid Location header: ${loc}` }); }
      continue;
    }
    // Terminal response: read at most 256 KB of HTML for meta-refresh / title / classification.
    const ct = res.headers.get('content-type') ?? '';
    let body = '';
    if (/html|text/.test(ct) && res.body) {
      const reader = res.body.getReader(); const dec = new TextDecoder(); let bytes = 0;
      while (bytes < 262144) { const { done: d, value } = await reader.read(); if (d) break; bytes += value.length; body += dec.decode(value, { stream: true }); }
      await reader.cancel().catch(() => {});
    } else await res.body?.cancel();
    const meta = res.status === 200 ? metaRefresh(body, url) : null;
    if (meta) { hops.push({ n, url, domain: domainOf(url), status: res.status, latency_ms: latency, kind: 'meta_refresh', location_header: meta }); url = meta; continue; }
    const js = res.status === 200 && jsRedirect(body);
    hops.push({ n, url, domain: domainOf(url), status: res.status, latency_ms: latency, kind: js ? 'js_detected' : 'final', location_header: null });
    const title = /<title[^>]*>([^<]{0,200})/i.exec(body)?.[1]?.trim() ?? null;
    return done(res.status >= 200 && res.status < 400 ? 'ok' : 'broken',
      { title, page_bytes: body.length, body_sample: body.slice(0, 20000), error: res.status >= 400 ? `destination returned HTTP ${res.status}` : js ? 'page uses a JavaScript redirect (detected, not followed)' : null });
  }
  return done('too_many_hops');
}

// ---- robots.txt (RFC 9309 subset: groups, Allow/Disallow, longest match wins) ----
export function robotsAllows(robots: string, ua: string, path: string): boolean {
  const groups: { agents: string[]; rules: { allow: boolean; p: string }[] }[] = [];
  let cur: (typeof groups)[0] | null = null; let lastWasAgent = false;
  for (const raw of robots.split(/\r?\n/)) {
    const line = raw.replace(/#.*/, '').trim(); const i = line.indexOf(':'); if (i < 0) continue;
    const k = line.slice(0, i).trim().toLowerCase(), v = line.slice(i + 1).trim();
    if (k === 'user-agent') { if (!cur || !lastWasAgent) { cur = { agents: [], rules: [] }; groups.push(cur); } cur.agents.push(v.toLowerCase()); lastWasAgent = true; }
    else { lastWasAgent = false; if (cur && (k === 'allow' || k === 'disallow') && v) cur.rules.push({ allow: k === 'allow', p: v }); }
  }
  const token = ua.split('/')[0].toLowerCase();
  const g = groups.find(x => x.agents.some(a => a !== '*' && token.startsWith(a))) ?? groups.find(x => x.agents.includes('*'));
  if (!g) return true;
  let best: { allow: boolean; p: string } | null = null;
  for (const r of g.rules) {
    const re = new RegExp('^' + r.p.replace(/[.+?^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '.*').replace(/\\\$$/, '$'));
    if (re.test(path) && (!best || r.p.length > best.p.length || (r.p.length === best.p.length && r.allow))) best = r;
  }
  return best ? best.allow : true;
}
