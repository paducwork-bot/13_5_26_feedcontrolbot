-- Track user actions (enqueued/dismissed) on recommendation candidates and trigger gentle taste rebuilds.

ALTER TABLE Recommendation_Candidates ADD COLUMN display_name TEXT;
ALTER TABLE Recommendation_Candidates ADD COLUMN handle TEXT;
ALTER TABLE Recommendation_Candidates
  ADD COLUMN user_action TEXT NOT NULL DEFAULT 'pending'
  CHECK(user_action IN ('pending', 'enqueued', 'dismissed'));
ALTER TABLE Recommendation_Candidates ADD COLUMN action_at TEXT;

CREATE INDEX IF NOT EXISTS idx_recommendation_candidates_action
  ON Recommendation_Candidates(user_action, action_at);

CREATE TRIGGER IF NOT EXISTS taste_profile_on_candidate_dismiss
AFTER UPDATE OF user_action ON Recommendation_Candidates
WHEN NEW.user_action = 'dismissed' AND OLD.user_action != 'dismissed'
BEGIN
  INSERT INTO User_Taste_Profiles (user_id, source_revision, built_revision, updated_at)
  VALUES (
    COALESCE((SELECT r.user_id FROM Recommendation_Requests r WHERE r.request_id = NEW.request_id), 'default'),
    1,
    0,
    CURRENT_TIMESTAMP
  )
  ON CONFLICT(user_id) DO UPDATE SET
    source_revision = User_Taste_Profiles.source_revision + 1,
    updated_at = CURRENT_TIMESTAMP;
END;
