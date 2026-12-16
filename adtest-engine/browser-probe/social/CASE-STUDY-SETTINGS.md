# Browser identity case-study controls

These controls are for the labelled AdTest local fixture journey in `social/run.mjs`. They are not enabled for the general smartlink monitor or arbitrary campaign targets.

## Settings

The control-plane Settings page stores two values in the existing `settings` table:

- `fingerprint_injector_enabled`: apply a generated compatibility profile using supported Playwright browser-context options.
- `unique_fingerprint_per_visit`: generate a distinct profile and create a fresh, isolated browser context for each fixture journey. This requires Fingerprint Injector to be ON.

The runner reads the persisted values from `GET /api/runner/browser-settings`, authenticated with the existing runner bearer token. Configure the browser-probe process with:

```sh
CONTROL_PLANE_URL=https://your-control-plane.example
RUNNER_TOKEN=your-existing-runner-token
```

If those variables are absent, the local proof runner defaults both settings to OFF. Optional local overrides are `ADTEST_FINGERPRINT_INJECTOR=1` and `ADTEST_UNIQUE_FINGERPRINT_PER_VISIT=1`.

## What ON means

The profile generator supplies a browser user-agent string, viewport, device scale factor, and locale. These are applied to a real Playwright Chromium context. The run report records the settings, profile ID, applied profile summary, measured browser properties, and whether the context was isolated.

This is compatibility-profile application, not stealth automation. `navigator.webdriver` remains true. Canvas, WebGL, plugins, and other anti-detection surfaces are not overridden. The social journey runner continues to target the local AdTest fixtures at `127.0.0.1:8793`; it does not use these settings to disguise visits to third-party ad networks.

## Verification

From `adtest-engine/browser-probe`:

```sh
npm run social:proof
npm run social
```

The proof suite checks that OFF retains the standard browser profile, generated profiles are distinct, ON settings are applied to actual Chromium context properties, automation remains visible, and separate contexts do not share cookies.

A case-study run writes `social/out/results.json`, `social/out/comparison.json`, and `social/out/comparison.html`. Compare runs with both controls OFF against runs with Fingerprint Injector ON, then with both controls ON. Keep the target fixture, journey count, and other browser settings constant between comparisons.
