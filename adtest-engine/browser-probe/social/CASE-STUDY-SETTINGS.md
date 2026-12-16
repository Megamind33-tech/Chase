# Browser identity case-study controls

These controls are for the labelled AdTest local fixture journey in `social/run.mjs`. They are not enabled for the general smartlink monitor or arbitrary campaign targets.

## Settings

The control-plane Settings page stores two values in the existing `settings` table:

- `fingerprint_injector_enabled`: apply a generated compatibility profile using supported Playwright browser-context options.
- `unique_fingerprint_per_visit`: generate a distinct supported profile and create a fresh, isolated browser context for each fixture journey. This requires Fingerprint Injector to be ON.

The runner reads persisted values from `GET /api/runner/browser-settings`, authenticated with the existing runner bearer token. Configure the browser-probe process with:

```sh
CONTROL_PLANE_URL=https://your-control-plane.example
RUNNER_TOKEN=your-existing-runner-token
```

If those variables are absent, the local proof runner defaults both settings to OFF. Optional local overrides are `ADTEST_FINGERPRINT_INJECTOR=1` and `ADTEST_UNIQUE_FINGERPRINT_PER_VISIT=1`.

## What ON means

The generator supplies a browser user-agent string, viewport, device scale factor, and locale. These are applied to a real Playwright desktop Chromium context and measured back from the live page.

This is compatibility-profile application, not stealth automation. `navigator.webdriver` remains true. Canvas, WebGL, plugins, and other anti-detection surfaces are observed, not overridden. The browser matrix uses Chromium for desktop and Pixel 7 emulation, and WebKit for the iPhone 14 Safari configuration. Generated desktop profiles are not applied over mobile device descriptors. Android/iOS generated-profile support is not claimed until separately implemented and verified.

The social journey runner targets local AdTest fixtures. It does not use these settings to disguise visits to third-party ad networks.

## Verification

From `adtest-engine/browser-probe`:

```sh
npm test
npm run social:proof
npm run social:compare
```

The comparison has three arms:
- OFF: baseline browser configuration and persistent context.
- ON: generated desktop Chromium profile and persistent context, isolating profile application.
- UNIQUE: distinct generated desktop Chromium profile and fresh isolated context per visit. Session continuity is not applicable to this arm.

The proof checks live profile application, automation visibility, cookie persistence, unique profile IDs, and context isolation. A passing UI toggle alone is not proof that the browser applied the setting.

## Scope

The comparison command starts bundled local fixture servers only. For an external client assessment, obtain written authorisation and agree the target, test window, request budget, data handling, and stop conditions before any traffic is directed to the client's systems.
