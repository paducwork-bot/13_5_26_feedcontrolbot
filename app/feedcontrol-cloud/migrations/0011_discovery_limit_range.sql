-- Expand Discovery_Schedules.daily_limit range to 3..20 (presets 3, 5, 10, 20 + custom input).

CREATE TABLE Discovery_Schedules_v2 (
  user_id TEXT PRIMARY KEY,
  chat_id TEXT NOT NULL DEFAULT '',
  enabled INTEGER NOT NULL DEFAULT 1 CHECK(enabled IN (0, 1)),
  prompt_text TEXT NOT NULL DEFAULT '',
  parsed_constraints_json TEXT NOT NULL DEFAULT '{}',
  selected_platforms_json TEXT NOT NULL DEFAULT '["tiktok","youtube","douyin","bilibili"]',
  daily_limit INTEGER NOT NULL DEFAULT 3 CHECK(daily_limit >= 3 AND daily_limit <= 20),
  interval_hours INTEGER NOT NULL DEFAULT 24 CHECK(interval_hours >= 6 AND interval_hours <= 720),
  last_run_at TEXT,
  next_run_at TEXT,
  last_request_id TEXT,
  last_error TEXT,
  created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
);

INSERT INTO Discovery_Schedules_v2 (
  user_id,
  chat_id,
  enabled,
  prompt_text,
  parsed_constraints_json,
  selected_platforms_json,
  daily_limit,
  interval_hours,
  last_run_at,
  next_run_at,
  last_request_id,
  last_error,
  created_at,
  updated_at
)
SELECT
  user_id,
  chat_id,
  enabled,
  prompt_text,
  parsed_constraints_json,
  selected_platforms_json,
  MAX(3, MIN(20, daily_limit)),
  interval_hours,
  last_run_at,
  next_run_at,
  last_request_id,
  last_error,
  created_at,
  updated_at
FROM Discovery_Schedules;

DROP TABLE Discovery_Schedules;

ALTER TABLE Discovery_Schedules_v2 RENAME TO Discovery_Schedules;
