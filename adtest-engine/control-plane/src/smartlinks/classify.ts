// Destination classification. Heuristic and explainable: every category comes with the
// signals that produced it. Reputation uses Google Safe Browsing v4 when a key is configured.

const CATEGORIES: [string, RegExp][] = [
  ['app_store', /^(apps\.apple\.com|play\.google\.com|itunes\.apple\.com)$/],
  ['sweepstakes', /sweepstake|you(?:'ve| have) won|claim (?:your )?prize|giveaway|spin the wheel/i],
  ['dating', /\bdating\b|singles near|meet (?:women|men|singles)|hookup/i],
  ['vpn_utility', /\bvpn\b|cleaner|antivirus|speed up your (?:phone|device)|battery saver/i],
  ['crypto_finance', /crypto|bitcoin|forex|trading platform|invest(?:ment)? (?:now|today)/i],
  ['gaming', /\bplay (?:now|free)\b|casino|slots|\bgame\b/i],
  ['ecommerce', /add to cart|free shipping|\bshop\b|checkout/i],
  ['software_download', /download (?:now|free)|\.apk\b|install (?:now|the app)/i],
  ['news_content', /<article|\bnews\b|breaking/i],
];
const PARKED = /domain (?:is )?for sale|buy this domain|parked free|sedoparking|this domain may be for sale/i;

export function classify(finalDomain: string | null, title: string | null, body: string) {
  const signals: string[] = [];
  if (!finalDomain) return { category: 'unreachable', signals };
  if (/^\d+\.\d+\.\d+\.\d+$/.test(finalDomain)) signals.push('ip_literal_host');
  if (finalDomain.includes('xn--')) signals.push('punycode_host');
  if (PARKED.test(body)) return { category: 'parked_domain', signals: [...signals, 'parked_text'] };
  const text = `${finalDomain} ${title ?? ''} ${body.replace(/<script[\s\S]*?<\/script>/gi, '').replace(/<[^>]+>/g, ' ').slice(0, 8000)}`;
  for (const [cat, re] of CATEGORIES) {
    const m = cat === 'app_store' ? (re.test(finalDomain) ? [finalDomain] : null) : re.exec(text);
    if (m) return { category: cat, signals: [...signals, `matched:${String(m[0]).slice(0, 40)}`] };
  }
  return { category: 'uncategorised', signals };
}

export async function reputation(url: string, apiKey?: string): Promise<{ verdict: 'clean' | 'flagged' | 'not_checked'; detail: string }> {
  if (!apiKey) return { verdict: 'not_checked', detail: 'SAFE_BROWSING_API_KEY not configured' };
  try {
    const r = await fetch(`https://safebrowsing.googleapis.com/v4/threatMatches:find?key=${apiKey}`, { method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ client: { clientId: 'adtest-engine', clientVersion: '1.0' }, threatInfo: {
        threatTypes: ['MALWARE', 'SOCIAL_ENGINEERING', 'UNWANTED_SOFTWARE', 'POTENTIALLY_HARMFUL_APPLICATION'],
        platformTypes: ['ANY_PLATFORM'], threatEntryTypes: ['URL'], threatEntries: [{ url }] } }) });
    if (!r.ok) return { verdict: 'not_checked', detail: `safe browsing HTTP ${r.status}` };
    const j = await r.json() as { matches?: { threatType: string }[] };
    return j.matches?.length ? { verdict: 'flagged', detail: j.matches.map(m => m.threatType).join(',') } : { verdict: 'clean', detail: 'safe browsing: no match' };
  } catch (e: any) { return { verdict: 'not_checked', detail: String(e?.message ?? e) }; }
}
