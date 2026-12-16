// Compatibility-profile generation and application for controlled, labelled AdTest fixtures.
// Only documented Playwright context options are applied. Automation and browser APIs remain visible.
import { createHash } from 'node:crypto';
import { FingerprintGenerator } from 'fingerprint-generator';

const PROFILE_TARGETS = {
  'desktop-chromium-en-US': { browser: 'chrome', operatingSystem: 'linux', device: 'desktop', locale: 'en-US', applyGeneratedScreen: true },
  'desktop-chromium-de-DE': { browser: 'chrome', operatingSystem: 'linux', device: 'desktop', locale: 'de-DE', applyGeneratedScreen: true },
  'mobile-pixel7-en-GB': { browser: 'chrome', operatingSystem: 'android', device: 'mobile', locale: 'en-GB', applyGeneratedScreen: false },
  'mobile-iphone14-ja-JP': { browser: 'safari', operatingSystem: 'ios', device: 'mobile', locale: 'ja-JP', applyGeneratedScreen: false },
};

export function generateFingerprintProfile(configName = 'desktop-chromium-en-US') {
  const target = PROFILE_TARGETS[configName];
  if (!target) throw new Error(`No generated compatibility profile target for ${configName}`);
  const generator = new FingerprintGenerator({
    browsers: [target.browser],
    operatingSystems: [target.operatingSystem],
    devices: [target.device],
    locales: [target.locale],
  });
  const { fingerprint } = generator.getFingerprint();
  const nav = fingerprint.navigator ?? {};
  const screen = fingerprint.screen ?? {};
  if (!nav.userAgent) throw new Error('Fingerprint Generator did not return a usable user agent');

  // Mobile device descriptors retain their exact viewport, DPR, touch and isMobile settings.
  // Generated mobile profiles contribute a matching browser/OS user agent and locale only.
  const options = {
    userAgent: nav.userAgent,
    locale: target.locale,
  };
  const appliedFields = ['userAgent', 'locale'];
  if (target.applyGeneratedScreen) {
    if (!Number(screen.width) || !Number(screen.height)) {
      throw new Error('Fingerprint Generator did not return a usable desktop screen profile');
    }
    options.viewport = { width: Number(screen.width), height: Number(screen.height) };
    options.deviceScaleFactor = Number(screen.devicePixelRatio) || 1;
    appliedFields.push('viewport.width', 'viewport.height', 'deviceScaleFactor');
  }
  const id = createHash('sha256').update(JSON.stringify({ configName, options })).digest('hex').slice(0, 16);
  return {
    id,
    configName,
    options,
    summary: {
      browser: target.browser,
      operatingSystem: target.operatingSystem,
      device: target.device,
      userAgent: options.userAgent,
      locale: options.locale,
      viewportApplied: target.applyGeneratedScreen ? options.viewport : null,
      deviceScaleFactorApplied: target.applyGeneratedScreen ? options.deviceScaleFactor : null,
      generatedScreen: screen.width && screen.height ? {
        width: Number(screen.width), height: Number(screen.height),
        devicePixelRatio: Number(screen.devicePixelRatio) || 1,
      } : null,
      languages: nav.languages ?? [],
      platform: nav.platform ?? null,
      hardwareConcurrency: nav.hardwareConcurrency ?? null,
      deviceMemory: nav.deviceMemory ?? null,
    },
    appliedFields,
    observedOnlyFields: ['platform', 'hardwareConcurrency', 'deviceMemory', 'canvas', 'WebGL', 'audio', 'plugins'],
  };
}

export function generateUniqueFingerprintProfile(seen = new Set(), configName = 'desktop-chromium-en-US') {
  for (let attempt = 0; attempt < 24; attempt++) {
    const profile = generateFingerprintProfile(configName);
    if (!seen.has(profile.id)) {
      seen.add(profile.id);
      return profile;
    }
  }
  throw new Error(`Could not generate a distinct ${configName} profile after 24 attempts`);
}

export async function loadCaseStudySettings() {
  // Explicit local A/B override: used only by social:compare against repository-owned fixtures.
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
