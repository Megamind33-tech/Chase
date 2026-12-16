// Runtime profile generation/application for the controlled AdTest browser fixture.
// This deliberately uses supported Playwright context options only. It does not override
// navigator.webdriver, canvas, WebGL, plugins, or other anti-detection surfaces.
import { createHash } from 'node:crypto';
import { FingerprintGenerator } from 'fingerprint-generator';

export function generateFingerprintProfile() {
  const generator = new FingerprintGenerator({
    browsers: ['chrome'],
    operatingSystems: ['linux'],
    devices: ['desktop'],
  });
  const { fingerprint } = generator.getFingerprint();
  const nav = fingerprint.navigator ?? {};
  const screen = fingerprint.screen ?? {};
  if (!nav.userAgent || !screen.width || !screen.height) {
    throw new Error('Fingerprint Generator did not return the required Chromium profile fields');
  }

  const options = {
    userAgent: nav.userAgent,
    viewport: { width: screen.width, height: screen.height },
    deviceScaleFactor: screen.devicePixelRatio || 1,
    locale: nav.languages?.[0] || 'en-US',
  };
  const id = createHash('sha256').update(JSON.stringify(options)).digest('hex').slice(0, 16);
  return {
    id,
    options,
    summary: {
      userAgent: options.userAgent,
      viewport: options.viewport,
      deviceScaleFactor: options.deviceScaleFactor,
      locale: options.locale,
      platform: nav.platform ?? null,
    },
  };
}

export function generateUniqueFingerprintProfile(seen = new Set()) {
  for (let attempt = 0; attempt < 12; attempt++) {
    const profile = generateFingerprintProfile();
    if (!seen.has(profile.id)) {
      seen.add(profile.id);
      return profile;
    }
  }
  throw new Error('Could not generate a distinct browser profile after 12 attempts');
}

export async function loadCaseStudySettings() {
  const base = process.env.CONTROL_PLANE_URL;
  const token = process.env.RUNNER_TOKEN;
  if (!base || !token) {
    return {
      fingerprint_injector_enabled: process.env.ADTEST_FINGERPRINT_INJECTOR === '1',
      unique_fingerprint_per_visit: process.env.ADTEST_UNIQUE_FINGERPRINT_PER_VISIT === '1',
      settings_source: 'environment-defaults',
    };
  }
  const response = await fetch(`${base.replace(/\/$/, '')}/api/runner/browser-settings`, {
    headers: { authorization: `Bearer ${token}` },
  });
  if (!response.ok) throw new Error(`Could not load persisted browser settings: HTTP ${response.status}`);
  return { ...(await response.json()), settings_source: 'control-plane' };
}
