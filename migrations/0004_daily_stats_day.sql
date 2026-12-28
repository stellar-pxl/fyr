-- Find the oldest rollups across all monitors without scanning the full history.
CREATE INDEX idx_daily_stats_day ON daily_stats (day);
