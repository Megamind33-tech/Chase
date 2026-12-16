-- Preserve Siemens' independent health signal alongside Chase's detailed redirect inspection.
CREATE TABLE IF NOT EXISTS smartlink_checker_results (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  check_id INTEGER NOT NULL,
  checker TEXT NOT NULL,
  status TEXT NOT NULL,
  http_status INTEGER,
  error TEXT,
  checked_at TEXT NOT NULL,
  service_url TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS smartlink_checker_results_check ON smartlink_checker_results(check_id);
