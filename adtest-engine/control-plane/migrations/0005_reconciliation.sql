-- First-party analytics: the publisher's OWN record of real visitors (e.g. from their site
-- analytics export). Compared against imported provider reports to find reconciliation gaps.
-- This is genuine traffic the operator measured; it is never produced by synthetic testing.
CREATE TABLE first_party_analytics (
  network TEXT NOT NULL, date TEXT NOT NULL,
  sessions INTEGER, ad_requests INTEGER, clicks INTEGER,
  source TEXT NOT NULL, imported_at TEXT NOT NULL,
  PRIMARY KEY (network, date)
);
