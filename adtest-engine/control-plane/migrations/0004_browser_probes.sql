-- Browser probes: Playwright + mitmproxy sessions run on external runners.
ALTER TABLE smartlinks ADD COLUMN probe_interval_minutes INTEGER;   -- NULL = browser probing off
ALTER TABLE smartlinks ADD COLUMN last_probe_at TEXT;
CREATE TABLE smartlink_probes (
  id INTEGER PRIMARY KEY AUTOINCREMENT, link_id TEXT NOT NULL, status TEXT NOT NULL,  -- queued|leased|done|failed
  requested_at TEXT NOT NULL, leased_at TEXT, finished_at TEXT, runner_id TEXT, region TEXT,
  check_id INTEGER, report_key TEXT, har_key TEXT,
  outcome TEXT, final_url TEXT, load_ms INTEGER, lcp_ms INTEGER, js_navigations INTEGER,
  cookies INTEGER, third_party_cookies INTEGER, cmp_detected INTEGER, blocked_requests INTEGER, error TEXT
);
CREATE INDEX probes_status ON smartlink_probes(status, id);
CREATE INDEX probes_link ON smartlink_probes(link_id, id);
