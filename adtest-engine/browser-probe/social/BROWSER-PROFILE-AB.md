# Browser profile ON/OFF assessment

The browser profile controls are measured against the repository-owned local fixtures.

## What the injector applies

The generated profile is applied through documented Playwright browser-context options:
- User agent
- Viewport width and height
- Device scale factor
- Locale

The runner records the generated profile ID, requested values, browser-measured values, and a per-field pass/fail result.

## What is measured but not forged

The capability probe records platform, hardware concurrency, device memory, canvas output, WebGL renderer, audio API availability, language, timezone, and automation visibility. These values are observed as the browser exposes them; the runner does not rewrite canvas, WebGL, plugins, hardware values, or automation signals.

The navigator.webdriver property is expected to remain true. All generated journeys remain labelled simulated.

## Commands

From adtest-engine/browser-probe:

```bash
npm run social:proof
npm run social:compare
```

social:proof checks the live Chromium baseline, profile application, measured properties, unique profile IDs, and cookie isolation.

social:compare runs the complete journey set twice against the bundled local fixtures:
- OFF: standard Playwright configuration.
- ON: generated profile applied, with a fresh isolated browser context and distinct profile for each visit.

Outputs are written to social/out/proof-capabilities.json and social/out/ab-comparison/summary.json, with per-arm raw results beneath the comparison output directory.

The comparison override is explicit and local to this command. Normal runner execution continues to read persisted settings from the control plane when configured.

## Scope

The comparison command starts the bundled local fixture servers. It does not target public websites or third-party ad networks. For external client assessments, obtain written authorisation and agree the target, test window, request budget, and stop conditions before directing any traffic to their systems.
