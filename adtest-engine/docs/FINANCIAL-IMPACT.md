# Financial impact assessment and evidence receipts

## Purpose

Chase must demonstrate a financially meaningful problem with reproducible evidence. Technical findings alone are not a commercial conclusion.

## Evidence hierarchy

1. **Measured fact** — a value directly imported from a provider report or the publisher's first-party analytics.
2. **Reconciliation finding** — a documented variance between comparable measurements for the same network and date.
3. **Indicative financial exposure** — an explicitly labelled estimate derived from the measured variance and the provider's observed revenue per thousand impressions (eCPM).
4. **Confirmed financial loss** — not asserted by this module. It requires independent validation of eligibility, fill, invalid-traffic adjustments, contractual counting definitions, reporting windows and provider settlement records.

## Impression comparison rules

- Provider impressions are compared only with publisher-measured first-party impressions.
- `ad_requests` and `sessions` are not substitutes for rendered impressions.
- If first-party impressions are absent, the result is `insufficient_impression_evidence`; no revenue estimate is produced.
- Synthetic events, simulated browser visits and lab ad-tag events are never inputs to the financial calculation.
- Provider and publisher rows must match on network and date.

## Indicative exposure formula

`missing impressions = max(0, publisher impressions - provider impressions)`

`observed eCPM = provider-reported revenue / provider-reported impressions × 1,000`

`indicative exposure = missing impressions × observed eCPM / 1,000`

This is an investigative estimate, not confirmed lost revenue, a receivable, proof of underpayment, or a promise of recoverability. The same-day observed eCPM is used; no estimate is produced if provider impressions or revenue basis is missing.

## Evidence receipts

Each network/date row returns a receipt containing:
- receipt ID and date;
- provider report source and publisher analytics source;
- provider and first-party impression counts;
- provider-reported revenue and currency;
- missing impression count;
- observed eCPM and indicative exposure;
- reconciliation classification and explicit limitations.

The dashboard exposes the receipts alongside the financial summary. A reviewer can trace every displayed estimate to the two imported records that produced it.

## Required data import

Publisher CSV header:

`date,sessions,ad_requests,impressions,clicks`

The `impressions` column must be a genuine first-party measurement of ad impressions. It may be blank when unavailable. Do not populate it with ad requests.

Provider report CSV remains:

`date,impressions,clicks,revenue_usd`

## Acceptance test

Run the control plane locally, apply migrations, then:

```sh
npm run test:financial
```

The acceptance test checks the calculation, evidence receipt, and refusal to estimate when first-party impressions are missing. It uses test fixtures only; fixture values are not business evidence.

## Remaining validation before external commercial use

- Run migration 0007 against a clean local D1 database and an upgraded database.
- Run `npm run typecheck` and `npm run test:financial`.
- Validate CSVs against actual exports from each supported provider and analytics source.
- Add currency-normalisation provenance and exchange-rate timestamps before aggregating different currencies.
- Add source freshness, duplicate-import and date/timezone reconciliation checks.
- Validate any suspected discrepancy with the customer and provider before describing it as money lost.
