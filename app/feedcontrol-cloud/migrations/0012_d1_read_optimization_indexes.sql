-- Partial and composite indexes to eliminate full-table scans during 30s runner polling
-- and stay well under Cloudflare D1 free-tier daily rows_read limits (5,000,000/day).

-- Active queue lookups for POST /api/catalog/jobs/claim (excludes historical completed/failed rows).
CREATE INDEX IF NOT EXISTS idx_intake_jobs_active_queue
  ON Intake_Jobs(status, source, policy_id, created_at)
  WHERE status IN ('queued', 'running');

-- Active queued platform counts (0 rows read when idle).
CREATE INDEX IF NOT EXISTS idx_intake_jobs_active_platform
  ON Intake_Jobs(status, source, platform)
  WHERE status IN ('queued', 'running');

-- Fast lookup from Account_Reviews to originating Intake_Jobs row.
CREATE INDEX IF NOT EXISTS idx_intake_jobs_result_ref
  ON Intake_Jobs(result_ref, source)
  WHERE result_ref IS NOT NULL;

-- Status/recency summary queries (/pool_status, failed retries).
CREATE INDEX IF NOT EXISTS idx_intake_jobs_status_created
  ON Intake_Jobs(status, created_at DESC);

-- Pending review queue & notification scans (excludes approved/rejected/superseded rows).
CREATE INDEX IF NOT EXISTS idx_account_reviews_pending
  ON Account_Reviews(status, notification_status, created_at)
  WHERE status = 'pending_review';

-- Per-profile latest check lookup for GET /api/catalog/checks/due and check history.
CREATE INDEX IF NOT EXISTS idx_account_checks_profile_observed
  ON Account_Checks(profile_url, observed_at DESC, check_id DESC);

-- Active recommendation requests for POST /api/recommendations/claim (0 rows read when idle).
CREATE INDEX IF NOT EXISTS idx_recommendation_requests_active
  ON Recommendation_Requests(status, request_source, created_at)
  WHERE status IN ('queued', 'running');

-- Dismissed candidates lookup for Method A exclusions & gentle taste de-ranking.
CREATE INDEX IF NOT EXISTS idx_recommendation_candidates_dismissed
  ON Recommendation_Candidates(user_action, request_id, action_at DESC)
  WHERE user_action = 'dismissed';
