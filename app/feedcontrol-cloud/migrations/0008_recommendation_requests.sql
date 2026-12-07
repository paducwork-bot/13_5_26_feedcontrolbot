-- Additive recommendation requests, durable user taste sources/profiles, and atomic triggers.

CREATE TABLE IF NOT EXISTS User_Taste_Sources (
  user_id TEXT NOT NULL DEFAULT 'default',
  profile_url TEXT NOT NULL,
  account_key TEXT,
  source_type TEXT NOT NULL CHECK(source_type IN ('manual_link', 'approved')),
  saved_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  PRIMARY KEY (user_id, profile_url)
);

CREATE INDEX IF NOT EXISTS idx_user_taste_sources_account_key
  ON User_Taste_Sources(user_id, account_key);

CREATE TABLE IF NOT EXISTS User_Taste_Profiles (
  user_id TEXT PRIMARY KEY,
  source_revision INTEGER NOT NULL DEFAULT 1,
  built_revision INTEGER NOT NULL DEFAULT 0,
  warehouse_fingerprint TEXT,
  source_account_count INTEGER NOT NULL DEFAULT 0,
  deterministic_stats_json TEXT,
  profile_summary_json TEXT,
  profile_text TEXT,
  updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
);

CREATE TABLE IF NOT EXISTS Recommendation_Requests (
  request_id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL DEFAULT 'default',
  chat_id TEXT NOT NULL,
  status TEXT NOT NULL CHECK(status IN ('draft', 'queued', 'running', 'completed', 'failed', 'cancelled')),
  draft_version INTEGER NOT NULL DEFAULT 1,
  mode TEXT NOT NULL CHECK(mode IN ('query_with_taste', 'similar_only')),
  raw_query TEXT NOT NULL,
  parsed_constraints_json TEXT NOT NULL,
  unresolved_fields_json TEXT NOT NULL DEFAULT '[]',
  selected_platforms_json TEXT NOT NULL,
  taste_profile_version INTEGER,
  claim_token TEXT,
  lease_until TEXT,
  result_summary_json TEXT,
  error_code TEXT,
  created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
);

CREATE INDEX IF NOT EXISTS idx_recommendation_requests_status
  ON Recommendation_Requests(status, created_at);

CREATE TABLE IF NOT EXISTS Recommendation_Candidates (
  candidate_id TEXT PRIMARY KEY,
  request_id TEXT NOT NULL REFERENCES Recommendation_Requests(request_id),
  platform TEXT NOT NULL,
  profile_url TEXT NOT NULL,
  account_key TEXT,
  matched_post_id TEXT,
  matched_post_url TEXT,
  rank_order INTEGER NOT NULL,
  verification_status TEXT NOT NULL CHECK(verification_status IN ('verified', 'partial_unverified')),
  unverified_fields_json TEXT NOT NULL DEFAULT '[]',
  fit_summary TEXT NOT NULL,
  evidence_json TEXT NOT NULL,
  created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  UNIQUE(request_id, profile_url)
);

CREATE INDEX IF NOT EXISTS idx_recommendation_candidates_request
  ON Recommendation_Candidates(request_id, rank_order);

-- Seed default taste profile so the runner builds the initial profile automatically.
INSERT OR IGNORE INTO User_Taste_Profiles (user_id, source_revision, built_revision)
VALUES ('default', 1, 0);

-- Backfill durable taste sources from existing Links (manual_link) and approved Account_Reviews.
INSERT OR IGNORE INTO User_Taste_Sources (user_id, profile_url, account_key, source_type)
SELECT
  'default',
  l.profile_url,
  (SELECT a.account_key FROM Accounts a WHERE a.profile_url = l.profile_url LIMIT 1),
  'manual_link'
FROM Links l;

INSERT INTO User_Taste_Sources (user_id, profile_url, account_key, source_type)
SELECT
  'default',
  a.profile_url,
  a.account_key,
  'approved'
FROM Accounts a
WHERE EXISTS (
  SELECT 1
  FROM Account_Assessments s
  JOIN Account_Reviews r ON r.review_id = s.assessment_id
  WHERE s.account_key = a.account_key
    AND r.status = 'approved'
)
ON CONFLICT(user_id, profile_url) DO UPDATE SET
  account_key = COALESCE(excluded.account_key, User_Taste_Sources.account_key),
  source_type = 'approved';

-- Keep User_Taste_Sources and source_revision synchronized atomically without deleting on lifecycle cleanup.
CREATE TRIGGER IF NOT EXISTS taste_source_on_link_insert
AFTER INSERT ON Links
BEGIN
  INSERT INTO User_Taste_Sources (user_id, profile_url, account_key, source_type)
  VALUES (
    'default',
    NEW.profile_url,
    (SELECT a.account_key FROM Accounts a WHERE a.profile_url = NEW.profile_url LIMIT 1),
    'manual_link'
  )
  ON CONFLICT(user_id, profile_url) DO UPDATE SET
    account_key = COALESCE(User_Taste_Sources.account_key, excluded.account_key);

  INSERT INTO User_Taste_Profiles (user_id, source_revision, built_revision, updated_at)
  VALUES ('default', 1, 0, CURRENT_TIMESTAMP)
  ON CONFLICT(user_id) DO UPDATE SET
    source_revision = User_Taste_Profiles.source_revision + 1,
    updated_at = CURRENT_TIMESTAMP;
END;

CREATE TRIGGER IF NOT EXISTS taste_source_on_review_approve
AFTER UPDATE OF status ON Account_Reviews
WHEN NEW.status = 'approved' AND OLD.status = 'pending_review'
BEGIN
  INSERT INTO User_Taste_Sources (user_id, profile_url, account_key, source_type)
  SELECT 'default', a.profile_url, a.account_key, 'approved'
  FROM Account_Assessments s
  JOIN Accounts a ON a.account_key = s.account_key
  WHERE s.assessment_id = NEW.review_id
  ON CONFLICT(user_id, profile_url) DO UPDATE SET
    account_key = COALESCE(excluded.account_key, User_Taste_Sources.account_key),
    source_type = 'approved';

  INSERT INTO User_Taste_Profiles (user_id, source_revision, built_revision, updated_at)
  VALUES ('default', 1, 0, CURRENT_TIMESTAMP)
  ON CONFLICT(user_id) DO UPDATE SET
    source_revision = User_Taste_Profiles.source_revision + 1,
    updated_at = CURRENT_TIMESTAMP;
END;
