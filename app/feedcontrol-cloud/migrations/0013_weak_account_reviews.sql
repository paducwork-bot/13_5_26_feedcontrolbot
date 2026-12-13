CREATE TABLE IF NOT EXISTS Weak_Account_Reviews (
  review_id TEXT PRIMARY KEY,
  profile_url TEXT NOT NULL UNIQUE,
  account_key TEXT,
  platform TEXT NOT NULL CHECK(platform IN ('tiktok','youtube','douyin','bilibili')),
  handle TEXT,
  display_name TEXT,
  status TEXT NOT NULL DEFAULT 'pending' CHECK(status IN ('pending','archived','kept')),
  aqs_score REAL NOT NULL,
  tier TEXT NOT NULL CHECK(tier IN ('S','A','B','C','D','P')),
  confidence TEXT NOT NULL,
  warehouse_videos INTEGER NOT NULL DEFAULT 0,
  followers INTEGER,
  med_likes INTEGER,
  p2_consistency REAL,
  pillars_json TEXT NOT NULL DEFAULT '{}',
  flags_json TEXT NOT NULL DEFAULT '[]',
  reason_summary TEXT NOT NULL DEFAULT '',
  evidence_json TEXT NOT NULL DEFAULT '{}',
  notification_status TEXT NOT NULL DEFAULT 'pending' CHECK(notification_status IN ('pending','sent','failed')),
  telegram_chat_id TEXT,
  telegram_message_id INTEGER,
  notified_at TEXT,
  reviewer_id TEXT,
  decision_at TEXT,
  snooze_until TEXT,
  created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
);

CREATE INDEX IF NOT EXISTS idx_weak_account_reviews_queue
  ON Weak_Account_Reviews(status, notification_status, aqs_score ASC, created_at ASC);

CREATE INDEX IF NOT EXISTS idx_weak_account_reviews_snooze
  ON Weak_Account_Reviews(status, snooze_until);
