// Proxy manager: fetches, health-checks and rotates outbound proxies.
// Sources: local proxies.txt + TheSpeedX GitHub lists + ProxyScrape API.
// Blacklist persisted to proxy-blacklist.json (consecutive failures >= BLACKLIST_STRIKES).
import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const BLACKLIST_FILE = process.env.PROXY_BLACKLIST_FILE || path.join(here, 'proxy-blacklist.json');
const LOCAL_FILE = process.env.PROXY_LIST_FILE || path.join(here, 'proxies.txt');
const BLACKLIST_STRIKES = 3;   // consecutive failures before blacklist
const CHECK_TIMEOUT_MS = 3000; // TCP connect timeout
const REFRESH_INTERVAL_MS = 60 * 60 * 1000; // re-fetch sources every hour
const log = (...a) => console.log(new Date().toISOString(), '[proxy]', ...a);

// Remote sources — plain text, one proxy per line (host:port or scheme://host:port)
const SOURCES = [
  { name: 'TheSpeedX-http',   url: 'https://raw.githubusercontent.com/TheSpeedX/PROXY-List/master/http.txt',   scheme: 'http' },
  { name: 'TheSpeedX-socks4', url: 'https://raw.githubusercontent.com/TheSpeedX/PROXY-List/master/socks4.txt', scheme: 'socks4' },
  { name: 'TheSpeedX-socks5', url: 'https://raw.githubusercontent.com/TheSpeedX/PROXY-List/master/socks5.txt', scheme: 'socks5' },
  { name: 'clarketm-http',    url: 'https://raw.githubusercontent.com/clarketm/proxy-list/master/proxy-list-raw.txt', scheme: 'http' },
  { name: 'proxyscrape-http', url: 'https://api.proxyscrape.com/v3/free-proxy-list/get?request=displayproxies&protocol=http&timeout=5000&simplified=true', scheme: 'http' },
  { name: 'proxyscrape-s5',   url: 'https://api.proxyscrape.com/v3/free-proxy-list/get?request=displayproxies&protocol=socks5&timeout=5000&simplified=true', scheme: 'socks5' },
];

// Normalise a raw line to a full URL string
function normalise(raw, defaultScheme = 'http') {
  raw = raw.trim();
  if (!raw || raw.startsWith('#')) return null;
  if (/^(http|https|socks4|socks5):\/\//i.test(raw)) return raw;
  // bare host:port
  if (/^\d{1,3}(\.\d{1,3}){3}:\d+$/.test(raw)) return `${defaultScheme}://${raw}`;
  return null;
}

// Parse host/port from a proxy URL for TCP check
function hostPort(proxyUrl) {
  try {
    const u = new URL(proxyUrl);
    return { host: u.hostname, port: parseInt(u.port, 10) || 80 };
  } catch { return null; }
}

// Quick TCP reachability check
function tcpCheck(host, port) {
  return new Promise(resolve => {
    const sock = new net.Socket();
    const done = ok => { sock.destroy(); resolve(ok); };
    sock.setTimeout(CHECK_TIMEOUT_MS);
    sock.once('connect', () => done(true));
    sock.once('timeout', () => done(false));
    sock.once('error', () => done(false));
    sock.connect(port, host);
  });
}

// Fetch a remote source, return array of normalised proxy URLs
async function fetchSource(src) {
  try {
    const r = await fetch(src.url, { signal: AbortSignal.timeout(15000) });
    if (!r.ok) return [];
    const text = await r.text();
    return text.split('\n').map(l => normalise(l, src.scheme)).filter(Boolean);
  } catch (e) {
    log(`fetch ${src.name} failed: ${e.message}`);
    return [];
  }
}

// Load local proxies.txt
function loadLocal() {
  if (!fs.existsSync(LOCAL_FILE)) return [];
  return fs.readFileSync(LOCAL_FILE, 'utf8').split('\n')
    .map(l => normalise(l, 'http')).filter(Boolean);
}

// Persist / load blacklist { url -> { strikes, blacklistedAt } }
function loadBlacklist() {
  try { return JSON.parse(fs.readFileSync(BLACKLIST_FILE, 'utf8')); } catch { return {}; }
}
function saveBlacklist(bl) {
  try { fs.writeFileSync(BLACKLIST_FILE, JSON.stringify(bl, null, 2)); } catch { /* non-fatal */ }
}

// Fisher-Yates shuffle in-place
function shuffle(arr) {
  for (let i = arr.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    [arr[i], arr[j]] = [arr[j], arr[i]];
  }
  return arr;
}

// ─── State ────────────────────────────────────────────────────────────────────
let pool = [];        // current live pool (shuffled, deduped, not blacklisted)
let poolIndex = 0;
let blacklist = loadBlacklist();
const failureCount = new Map(); // in-memory consecutive failure count

// Remove old blacklist entries (> 24 h) so proxies get a second chance
function pruneBlacklist() {
  const cutoff = Date.now() - 24 * 60 * 60 * 1000;
  let changed = false;
  for (const [k, v] of Object.entries(blacklist)) {
    if (v.blacklistedAt < cutoff) { delete blacklist[k]; changed = true; }
  }
  if (changed) saveBlacklist(blacklist);
}

// Build pool from all sources, skip blacklisted, run TCP health checks in batches
async function refresh() {
  pruneBlacklist();
  log('refreshing proxy pool from all sources…');
  const [local, ...remote] = await Promise.all([
    Promise.resolve(loadLocal()),
    ...SOURCES.map(fetchSource),
  ]);
  const seen = new Set();
  const candidates = [];
  for (const url of [...local, ...remote.flat()]) {
    if (!seen.has(url)) { seen.add(url); candidates.push(url); }
  }
  log(`${candidates.length} unique proxies before health check (${Object.keys(blacklist).length} blacklisted)`);

  // Filter out blacklisted
  const toCheck = candidates.filter(u => !blacklist[u]);

  // TCP-check in parallel batches of 200
  const alive = [];
  const BATCH = 200;
  for (let i = 0; i < toCheck.length; i += BATCH) {
    const batch = toCheck.slice(i, i + BATCH);
    const results = await Promise.all(batch.map(async url => {
      const hp = hostPort(url);
      if (!hp) return null;
      const ok = await tcpCheck(hp.host, hp.port);
      return ok ? url : null;
    }));
    alive.push(...results.filter(Boolean));
  }

  pool = shuffle(alive);
  poolIndex = 0;
  log(`pool ready: ${pool.length} alive proxies (checked ${toCheck.length}, skipped ${candidates.length - toCheck.length} blacklisted)`);
}

// ─── Public API ───────────────────────────────────────────────────────────────

/** Pick the next proxy from the pool. Returns null if pool is empty. */
export function pickProxy() {
  if (!pool.length) return null;
  const url = pool[poolIndex % pool.length];
  poolIndex++;
  return url;
}

/**
 * Report a proxy as failed for a job.
 * After BLACKLIST_STRIKES consecutive failures it is blacklisted and removed from pool.
 */
export function reportFailure(proxyUrl) {
  if (!proxyUrl) return;
  const count = (failureCount.get(proxyUrl) || 0) + 1;
  failureCount.set(proxyUrl, count);
  if (count >= BLACKLIST_STRIKES) {
    log(`blacklisting ${proxyUrl} (${count} consecutive failures)`);
    blacklist[proxyUrl] = { strikes: count, blacklistedAt: Date.now() };
    saveBlacklist(blacklist);
    failureCount.delete(proxyUrl);
    // Remove from pool immediately
    pool = pool.filter(u => u !== proxyUrl);
  }
}

/** Report a proxy as working — reset its failure counter. */
export function reportSuccess(proxyUrl) {
  if (proxyUrl) failureCount.delete(proxyUrl);
}

/** Total proxies currently in the live pool. */
export function poolSize() { return pool.length; }

/** Blacklist size. */
export function blacklistSize() { return Object.keys(blacklist).length; }

// ─── Init ─────────────────────────────────────────────────────────────────────
export async function init() {
  await refresh();
  // Refresh pool every hour
  setInterval(refresh, REFRESH_INTERVAL_MS).unref();
}
