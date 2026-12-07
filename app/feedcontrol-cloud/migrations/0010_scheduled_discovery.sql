-- Scheduled autonomous discovery powered by the /find_new recommendation pipeline.

ALTER TABLE Recommendation_Requests
  ADD COLUMN max_results INTEGER NOT NULL DEFAULT 5;

ALTER TABLE Recommendation_Requests
  ADD COLUMN request_source TEXT NOT NULL DEFAULT 'manual'
  CHECK(request_source IN ('manual', 'discovery'));

CREATE INDEX IF NOT EXISTS idx_recommendation_requests_source_status
  ON Recommendation_Requests(request_source, status, created_at);

CREATE TABLE IF NOT EXISTS Discovery_Schedules (
  user_id TEXT PRIMARY KEY,
  chat_id TEXT NOT NULL DEFAULT '',
  enabled INTEGER NOT NULL DEFAULT 1 CHECK(enabled IN (0, 1)),
  prompt_text TEXT NOT NULL DEFAULT '',
  parsed_constraints_json TEXT NOT NULL DEFAULT '{}',
  selected_platforms_json TEXT NOT NULL DEFAULT '["tiktok","youtube","douyin","bilibili"]',
  daily_limit INTEGER NOT NULL DEFAULT 3 CHECK(daily_limit >= 1 AND daily_limit <= 10),
  interval_hours INTEGER NOT NULL DEFAULT 24 CHECK(interval_hours >= 6 AND interval_hours <= 720),
  last_run_at TEXT,
  next_run_at TEXT,
  last_request_id TEXT,
  last_error TEXT,
  created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
);

INSERT OR IGNORE INTO Discovery_Schedules (
  user_id,
  chat_id,
  enabled,
  prompt_text,
  parsed_constraints_json,
  selected_platforms_json,
  daily_limit,
  interval_hours
) VALUES (
  'default',
  '',
  1,
  '',
  '{}',
  '["tiktok","youtube","douyin","bilibili"]',
  3,
  24
);
