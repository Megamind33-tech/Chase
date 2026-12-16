// Smartlink Analyst: answers operational questions strictly from stored checks, alerts and
// imported reports. Each answer is a fixed, auditable SQL query; the reply includes the evidence
// rows it was computed from. If there is no evidence, it says so instead of guessing.
import { reportingDiscrepancies } from './service';

type Env = { DB: D1Database; JOBS: Queue<any> };
type Answer = { intent: string; answer: string; evidence: any[]; query_window: string };
const ago = (ms: number) => new Date(Date.now() - ms).toISOString();

const LATEST = `SELECT s.id, s.url, s.provider, s.campaign, c.outcome, c.final_domain, c.final_url, c.total_ms, c.ts, c.error
  FROM smartlinks s JOIN smartlink_checks c ON c.id = (SELECT id FROM smartlink_checks WHERE link_id=s.id ORDER BY id DESC LIMIT 1) WHERE s.enabled=1`;

const INTENTS: { id: string; match: RegExp; run: (env: Env) => Promise<Answer> }[] = [
  { id: 'unavailable', match: /unavailable|down|broken|not working|failing now/i, async run(env) {
    const rows = (await env.DB.prepare(`${LATEST} AND c.outcome != 'ok'`).all<any>()).results;
    return { intent: 'unavailable', query_window: 'latest check per enabled link', evidence: rows,
      answer: rows.length ? `${rows.length} link(s) are unavailable on their latest check: ${rows.map(r => `${r.provider} ${r.url} (${r.outcome}${r.error ? `: ${r.error}` : ''})`).join('; ')}.` : 'No enabled link failed its latest check.' }; } },
  { id: 'destination_changed', match: /chang\w* destination|destination chang|redirect.*chang/i, async run(env) {
    const rows = (await env.DB.prepare(`SELECT a.created_at, s.provider, s.url, a.message, a.resolved_at FROM alerts a JOIN smartlinks s ON s.id=a.link_id
      WHERE a.type='destination_change' ORDER BY a.id DESC LIMIT 50`).all<any>()).results;
    return { intent: 'destination_changed', query_window: 'all destination_change alerts', evidence: rows,
      answer: rows.length ? rows.map(r => `${r.provider} ${r.url}: ${r.message}${r.resolved_at ? ' (accepted)' : ''}`).join('\n') : 'No destination changes have been detected.' }; } },
  { id: 'provider_failure_rate', match: /provider.*(fail|error|reliab)|highest failure/i, async run(env) {
    const rows = (await env.DB.prepare(`SELECT s.provider, COUNT(*) checks, SUM(c.outcome!='ok') failures, ROUND(100.0*SUM(c.outcome!='ok')/COUNT(*),1) failure_pct
      FROM smartlink_checks c JOIN smartlinks s ON s.id=c.link_id WHERE c.ts > ? AND c.outcome!='blocked_by_robots' GROUP BY s.provider ORDER BY failure_pct DESC`).bind(ago(7 * 864e5)).all<any>()).results;
    return { intent: 'provider_failure_rate', query_window: 'last 7 days', evidence: rows,
      answer: rows.length ? `Failure rate by provider (last 7 days): ${rows.map(r => `${r.provider} ${r.failure_pct}% (${r.failures}/${r.checks})`).join(', ')}.` : 'No checks recorded in the last 7 days.' }; } },
  { id: 'slow', match: /slow|latenc/i, async run(env) {
    const rows = (await env.DB.prepare(`SELECT c.final_domain, COUNT(*) checks, CAST(AVG(c.total_ms) AS INT) avg_ms, MAX(c.total_ms) max_ms
      FROM smartlink_checks c WHERE c.outcome='ok' AND c.ts > ? GROUP BY c.final_domain ORDER BY avg_ms DESC`).bind(ago(7 * 864e5)).all<any>()).results;
    const all = rows.map(r => r.avg_ms).sort((a, b) => a - b); const med = all[Math.floor(all.length / 2)] ?? 0;
    const slow = rows.filter(r => r.avg_ms > Math.max(2 * med, 1000));
    return { intent: 'slow', query_window: 'successful checks, last 7 days', evidence: rows,
      answer: !rows.length ? 'No successful checks to measure yet.' : slow.length ? `Unusually slow destinations (avg > 2× the ${med} ms median and > 1 s): ${slow.map(r => `${r.final_domain} avg ${r.avg_ms} ms`).join(', ')}.` : `No destination is unusually slow; median of destination averages is ${med} ms.` }; } },
  { id: 'investigate', match: /investigat|attention|priorit|need.*(look|check)/i, async run(env) {
    const rows = (await env.DB.prepare(`SELECT a.severity, a.type, COALESCE(s.provider, a.provider) provider, s.url, a.message, a.recommendation, a.created_at
      FROM alerts a LEFT JOIN smartlinks s ON s.id=a.link_id WHERE a.resolved_at IS NULL
      ORDER BY CASE a.severity WHEN 'critical' THEN 0 WHEN 'warning' THEN 1 ELSE 2 END, a.id DESC`).all<any>()).results;
    return { intent: 'investigate', query_window: 'open alerts', evidence: rows,
      answer: rows.length ? rows.map(r => `[${r.severity}] ${r.provider ?? ''} ${r.url ?? ''} — ${r.message}. Action: ${r.recommendation}`).join('\n') : 'Nothing needs investigation: there are no open alerts.' }; } },
  { id: 'since_yesterday', match: /yesterday|since|what changed|last 24/i, async run(env) {
    const since = ago(864e5);
    const alerts = (await env.DB.prepare(`SELECT a.created_at, a.severity, a.type, a.message FROM alerts a WHERE a.created_at > ? ORDER BY a.id`).bind(since).all<any>()).results;
    const cmp = (await env.DB.prepare(`SELECT s.provider, s.url,
        (SELECT ROUND(100.0*AVG(outcome='ok'),1) FROM smartlink_checks WHERE link_id=s.id AND ts > ?) avail_24h,
        (SELECT ROUND(100.0*AVG(outcome='ok'),1) FROM smartlink_checks WHERE link_id=s.id AND ts BETWEEN ? AND ?) avail_prev_24h
      FROM smartlinks s`).bind(since, ago(2 * 864e5), since).all<any>()).results.filter(r => r.avail_24h != null && r.avail_prev_24h != null && r.avail_24h !== r.avail_prev_24h);
    return { intent: 'since_yesterday', query_window: 'last 24 h vs previous 24 h', evidence: [...alerts, ...cmp],
      answer: !alerts.length && !cmp.length ? 'No new alerts and no availability changes in the last 24 hours (or no data for the previous day).'
        : [`${alerts.length} new alert(s) in 24 h${alerts.length ? ': ' + alerts.map(a => `${a.type} (${a.severity})`).join(', ') : ''}.`,
           ...cmp.map(r => `${r.provider} ${r.url}: availability ${r.avail_prev_24h}% → ${r.avail_24h}%`)].join('\n') }; } },
  { id: 'reporting_discrepancy', match: /discrepan|reporting|revenue|campaign/i, async run(env) {
    const found = await reportingDiscrepancies(env);
    return { intent: 'reporting_discrepancy', query_window: 'last 8 imported report days vs link availability (48 h)', evidence: found,
      answer: found.length ? found.map(f => f.type === 'reporting_gap' ? `${f.network}: links are monitored but no provider report has been imported.`
        : `${f.network}: ${f.reported} impressions on ${f.date} vs ${f.baseline_avg} average while links were ${f.link_availability}% available.`).join('\n')
        : 'No genuine reporting discrepancies: either reports match link health or no linked provider reports exist yet.' }; } },
];

export const SUGGESTED = ['Which links are currently unavailable?', 'Which links have changed destination?', 'Which providers have the highest failure rate?',
  'Which destinations are unusually slow?', 'Which links need investigation?', 'What changed since yesterday?', 'Which campaigns have genuine reporting discrepancies?'];

export async function ask(env: Env, question: string): Promise<Answer> {
  const it = INTENTS.find(i => i.match.test(question));
  if (!it) return { intent: 'unknown', query_window: '-', evidence: [], answer: `I can only answer from collected monitoring evidence. Try: ${SUGGESTED.join(' / ')}` };
  return it.run(env);
}
