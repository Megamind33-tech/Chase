CREATE TABLE autonomous_runs (
  id TEXT PRIMARY KEY,
  scope_json TEXT NOT NULL,
  journey_json TEXT NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('queued','leased','running','passed','failed','verification_required','stopped')),
  runner_id TEXT,
  created_at TEXT NOT NULL,
  started_at TEXT,
  finished_at TEXT,
  report_key TEXT,
  stop_reason TEXT,
  duration_ms INTEGER,
  artifact_count INTEGER NOT NULL DEFAULT 0
);
CREATE INDEX autonomous_runs_status_created ON autonomous_runs(status, created_at);
