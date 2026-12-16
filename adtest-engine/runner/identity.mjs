// Visitor Identity Engine
// Every virtual visitor gets a unique, deterministic identity with distinct
// behavioral traits — scroll speed, dwell time, navigation pattern, timezone,
// locale, viewport quirks, mouse movement style.

import { createHash, randomBytes } from 'crypto';

// ---- Seed-based deterministic random ----
function seededRng(seed) {
  let h = 0xdeadbeef ^ seed;
  return () => { h = Math.imul(h ^ (h >>> 16), 2246822507);
    h = Math.imul(h ^ (h >>> 13), 3266489909);
    return ((h ^= h >>> 16) >>> 0) / 4294967296; };
}

// ---- Identity pools ----
const LOCALES = ['en-US','en-GB','en-AU','en-CA','fr-FR','de-DE','es-ES','pt-BR','ja-JP','ko-KR','it-IT','nl-NL','pl-PL','sv-SE','da-DK','fi-FI','nb-NO','cs-CZ','ru-RU','zh-CN','zh-TW','ar-SA','hi-IN','tr-TR','th-TH','vi-VN','id-ID','ms-MY','uk-UA','ro-RO'];
const TIMEZONES = ['America/New_York','America/Chicago','America/Denver','America/Los_Angeles','America/Toronto','America/Sao_Paulo','Europe/London','Europe/Paris','Europe/Berlin','Europe/Rome','Europe/Madrid','Europe/Amsterdam','Europe/Warsaw','Europe/Stockholm','Europe/Helsinki','Europe/Prague','Europe/Bucharest','Europe/Moscow','Asia/Tokyo','Asia/Seoul','Asia/Shanghai','Asia/Hong_Kong','Asia/Kolkata','Asia/Bangkok','Asia/Jakarta','Australia/Sydney','Australia/Melbourne','Africa/Lagos','Africa/Johannesburg','Pacific/Auckland'];
const PLATFORMS = ['Win32','MacIntel','Linux x86_64','Linux aarch64'];
const SCREEN_SIZES = [[1920,1080],[1366,768],[1536,864],[1440,900],[1280,720],[2560,1440],[3840,2160],[1600,900],[1280,800],[1024,768]];
const MOBILE_SCREENS = [[390,844],[393,852],[414,896],[360,780],[375,812],[412,915],[360,800],[384,854]];
const SCROLL_STYLES = ['smooth_reader','fast_scanner','section_jumper','bottom_first','erratic','methodical'];
const MOUSE_STYLES = ['linear','curved','jittery','lazy','precise','hoverer'];
const NAV_PATTERNS = ['sequential','random_walk','depth_first','breadth_first','single_page','bounce_check'];
const READ_SPEEDS = ['slow','moderate','fast','skimmer','thorough'];
const SESSION_PERSONAS = ['morning_browser','lunch_break','evening_reader','weekend_explorer','work_hours','late_night'];
const DEVICE_TYPES = ['desktop','desktop','desktop','desktop','mobile','mobile','tablet']; // weighted toward desktop
const BROWSERS_DESKTOP = [
  { name: 'Chrome', versions: [120,121,122,123,124,125,126,127,128], share: 0.65 },
  { name: 'Firefox', versions: [120,121,122,123,124,125,126,127], share: 0.10 },
  { name: 'Safari', versions: [17,18], share: 0.15 },
  { name: 'Edge', versions: [120,121,122,123,124,125,126], share: 0.10 },
];
const BROWSERS_MOBILE = [
  { name: 'Chrome Mobile', versions: [120,121,122,123,124,125,126,127,128], share: 0.55 },
  { name: 'Safari Mobile', versions: [17,18], share: 0.35 },
  { name: 'Samsung Internet', versions: [23,24,25], share: 0.10 },
];

function pick(arr, rng) { return arr[Math.floor(rng() * arr.length)]; }
function pickWeighted(items, rng) {
  const r = rng(); let cum = 0;
  for (const it of items) { cum += it.share; if (r < cum) return it; }
  return items[items.length - 1];
}
function range(min, max, rng) { return min + rng() * (max - min); }
function intRange(min, max, rng) { return Math.floor(range(min, max, rng)); }
function gaussian(mean, stddev, rng) {
  // Box-Muller for natural-looking distributions
  const u1 = rng(), u2 = rng();
  return mean + stddev * Math.sqrt(-2 * Math.log(u1)) * Math.cos(2 * Math.PI * u2);
}

/** Generate a unique visitor identity from a seed string */
export function generateIdentity(seed) {
  const hash = createHash('sha256').update(seed).digest();
  const numSeed = hash.readUInt32BE(0);
  const rng = seededRng(numSeed);

  const id = hash.toString('hex').slice(0, 16);
  const deviceType = pick(DEVICE_TYPES, rng);
  const isMobile = deviceType === 'mobile' || deviceType === 'tablet';
  const screen = isMobile ? pick(MOBILE_SCREENS, rng) : pick(SCREEN_SIZES, rng);
  const browserPool = isMobile ? BROWSERS_MOBILE : BROWSERS_DESKTOP;
  const browser = pickWeighted(browserPool, rng);
  const browserVersion = pick(browser.versions, rng);
  const locale = pick(LOCALES, rng);
  const timezone = pick(TIMEZONES, rng);
  const platform = isMobile ? (rng() < 0.5 ? 'iPhone' : 'Linux armv8l') : pick(PLATFORMS, rng);

  // Behavioral DNA — every visitor is distinct
  const behavior = {
    scroll_style: pick(SCROLL_STYLES, rng),
    scroll_speed_px_s: Math.round(gaussian(400, 200, rng)),          // px/sec
    mouse_style: pick(MOUSE_STYLES, rng),
    mouse_speed: Math.round(gaussian(500, 150, rng)),                // px/sec avg
    mouse_jitter_px: Math.max(0, Math.round(gaussian(3, 2, rng))),   // random noise
    read_speed: pick(READ_SPEEDS, rng),
    dwell_time_base_s: Math.max(2, Math.round(gaussian(15, 8, rng))),// seconds per page
    dwell_variance: Math.max(0.1, gaussian(0.3, 0.15, rng)),         // ±fraction
    nav_pattern: pick(NAV_PATTERNS, rng),
    click_delay_ms: Math.max(50, Math.round(gaussian(300, 150, rng))),// ms after hover before click
    session_persona: pick(SESSION_PERSONAS, rng),
    max_pages_per_visit: intRange(1, 12, rng),
    bounce_probability: Math.max(0, Math.min(0.5, gaussian(0.15, 0.1, rng))),
    tab_switch_probability: Math.max(0, Math.min(0.3, gaussian(0.08, 0.05, rng))),
    idle_pause_probability: Math.max(0, Math.min(0.4, gaussian(0.12, 0.08, rng))),
    idle_pause_duration_s: Math.max(1, Math.round(gaussian(5, 3, rng))),
    form_typing_wpm: Math.max(15, Math.round(gaussian(45, 15, rng))),
    scroll_to_bottom_before_click: rng() < 0.3,
  };

  // Viewport: slight variation around screen size (browser chrome, zoom)
  const chromeHeight = isMobile ? intRange(50, 80, rng) : intRange(70, 140, rng);
  const viewport = {
    width: screen[0] - (isMobile ? 0 : intRange(0, 20, rng)),
    height: screen[1] - chromeHeight,
  };

  // Color depth / pixel ratio variation
  const colorDepth = rng() < 0.9 ? 24 : 30;
  const pixelRatio = isMobile ? (rng() < 0.6 ? 3 : 2) : (rng() < 0.7 ? 1 : rng() < 0.9 ? 1.25 : 2);

  return {
    id,
    seed,
    device_type: deviceType,
    platform,
    screen: { width: screen[0], height: screen[1] },
    viewport,
    color_depth: colorDepth,
    pixel_ratio: pixelRatio,
    browser: { name: browser.name, version: browserVersion },
    locale,
    timezone,
    behavior,
    // Deterministic "personality" hash for logging/tracking
    personality_hash: hash.toString('hex').slice(16, 24),
  };
}

/** Generate N unique identities for a run */
export function generateVisitorPool(runId, count) {
  const visitors = [];
  for (let i = 0; i < count; i++) {
    visitors.push(generateIdentity(`${runId}:visitor:${i}`));
  }
  return visitors;
}

/** Apply identity to k6 HTTP options */
export function toK6Headers(identity) {
  return {
    'Accept-Language': identity.locale.replace('-', '_') + ',' + identity.locale.split('-')[0] + ';q=0.9,en;q=0.5',
    'Sec-CH-UA-Platform': `"${identity.platform.startsWith('Win') ? 'Windows' : identity.platform.startsWith('Mac') ? 'macOS' : identity.platform.startsWith('iPhone') ? 'iOS' : 'Linux'}"`,
    'Sec-CH-UA-Mobile': identity.device_type === 'mobile' ? '?1' : '?0',
  };
}

/** Generate a think-time (ms) for this visitor, with their personal variance */
export function thinkTime(identity) {
  const base = identity.behavior.dwell_time_base_s * 1000;
  const variance = identity.behavior.dwell_variance;
  return Math.max(500, base + (Math.random() * 2 - 1) * base * variance);
}

/** Should this visitor bounce on this page? */
export function shouldBounce(identity, pageIndex) {
  if (pageIndex === 0) return Math.random() < identity.behavior.bounce_probability;
  return false;
}

/** Should this visitor idle/pause (simulating distraction)? */
export function shouldIdle(identity) {
  return Math.random() < identity.behavior.idle_pause_probability;
}

/** Idle duration in ms */
export function idleDuration(identity) {
  return identity.behavior.idle_pause_duration_s * 1000 * (0.5 + Math.random());
}
