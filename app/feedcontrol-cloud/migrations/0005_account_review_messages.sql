CREATE TABLE Account_Review_Messages (
  review_id TEXT NOT NULL REFERENCES Account_Reviews(review_id) ON DELETE CASCADE,
  chat_id TEXT NOT NULL,
  message_id INTEGER NOT NULL,
  created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  PRIMARY KEY(review_id, chat_id, message_id)
);
CREATE INDEX idx_account_review_messages_review
  ON Account_Review_Messages(review_id);
