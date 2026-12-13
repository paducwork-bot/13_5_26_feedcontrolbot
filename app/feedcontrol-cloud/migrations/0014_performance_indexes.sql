-- Migration 0014: Performance indexes for D1 hot paths (verified via EXPLAIN QUERY PLAN).
-- Local migration only; review before applying to any remote development D1 database.

CREATE INDEX IF NOT EXISTS idx_sent_history_ts_vid
  ON Sent_History(timestamp DESC, video_id);

CREATE INDEX IF NOT EXISTS idx_account_evidence_assessment
  ON Account_Evidence(assessment_id);

CREATE INDEX IF NOT EXISTS idx_post_observations_assessment
  ON Post_Observations(assessment_id);

CREATE INDEX IF NOT EXISTS idx_catalog_routes_profile_url
  ON Catalog_Routes(profile_url);

CREATE INDEX IF NOT EXISTS idx_account_reviews_created
  ON Account_Reviews(created_at DESC);

CREATE INDEX IF NOT EXISTS idx_weak_reviews_msg
  ON Weak_Account_Reviews(telegram_message_id)
  WHERE telegram_message_id IS NOT NULL;

CREATE INDEX IF NOT EXISTS idx_weak_reviews_notified_at
  ON Weak_Account_Reviews(notified_at DESC)
  WHERE notified_at IS NOT NULL;

CREATE INDEX IF NOT EXISTS idx_accounts_lower_profile_url
  ON Accounts(LOWER(profile_url));

CREATE INDEX IF NOT EXISTS idx_links_lower_profile_url
  ON Links(LOWER(profile_url));

CREATE INDEX IF NOT EXISTS idx_delivery_status_updated_at
  ON Delivery_Status(updated_at);

CREATE INDEX IF NOT EXISTS idx_recommendation_requests_active_status
  ON Recommendation_Requests(status, created_at)
  WHERE status IN ('queued', 'running');
