-- Configuration and history. Synthetic test data and real advertising data live in
-- separate tables and are never summed together.
CREATE TABLE settings (key TEXT PRIMARY KEY, value TEXT NOT NULL);
INSERT INTO settings VALUES
 ('daily_budget_usd','1.00'), ('monthly_budget_usd','20.00'), ('max_vus','200'), ('max_visits_per_run','50000');

-- Hosts the platform may load-test. A host is usable only after the verification token
-- has been served at https://<host>/.well-known/adtest-verify.txt (checked by runner + API).
CREATE TABLE authorized_targets (
  host TEXT PRIMARY KEY, verify_token TEXT NOT NULL, verified_at TEXT, note TEXT
);

CREATE TABLE campaigns (
  id TEXT PRIMARY KEY, name TEXT NOT NULL, target_url TEXT NOT NULL,
  mode TEXT NOT NULL CHECK (mode IN ('http','browser')),
  vus INTEGER NOT NULL, duration_s INTEGER NOT NULL, visits_target INTEGER NOT NULL,
  daily_visit_cap INTEGER NOT NULL DEFAULT 10000,
  interval_minutes INTEGER,               -- NULL = manual only
  profile TEXT NOT NULL DEFAULT '{}',     -- viewport, pages, think time, latency, error injection, region
  enabled INTEGER NOT NULL DEFAULT 1,
  last_scheduled_at TEXT, created_at TEXT NOT NULL
);

CREATE TABLE runs (
  id TEXT PRIMARY KEY, campaign_id TEXT NOT NULL REFERENCES campaigns(id),
  status TEXT NOT NULL,     -- queued|leased|running|succeeded|failed|stopped|blocked
  trigger TEXT NOT NULL,    -- manual|schedule
  runner_id TEXT, ingest_key TEXT NOT NULL,
  created_at TEXT NOT NULL, started_at TEXT, finished_at TEXT,
  visits INTEGER DEFAULT 0, http_reqs INTEGER DEFAULT 0, http_failed INTEGER DEFAULT 0,
  p95_ms REAL, page_ok INTEGER DEFAULT 0, page_fail INTEGER DEFAULT 0,
  ad_containers_rendered INTEGER DEFAULT 0, ad_request_failures INTEGER DEFAULT 0,
  lcp_p90_ms REAL, cost_usd REAL DEFAULT 0, report_key TEXT, stop_reason TEXT
);
CREATE INDEX runs_campaign ON runs(campaign_id, created_at);

-- SYNTHETIC ONLY. Emitted by the lab ad tag; never sent to an ad network.
CREATE TABLE synthetic_events (
  id INTEGER PRIMARY KEY AUTOINCREMENT, run_id TEXT NOT NULL, type TEXT NOT NULL CHECK (type IN ('impression','click')),
  placement TEXT, session_id TEXT, ts TEXT NOT NULL, ua TEXT, webdriver INTEGER, ivt_label TEXT, ivt_reasons TEXT
);
CREATE INDEX synth_run ON synthetic_events(run_id);

-- REAL advertising statistics, only from authorised reporting APIs / publisher exports.
CREATE TABLE revenue_reports (
  network TEXT NOT NULL, date TEXT NOT NULL, impressions INTEGER, clicks INTEGER,
  revenue_usd REAL, source TEXT NOT NULL, imported_at TEXT NOT NULL,
  PRIMARY KEY (network, date)
);

CREATE TABLE costs (
  id INTEGER PRIMARY KEY AUTOINCREMENT, date TEXT NOT NULL, run_id TEXT, category TEXT NOT NULL, amount_usd REAL NOT NULL
);
CREATE INDEX costs_date ON costs(date);

CREATE TABLE integrations (network TEXT PRIMARY KEY, enabled INTEGER NOT NULL DEFAULT 0, config TEXT NOT NULL DEFAULT '{}');
