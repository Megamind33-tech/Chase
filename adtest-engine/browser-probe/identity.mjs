// Browser Probe Visitor Identity Engine
// Each probe visit gets a unique behavioral persona: scroll cadence,
// mouse movement, dwell timing, navigation depth — all deterministic
// from a seed so the same visitor is consistent across repeat visits.

import { createHash } from 'crypto';

function seededRng(seed) {
  let h = 0xdeadbeef ^ seed;
  return () => { h = Math.imul(h ^ (h >>> 16), 2246822507);
    h = Math.imul(h ^ (h >>> 13), 3266489909);
    return ((h ^= h >>> 16) >>> 0) / 4294967296; };
}

function pick(arr, rng) { return arr[Math.floor(rng() * arr.length)]; }
function gaussian(mean, sd, rng) {
  const u1 = rng(), u2 = rng();
  return mean + sd * Math.sqrt(-2 * Math.log(u1)) * Math.cos(2 * Math.PI * u2);
}

const LOCALES = ['en-US','en-GB','en-AU','en-CA','fr-FR','de-DE','es-ES','pt-BR','ja-JP','ko-KR','it-IT','nl-NL','pl-PL','sv-SE','ru-RU','zh-CN','ar-SA','hi-IN','tr-TR','th-TH'];
const TIMEZONES = ['America/New_York','America/Chicago','America/Los_Angeles','Europe/London','Europe/Paris','Europe/Berlin','Asia/Tokyo','Asia/Shanghai','Asia/Kolkata','Australia/Sydney'];
const SCROLL_STYLES = ['smooth_reader','fast_scanner','section_jumper','bottom_first','erratic','methodical'];
const MOUSE_STYLES = ['linear','curved','jittery','lazy','precise','hoverer'];

/** Generate a probe visitor identity */
export function probeIdentity(seed) {
  const hash = createHash('sha256').update(String(seed)).digest();
  const rng = seededRng(hash.readUInt32BE(0));
  return {
    id: hash.toString('hex').slice(0, 16),
    locale: pick(LOCALES, rng),
    timezone: pick(TIMEZONES, rng),
    viewport: { width: 1280 + Math.floor(rng() * 4) * 160, height: 720 + Math.floor(rng() * 3) * 120 },
    scroll_style: pick(SCROLL_STYLES, rng),
    scroll_speed: Math.max(100, Math.round(gaussian(400, 180, rng))),
    mouse_style: pick(MOUSE_STYLES, rng),
    dwell_s: Math.max(3, Math.round(gaussian(12, 5, rng))),
    page_depth: Math.max(1, Math.min(8, Math.round(gaussian(3, 1.5, rng)))),
  };
}

/** Apply identity to a Playwright browser context */
export function applyToContext(identity) {
  return {
    locale: identity.locale,
    timezoneId: identity.timezone,
    viewport: identity.viewport,
    userAgent: undefined, // keep Playwright's real UA — we never fake it
  };
}

/** Simulate human-like scroll on a page */
export async function humanScroll(page, identity) {
  const style = identity.scroll_style;
  const speed = identity.scroll_speed;
  const height = await page.evaluate(() => document.body.scrollHeight);
  const viewH = identity.viewport.height;
  if (height <= viewH) return;

  if (style === 'smooth_reader') {
    // Smooth continuous scroll with pauses
    for (let y = 0; y < height; y += Math.round(viewH * 0.6)) {
      await page.evaluate(y => window.scrollTo({ top: y, behavior: 'smooth' }), y);
      await page.waitForTimeout(Math.round(viewH / speed * 1000 * (0.8 + Math.random() * 0.4)));
    }
  } else if (style === 'fast_scanner') {
    // Quick jumps
    for (let y = 0; y < height; y += viewH) {
      await page.evaluate(y => window.scrollTo({ top: y }), y);
      await page.waitForTimeout(200 + Math.random() * 400);
    }
  } else if (style === 'section_jumper') {
    // Jump to sections (headings)
    const positions = await page.evaluate(() =>
      [...document.querySelectorAll('h1,h2,h3')].map(el => el.getBoundingClientRect().top + window.scrollY)
    );
    for (const pos of positions.slice(0, identity.page_depth)) {
      await page.evaluate(y => window.scrollTo({ top: y, behavior: 'smooth' }), pos);
      await page.waitForTimeout(1000 + Math.random() * 2000);
    }
  } else if (style === 'bottom_first') {
    await page.evaluate(h => window.scrollTo({ top: h, behavior: 'smooth' }), height);
    await page.waitForTimeout(500);
    await page.evaluate(() => window.scrollTo({ top: 0, behavior: 'smooth' }));
  } else if (style === 'erratic') {
    for (let i = 0; i < 6; i++) {
      const y = Math.floor(Math.random() * height);
      await page.evaluate(y => window.scrollTo({ top: y }), y);
      await page.waitForTimeout(300 + Math.random() * 800);
    }
  } else { // methodical
    const step = Math.round(viewH * 0.8);
    for (let y = 0; y < height; y += step) {
      await page.evaluate(y => window.scrollTo({ top: y, behavior: 'smooth' }), y);
      await page.waitForTimeout(Math.round(1500 + Math.random() * 1000));
    }
  }
}

/** Simulate human-like mouse movement */
export async function humanMouse(page, identity) {
  const style = identity.mouse_style;
  const w = identity.viewport.width, h = identity.viewport.height;
  const moves = style === 'hoverer' ? 8 : style === 'lazy' ? 2 : 4;
  for (let i = 0; i < moves; i++) {
    const x = Math.round(Math.random() * w * 0.8 + w * 0.1);
    const y = Math.round(Math.random() * h * 0.6 + h * 0.1);
    if (style === 'curved' || style === 'hoverer') {
      // Move in steps for a curved path
      const steps = 5 + Math.floor(Math.random() * 5);
      await page.mouse.move(x, y, { steps });
    } else if (style === 'jittery') {
      await page.mouse.move(x + (Math.random() - 0.5) * 10, y + (Math.random() - 0.5) * 10);
      await page.waitForTimeout(50);
      await page.mouse.move(x, y);
    } else {
      await page.mouse.move(x, y);
    }
    await page.waitForTimeout(200 + Math.random() * 600);
  }
}
