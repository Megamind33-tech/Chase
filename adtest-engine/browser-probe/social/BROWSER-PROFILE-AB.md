# Browser profile ON/OFF assessment

The browser profile controls are measured against repository-owned local fixtures.

## What the generated profile applies

The generated profile is currently supported for desktop Chromium and is applied through documented Playwright browser-context options:
- User agent
- Viewport width and height
- Device scale factor
- Locale

The runner records the generated profile ID, requested values, browser-measured values, and a per-field pass/fail result.

## Browser matrix and applied profile fields

- Desktop Chromium: generated Chrome/Linux profile applies user agent, locale, viewport and device scale factor.
- Pixel 7: generated Chrome/Android profile applies Android user agent and locale while preserving the Playwright Pixel 7 viewport, DPR, touch and isMobile settings.
- iPhone 14: generated Safari/iOS profile applies iOS user agent and locale in WebKit while preserving the Playwright iPhone 14 viewport, DPR, touch and isMobile settings.

Each configuration is measured in its actual browser engine. The report records the exact applied fields and checks them against live page measurements. Mobile screen geometry remains device-emulation controlled; the generated mobile profile does not overwrite it.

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
  - ON: engine/OS-matched generated profile on each supported matrix configuration, persistent context. This isolates profile application.
  - UNIQUE: distinct engine/OS-matched generated profile per visit and fresh isolated contexts. Session continuity is not applicable to this arm because each visit has a separate cookie jar.

Outputs are written to `social/out/proof-capabilities.json` and `social/out/ab-comparison/summary.json`, with per-arm raw results beneath the comparison output directory.

The comparison override is explicit and local to this command. Normal runner execution continues to read persisted settings from the control plane when configured.

## Scope

The comparison command starts the bundled local fixture servers. It does not target public websites or third-party ad networks. For external client assessments, obtain written authorisation and agree the target, test window, request budget, and stop conditions before directing any traffic to their systems.
