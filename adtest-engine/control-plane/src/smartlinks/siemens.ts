// Optional Siemens Link Checker Service adapter.
// Siemens supplies cached, optimized HTTP link checks; Chase's native inspector remains
// authoritative for hop-by-hop history, meta refresh and browser-probe correlation.
export type SiemensCheck = {
  status: 'ok' | 'broken' | 'unknown' | 'unavailable';
  http_status: number | null;
  error: string | null;
  checked_at: string;
  service_url: string;
};

type SiemensEnv = {
  SIEMENS_LINK_CHECKER_URL?: string;
  SIEMENS_LINK_CHECKER_TOKEN?: string;
};

export async function checkWithSiemens(url: string, env: SiemensEnv): Promise<SiemensCheck | null> {
  const base = env.SIEMENS_LINK_CHECKER_URL?.trim();
  if (!base) return null;
  const checked_at = new Date().toISOString();
  let endpoint: URL;
  try {
    endpoint = new URL('/checkUrls', base);
    const local = ['localhost', '127.0.0.1', '[::1]'].includes(endpoint.hostname);
    if (endpoint.protocol !== 'https:' && !(local && endpoint.protocol === 'http:')) {
      throw new Error('Siemens endpoint must use HTTPS (HTTP is allowed only for localhost)');
    }
  } catch (e) {
    return { status: 'unavailable', http_status: null, error: String((e as Error).message ?? e), checked_at, service_url: base };
  }

  try {
    const headers: Record<string, string> = { 'content-type': 'application/json', accept: 'application/json' };
    if (env.SIEMENS_LINK_CHECKER_TOKEN) headers.authorization = `Bearer ${env.SIEMENS_LINK_CHECKER_TOKEN}`;
    const response = await fetch(endpoint, {
      method: 'POST',
      headers,
      body: JSON.stringify({ urls: [{ url, context: 'chase-smartlink' }] }),
      signal: AbortSignal.timeout(10000),
    });
    if (!response.ok) {
      return { status: 'unavailable', http_status: response.status, error: `Siemens checker returned HTTP ${response.status}`, checked_at, service_url: endpoint.toString() };
    }
    const payload = await response.json() as any;
    const result = Array.isArray(payload?.urls)
      ? payload.urls.find((item: any) => item?.context === 'chase-smartlink') ?? payload.urls[0]
      : null;
    if (!result || !['ok', 'broken'].includes(result.status)) {
      return { status: 'unknown', http_status: Number.isFinite(result?.http_status) ? result.http_status : null,
        error: result?.error || 'Siemens returned no recognized URL result', checked_at, service_url: endpoint.toString() };
    }
    return { status: result.status, http_status: Number.isFinite(result.http_status) ? result.http_status : null,
      error: result.error || null, checked_at, service_url: endpoint.toString() };
  } catch (e) {
    return { status: 'unavailable', http_status: null, error: String((e as Error).message ?? e), checked_at, service_url: endpoint.toString() };
  }
}
