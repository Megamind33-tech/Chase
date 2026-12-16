-- Integration status, sync history and error log. Credentials are stored AES-GCM encrypted.
ALTER TABLE integrations ADD COLUMN status TEXT NOT NULL DEFAULT 'not_configured'; -- not_configured|configured|ok|error
ALTER TABLE integrations ADD COLUMN last_sync_at TEXT;
ALTER TABLE integrations ADD COLUMN last_success_at TEXT;
ALTER TABLE integrations ADD COLUMN last_error TEXT;
CREATE TABLE integration_syncs (
  id INTEGER PRIMARY KEY AUTOINCREMENT, network TEXT NOT NULL, started_at TEXT NOT NULL, finished_at TEXT,
  kind TEXT NOT NULL,          -- api|csv
  ok INTEGER, rows INTEGER DEFAULT 0, range_start TEXT, range_end TEXT, error TEXT
);
CREATE INDEX integration_syncs_net ON integration_syncs(network, started_at);
ALTER TABLE revenue_reports ADD COLUMN currency TEXT NOT NULL DEFAULT 'USD';
