-- A queued probe may start well after its cron tick. Keep both timestamps.
ALTER TABLE monitor_state ADD COLUMN last_scheduled_at INTEGER;
ALTER TABLE monitor_state ADD COLUMN previous_status TEXT NOT NULL DEFAULT 'unknown';

-- One pending notification per subscription and transition. Resolve secrets only at send time.
CREATE TABLE alert_outbox (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  alert_id TEXT NOT NULL,
  adapter TEXT NOT NULL,
  url_env TEXT NOT NULL,
  monitor_id TEXT NOT NULL,
  previous_status TEXT NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('up', 'down')),
  checked_at INTEGER NOT NULL,
  consecutive_failures INTEGER NOT NULL,
  status_code INTEGER,
  latency_ms INTEGER NOT NULL,
  error TEXT,
  attempts INTEGER NOT NULL DEFAULT 0,
  available_at INTEGER NOT NULL DEFAULT 0
);

CREATE INDEX idx_alert_delivery_order ON alert_outbox (alert_id, monitor_id, id);
