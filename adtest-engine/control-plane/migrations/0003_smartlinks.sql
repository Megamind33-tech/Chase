-- Smartlink Intelligence. Monitoring data only: checks are labelled, low-frequency and never
-- interact with landing pages. Revenue stays in revenue_reports (imported, real).
CREATE TABLE smartlinks (
  id TEXT PRIMARY KEY, url TEXT NOT NULL, provider TEXT NOT NULL, campaign TEXT, labels TEXT NOT NULL DEFAULT '',
  notes TEXT, owner TEXT, network TEXT,               -- network = adapter id for reporting (optional)
  interval_minutes INTEGER NOT NULL DEFAULT 60 CHECK (interval_minutes IN (5,15,60,1440)),
  enabled INTEGER NOT NULL DEFAULT 1, created_at TEXT NOT NULL, last_checked_at TEXT,
  baseline_domain TEXT                                 -- accepted final destination domain
);
CREATE TABLE smartlink_checks (
  id INTEGER PRIMARY KEY AUTOINCREMENT, link_id TEXT NOT NULL, ts TEXT NOT NULL,
  location TEXT NOT NULL,            -- measured location: Cloudflare colo (real), never simulated
  outcome TEXT NOT NULL,             -- ok|broken|loop|too_many_hops|ssl_error|network_error|timeout|blocked_by_robots
  hops INTEGER NOT NULL, total_ms INTEGER, final_url TEXT, final_domain TEXT, final_status INTEGER,
  ssl_ok INTEGER, category TEXT, category_signals TEXT, reputation TEXT, title TEXT, page_bytes INTEGER,
  chain_signature TEXT, error TEXT
);
CREATE INDEX sl_checks_link ON smartlink_checks(link_id, ts);
CREATE TABLE smartlink_hops (
  check_id INTEGER NOT NULL, n INTEGER NOT NULL, url TEXT NOT NULL, domain TEXT NOT NULL,
  status INTEGER, latency_ms INTEGER, kind TEXT NOT NULL,   -- http|meta_refresh|js_detected|final
  location_header TEXT, PRIMARY KEY (check_id, n)
);
CREATE TABLE alerts (
  id INTEGER PRIMARY KEY AUTOINCREMENT, link_id TEXT, provider TEXT, type TEXT NOT NULL, severity TEXT NOT NULL,
  message TEXT NOT NULL, evidence TEXT, recommendation TEXT, created_at TEXT NOT NULL, resolved_at TEXT
);
CREATE INDEX alerts_open ON alerts(resolved_at, type, link_id);
CREATE TABLE robots_cache (host TEXT PRIMARY KEY, body TEXT, fetched_at TEXT NOT NULL);
INSERT INTO settings VALUES ('smartlink_max_checks_per_provider_hour', '60');
