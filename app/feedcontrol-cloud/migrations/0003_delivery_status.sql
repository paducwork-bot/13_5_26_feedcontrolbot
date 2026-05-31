CREATE TABLE IF NOT EXISTS Delivery_Status (
  video_id TEXT PRIMARY KEY,
  profile_url TEXT,
  topic_name TEXT,
  thread_id INTEGER,
  platform TEXT,
  post_url TEXT,
  status TEXT NOT NULL,
  telegram_message_ids TEXT,
  error TEXT,
  updated_at DATETIME DEFAULT CURRENT_TIMESTAMP
);

CREATE INDEX IF NOT EXISTS idx_delivery_status_status ON Delivery_Status(status);
CREATE INDEX IF NOT EXISTS idx_delivery_status_profile_url ON Delivery_Status(profile_url);
