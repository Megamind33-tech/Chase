-- Runner registry: tracks each external runner (k6 or browser-probe) and its region, for
-- health monitoring and geographic coverage. Runners self-register and heartbeat.
CREATE TABLE runners (
  id TEXT PRIMARY KEY, kind TEXT NOT NULL, region TEXT NOT NULL,
  version TEXT, first_seen TEXT NOT NULL, last_seen TEXT NOT NULL,
  jobs_done INTEGER NOT NULL DEFAULT 0, last_job_at TEXT
);
CREATE INDEX runners_region ON runners(region, kind);
