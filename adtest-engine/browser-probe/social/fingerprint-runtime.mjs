// Runtime profile generation/application for controlled AdTest browser fixtures.
// Applies only documented Playwright context options. Other fingerprint-related signals are
// measured and reported as observed-only; automation remains visible (navigator.webdriver=true).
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
  if (!nav.userAgent || !Number(screen.width) || !Number(screen.height)) {
    throw new Error('Fingerprint Generator did not return a usable Chromium profile');
  }

  // These are the profile fields that Playwright can apply through its supported context API.
  const options = {
    userAgent: nav.userAgent,
    viewport: { width: Number(screen.width), height: Number(screen.height) },
    deviceScaleFactor: Number(screen.devicePixelRatio) || 1,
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
      languages: nav.languages ?? [],
      platform: nav.platform ?? null,
      hardwareConcurrency: nav.hardwareConcurrency ?? null,
      deviceMemory: nav.deviceMemory ?? null,
      screen: { width: Number(screen.width), height: Number(screen.height), devicePixelRatio: Number(screen.devicePixelRatio) || 1 },
    },
    appliedFields: ['userAgent', 'viewport.width', 'viewport.height', 'deviceScaleFactor', 'locale'],
    observedOnlyFields: ['platform', 'hardwareConcurrency', 'deviceMemory', 'canvas', 'WebGL', 'audio', 'plugins'],
  };
}

export function generateUniqueFingerprintProfile(seen = new Set()) {
  for (let attempt = 0; attempt < 24; attempt++) {
    const profile = generateFingerprintProfile();
    if (!seen.has(profile.id)) {
      seen.add(profile.id);
      return profile;
    }
  }
  throw new Error('Could not generate a distinct supported browser profile after 24 attempts');
}

export async function loadCaseStudySettings() {
  // Explicit local A/B override: used only by social:compare to run OFF and ON against local fixtures.
  if (process.env.ADTEST_SETTINGS_OVERRIDE === '1') {
    const fingerprintInjector = process.env.ADTEST_FINGERPRINT_INJECTOR === '1';
    const uniquePerVisit = process.env.ADTEST_UNIQUE_FINGERPRINT_PER_VISIT === '1';
    if (uniquePerVisit && !fingerprintInjector) {
      throw new Error('Unique fingerprint per visit requires Fingerprint Injector to be ON');
    }
    return {
      fingerprint_injector_enabled: fingerprintInjector,
      unique_fingerprint_per_visit: uniquePerVisit,
      settings_source: 'explicit-local-comparison-override',
    };
  }

  const base = process.env.CONTROL_PLANE_URL;
  const token = process.env.RUNNER_TOKEN;
  if (!base || !token) {
    const fingerprintInjector = process.env.ADTEST_FINGERPRINT_INJECTOR === '1';
    const uniquePerVisit = process.env.ADTEST_UNIQUE_FINGERPRINT_PER_VISIT === '1';
    if (uniquePerVisit && !fingerprintInjector) {
      throw new Error('Unique fingerprint per visit requires Fingerprint Injector to be ON');
    }
    return {
      fingerprint_injector_enabled: fingerprintInjector,
      unique_fingerprint_per_visit: uniquePerVisit,
      settings_source: 'environment-defaults',
    };
  }
  const response = await fetch(`${base.replace(/\/$/, '')}/api/runner/browser-settings`, {
    headers: { authorization: `Bearer ${token}` },
  });
  if (!response.ok) throw new Error(`Could not load persisted browser settings: HTTP ${response.status}`);
  const settings = await response.json();
  if (settings.unique_fingerprint_per_visit && !settings.fingerprint_injector_enabled) {
    throw new Error('Control-plane settings invalid: unique fingerprint per visit requires Fingerprint Injector');
  }
  return { ...settings, settings_source: 'control-plane' };
}
