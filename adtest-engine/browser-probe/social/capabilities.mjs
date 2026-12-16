// Browser-compatibility testing layer.
//
// Reproducible, DECLARED browser configurations (Playwright device emulation) + a live capability
// probe that MEASURES what the configured browser exposes. This is the legitimate half of
// "fingerprint-aware testing": we set a known configuration and record the engine/OS/APIs it
// presents, so landing-page compatibility can be compared across configurations and reproduced.
//
// What this deliberately does NOT do: it does not run fingerprint-injector. That library overrides
// navigator.webdriver, WebGL getParameter, canvas and plugins to make automation look like a real
// human ("fly under the radar", per its README). On a platform that drives traffic to smartlinks
// and ad networks, that is the anti-detection evasion the brief's own prohibitions forbid. We keep
// navigator.webdriver = true and the AdTest label on, so every session stays distinguishable from
// genuine traffic. fingerprint-generator is used only in inspect() below, read-only, never injected.
import { devices } from 'playwright';
import { FingerprintGenerator } from 'fingerprint-generator';

// Reproducible configurations. Each is fixed and named, so a result can be reproduced exactly.
export const BROWSER_MATRIX = {
  'desktop-chromium-en-US': { viewport: { width: 1366, height: 768 }, deviceScaleFactor: 1, isMobile: false, hasTouch: false,
    locale: 'en-US', timezoneId: 'America/New_York', colorScheme: 'light' },
  'desktop-chromium-de-DE': { viewport: { width: 1920, height: 1080 }, deviceScaleFactor: 1, isMobile: false, hasTouch: false,
    locale: 'de-DE', timezoneId: 'Europe/Berlin', colorScheme: 'dark' },
  'mobile-pixel7-en-GB': { ...devices['Pixel 7'], locale: 'en-GB', timezoneId: 'Europe/London' },
  'mobile-iphone14-ja-JP': { ...devices['iPhone 14'], locale: 'ja-JP', timezoneId: 'Asia/Tokyo' },
};

// Measured in the live page. Records what the configured browser actually exposes — it does not
// alter any of it. navigator.webdriver is recorded precisely so the automation stays visible.
export const CAPABILITY_PROBE = () => {
  const out = { measured_at: Date.now() };
  try {
    out.user_agent = navigator.userAgent;
    out.ua_data = navigator.userAgentData ? { brands: navigator.userAgentData.brands, mobile: navigator.userAgentData.mobile, platform: navigator.userAgentData.platform } : null;
    out.webdriver = navigator.webdriver;                       // expected true: this is labelled automation
    out.platform = navigator.platform;
    out.languages = navigator.languages; out.language = navigator.language;
    const i = Intl.DateTimeFormat().resolvedOptions(); out.timezone = i.timeZone; out.locale = i.locale;
    out.viewport = { width: innerWidth, height: innerHeight, dpr: devicePixelRatio };
    out.screen = { width: screen.width, height: screen.height, colorDepth: screen.colorDepth };
    out.hardware = { cores: navigator.hardwareConcurrency ?? null, memory: navigator.deviceMemory ?? null, touchPoints: navigator.maxTouchPoints ?? 0 };
    out.color_scheme = matchMedia('(prefers-color-scheme: dark)').matches ? 'dark' : 'light';
    // WebGL availability + renderer (read-only; the real values, not overridden)
    try { const c = document.createElement('canvas'); const gl = c.getContext('webgl') || c.getContext('experimental-webgl');
      if (gl) { const dbg = gl.getExtension('WEBGL_debug_renderer_info');
        out.webgl = { available: true, vendor: gl.getParameter(gl.VENDOR), renderer: gl.getParameter(gl.RENDERER),
          unmasked_vendor: dbg ? gl.getParameter(dbg.UNMASKED_VENDOR_WEBGL) : null, unmasked_renderer: dbg ? gl.getParameter(dbg.UNMASKED_RENDERER_WEBGL) : null }; }
      else out.webgl = { available: false }; } catch (e) { out.webgl = { available: false, error: String(e) }; }
    // Canvas 2D: a stable short hash of a fixed drawing, to confirm rendering is consistent/reproducible
    try { const c = document.createElement('canvas'); c.width = 120; c.height = 40; const x = c.getContext('2d');
      x.textBaseline = 'top'; x.font = '14px sans-serif'; x.fillStyle = '#069'; x.fillText('AdTest-probe', 2, 2);
      const d = c.toDataURL(); let h = 0; for (let k = 0; k < d.length; k++) h = (h * 31 + d.charCodeAt(k)) >>> 0;
      out.canvas = { available: true, hash: h.toString(16) }; } catch (e) { out.canvas = { available: false, error: String(e) }; }
    out.audio = { available: typeof (window.AudioContext || window.webkitAudioContext) === 'function' };
    out.apis = { serviceWorker: 'serviceWorker' in navigator, webgl2: !!document.createElement('canvas').getContext('webgl2'),
      storage: typeof localStorage !== 'undefined', webrtc: typeof RTCPeerConnection === 'function', intlNumber: typeof Intl.NumberFormat === 'function' };
  } catch (e) { out.error = String(e); }
  return out;
};

// Playwright newContext options for a named configuration (reproducible emulation only).
export const browserEngineFor = (name) => name === 'mobile-iphone14-ja-JP' ? 'webkit' : 'chromium';

export const contextOptions = (name) => {
  const cfg = BROWSER_MATRIX[name]; if (!cfg) throw new Error(`unknown browser config ${name}`);
  const { defaultBrowserType, ...options } = cfg;
  return { ...options };
};

// Read-only inspection of a Fingerprint Suite configuration. Generates a sample fingerprint and
// returns a summary so configurations can be INSPECTED. It is never injected into a browser.
export function inspectFingerprintConfig({ browsers = ['chrome'], operatingSystems = ['linux'], devices: devs = ['desktop'] } = {}) {
  const g = new FingerprintGenerator({ browsers, operatingSystems, devices: devs });
  const { fingerprint: f } = g.getFingerprint();
  return {
    inspection_only: true, note: 'Generated for inspection; NOT injected. navigator.webdriver stays true in live probes.',
    request: { browsers, operatingSystems, devices: devs },
    summary: { userAgent: f.navigator?.userAgent, platform: f.navigator?.platform, languages: f.navigator?.languages,
      screen: f.screen && { width: f.screen.width, height: f.screen.height, pixelRatio: f.screen.devicePixelRatio },
      hardwareConcurrency: f.navigator?.hardwareConcurrency, deviceMemory: f.navigator?.deviceMemory,
      videoCard: f.videoCard, hasCanvasFields: !!f.canvas, hasAudioCodecs: !!f.audioCodecs, pluginCount: f.pluginsData?.plugins?.length ?? 0 },
    available_fields: Object.keys(f),
  };
}
