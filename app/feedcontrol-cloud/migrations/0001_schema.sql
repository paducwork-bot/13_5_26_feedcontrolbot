CREATE TABLE IF NOT EXISTS Topics (
  topic_name TEXT PRIMARY KEY,
  thread_id INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS Links (
  id TEXT PRIMARY KEY,
  profile_url TEXT NOT NULL UNIQUE,
  topic_name TEXT NOT NULL,
  FOREIGN KEY (topic_name) REFERENCES Topics(topic_name) ON DELETE CASCADE
);

CREATE TABLE IF NOT EXISTS Sent_History (
  video_id TEXT PRIMARY KEY,
  profile_url TEXT,
  timestamp DATETIME DEFAULT CURRENT_TIMESTAMP
);

CREATE INDEX IF NOT EXISTS idx_links_topic_name ON Links(topic_name);
CREATE INDEX IF NOT EXISTS idx_sent_history_profile_url ON Sent_History(profile_url);
