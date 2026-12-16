# Browser profile ON/OFF assessment

The browser profile controls are measured against repository-owned local fixtures.

## What the generated profile applies

The generated profile is currently supported for desktop Chromium and is applied through documented Playwright browser-context options:
- User agent
- Viewport width and height
- Device scale factor
- Locale

The runner records the generated profile ID, requested values, browser-measured values, and a per-field pass/fail result.

## Browser matrix and honest support boundaries

- Desktop Chromium configurations: generated profile options are applied and independently measured.
- Pixel 7: native Playwright Android/Chromium device emulation is preserved; a generated desktop profile is never applied over it.
- iPhone 14: runs on Playwright WebKit to test the Safari engine with the iPhone device descriptor; a generated desktop profile is never applied over it.

Generated-profile application on Android and iOS is not claimed as complete. The run output records this as unsupported rather than silently reporting success. Unique-visit mode still creates isolated contexts for those device journeys.

## What is measured but not forged

The capability probe records platform, hardware concurrency, device memory, canvas output, WebGL renderer, audio API availability, language, timezone, and automation visibility. These values are observed as the browser exposes them; the runner does not rewrite canvas, WebGL, plugins, hardware values, or automation signals.

The navigator.webdriver property is expected to remain true. All generated journeys remain labelled simulated.

## Commands

From adtest-engine/browser-probe:

```bash
npm test
npm run social:proof
npm run social:compare
```

- `social:proof` checks the live desktop Chromium baseline, profile application, measured properties, unique profile IDs, and persistent-cookie restoration.
- `social:compare` runs three controlled arms against bundled local fixtures:
  - OFF: standard browser configuration, persistent context.
  - ON: generated desktop Chromium profile, persistent context. This isolates the profile-application effect.
  - UNIQUE: generated desktop Chromium profile per visit and fresh isolated contexts. Session continuity is not applicable to this arm because each visit has a separate cookie jar.

Outputs are written to `social/out/proof-capabilities.json` and `social/out/ab-comparison/summary.json`, with per-arm raw results beneath the comparison output directory.

The comparison override is explicit and local to this command. Normal runner execution continues to read persisted settings from the control plane when configured.

## Scope

The comparison command starts the bundled local fixture servers. It does not target public websites or third-party ad networks. For external client assessments, obtain written authorisation and agree the target, test window, request budget, and stop conditions before directing any traffic to their systems.
