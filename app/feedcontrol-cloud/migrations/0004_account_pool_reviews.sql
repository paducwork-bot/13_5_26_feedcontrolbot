CREATE TABLE Accounts (
  account_key TEXT PRIMARY KEY,
  platform TEXT NOT NULL CHECK(platform IN ('tiktok','youtube','douyin','bilibili')),
  platform_account_id TEXT NOT NULL,
  handle TEXT,
  display_name TEXT,
  profile_url TEXT NOT NULL UNIQUE,
  monitoring_status TEXT NOT NULL DEFAULT 'candidate' CHECK(monitoring_status IN ('candidate','active','paused','archived')),
  updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  UNIQUE(platform, platform_account_id)
);
CREATE TABLE Account_Snapshots (
  snapshot_id TEXT PRIMARY KEY,
  account_key TEXT NOT NULL REFERENCES Accounts(account_key),
  observed_at TEXT NOT NULL,
  followers INTEGER CHECK(followers IS NULL OR followers >= 0),
  total_likes INTEGER CHECK(total_likes IS NULL OR total_likes >= 0),
  latest_post_at TEXT,
  access_status TEXT NOT NULL CHECK(access_status IN ('accessible','not_found','access_error','unknown')),
  coverage TEXT NOT NULL,
  source_ref TEXT NOT NULL
);
CREATE INDEX idx_account_snapshots ON Account_Snapshots(account_key, observed_at DESC);
CREATE TABLE Account_Assessments (
  assessment_id TEXT PRIMARY KEY,
  payload_hash TEXT NOT NULL,
  account_key TEXT NOT NULL REFERENCES Accounts(account_key),
  snapshot_id TEXT NOT NULL REFERENCES Account_Snapshots(snapshot_id),
  version INTEGER NOT NULL,
  language_codes TEXT NOT NULL CHECK(json_valid(language_codes) AND json_array_length(language_codes) <= 2),
  topic_ids TEXT NOT NULL CHECK(json_valid(topic_ids) AND json_array_length(topic_ids) <= 3),
  primary_big_topic TEXT,
  consistency_score INTEGER CHECK(consistency_score IS NULL OR consistency_score BETWEEN 0 AND 100),
  activity_status TEXT NOT NULL,
  evidence_summary TEXT NOT NULL,
  method_version TEXT NOT NULL,
  taxonomy_version TEXT NOT NULL,
  created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  UNIQUE(account_key, version)
);
CREATE TABLE Account_Evidence (
  evidence_id TEXT PRIMARY KEY,
  assessment_id TEXT NOT NULL REFERENCES Account_Assessments(assessment_id),
  source_ref TEXT NOT NULL,
  excerpt TEXT NOT NULL,
  topic_id TEXT,
  language_code TEXT
);
CREATE TABLE Posts (
  post_key TEXT PRIMARY KEY,
  account_key TEXT NOT NULL REFERENCES Accounts(account_key),
  platform_post_id TEXT NOT NULL,
  post_url TEXT NOT NULL,
  published_at TEXT,
  UNIQUE(account_key, platform_post_id)
);
CREATE TABLE Post_Observations (
  observation_id TEXT PRIMARY KEY,
  post_key TEXT NOT NULL REFERENCES Posts(post_key),
  assessment_id TEXT NOT NULL REFERENCES Account_Assessments(assessment_id),
  observed_at TEXT NOT NULL,
  caption TEXT NOT NULL,
  views INTEGER,
  likes INTEGER,
  shares INTEGER,
  comments INTEGER,
  UNIQUE(post_key, assessment_id)
);
CREATE TABLE Account_Reviews (
  review_id TEXT PRIMARY KEY REFERENCES Account_Assessments(assessment_id),
  status TEXT NOT NULL DEFAULT 'pending_review' CHECK(status IN ('pending_review','approved','rejected','superseded')),
  reviewer_id TEXT,
  decision_at TEXT,
  notification_status TEXT NOT NULL DEFAULT 'pending' CHECK(notification_status IN ('pending','sent','failed')),
  created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
);
CREATE TABLE Pools (
  pool_id TEXT PRIMARY KEY,
  topic_id TEXT NOT NULL,
  target_min INTEGER NOT NULL DEFAULT 30 CHECK(target_min BETWEEN 1 AND 50),
  target_max INTEGER NOT NULL DEFAULT 50 CHECK(target_max BETWEEN target_min AND 50),
  UNIQUE(topic_id)
);
CREATE TABLE Pool_Memberships (
  pool_id TEXT NOT NULL REFERENCES Pools(pool_id),
  account_key TEXT NOT NULL REFERENCES Accounts(account_key),
  review_id TEXT NOT NULL REFERENCES Account_Reviews(review_id),
  PRIMARY KEY(pool_id, account_key)
);
CREATE INDEX idx_pool_memberships_account ON Pool_Memberships(account_key);
CREATE TRIGGER pool_membership_account_limit BEFORE INSERT ON Pool_Memberships
WHEN NOT EXISTS (
  SELECT 1 FROM Pool_Memberships WHERE pool_id=NEW.pool_id AND account_key=NEW.account_key
) AND (SELECT COUNT(*) FROM Pool_Memberships WHERE account_key=NEW.account_key) >= 3
BEGIN
  SELECT RAISE(ABORT, 'account_pool_limit');
END;
CREATE TRIGGER pool_membership_capacity BEFORE INSERT ON Pool_Memberships
WHEN NOT EXISTS (
  SELECT 1 FROM Pool_Memberships WHERE pool_id=NEW.pool_id AND account_key=NEW.account_key
) AND (SELECT COUNT(*) FROM Pool_Memberships WHERE pool_id=NEW.pool_id) >= (
  SELECT target_max FROM Pools WHERE pool_id=NEW.pool_id
)
BEGIN
  SELECT RAISE(ABORT, 'pool_capacity');
END;
CREATE TABLE Catalog_Routes (
  account_key TEXT PRIMARY KEY REFERENCES Accounts(account_key),
  link_id TEXT NOT NULL,
  profile_url TEXT NOT NULL
);
CREATE TABLE Intake_Jobs (
  job_id TEXT PRIMARY KEY,
  source_url TEXT NOT NULL,
  platform TEXT NOT NULL,
  source TEXT NOT NULL CHECK(source IN ('shared','discovery','recheck')),
  policy_id TEXT,
  status TEXT NOT NULL DEFAULT 'queued' CHECK(status IN ('queued','running','completed','failed')),
  claim_token TEXT,
  lease_until TEXT,
  attempts INTEGER NOT NULL DEFAULT 0,
  result_ref TEXT,
  error_code TEXT,
  created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
);
CREATE UNIQUE INDEX idx_intake_open_url ON Intake_Jobs(source_url) WHERE status IN ('queued','running');
CREATE TABLE Discovery_Policies (
  policy_id TEXT PRIMARY KEY,
  platform TEXT NOT NULL,
  language_code TEXT NOT NULL,
  topic_id TEXT NOT NULL,
  keywords TEXT NOT NULL,
  auto_approve INTEGER NOT NULL DEFAULT 0 CHECK(auto_approve IN (0,1)),
  enabled INTEGER NOT NULL DEFAULT 1,
  last_run_at TEXT,
  last_error TEXT,
  UNIQUE(platform, language_code, topic_id)
);
CREATE TABLE Account_Checks (
  check_id TEXT PRIMARY KEY,
  profile_url TEXT NOT NULL,
  observed_at TEXT NOT NULL,
  access_status TEXT NOT NULL CHECK(access_status IN ('accessible','not_found','access_error')),
  latest_post_at TEXT,
  complete INTEGER NOT NULL DEFAULT 0,
  evidence TEXT NOT NULL
);
CREATE TABLE Account_Lifecycle_Events (
  event_id TEXT PRIMARY KEY,
  profile_url TEXT NOT NULL,
  action TEXT NOT NULL,
  evidence TEXT NOT NULL,
  created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
);
-- A decision and its entire pool projection commit together, including capacity checks.
CREATE TRIGGER project_approved_account AFTER UPDATE OF status ON Account_Reviews
WHEN NEW.status = 'approved' AND OLD.status = 'pending_review'
BEGIN
  DELETE FROM Pool_Memberships WHERE account_key = (SELECT account_key FROM Account_Assessments WHERE assessment_id = NEW.review_id);
  INSERT OR IGNORE INTO Pools(pool_id, topic_id)
    SELECT t.value, t.value
    FROM Account_Assessments s, json_each(s.topic_ids) t
    WHERE s.assessment_id = NEW.review_id;
  INSERT INTO Pool_Memberships(pool_id, account_key, review_id)
    SELECT p.pool_id, s.account_key, NEW.review_id FROM Account_Assessments s
    JOIN Pools p ON p.topic_id IN (SELECT value FROM json_each(s.topic_ids))
    WHERE s.assessment_id = NEW.review_id
      AND (SELECT COUNT(*) FROM Pool_Memberships m WHERE m.pool_id = p.pool_id) < p.target_max;
  DELETE FROM Links WHERE id IN (SELECT link_id FROM Catalog_Routes WHERE account_key = (SELECT account_key FROM Account_Assessments WHERE assessment_id = NEW.review_id));
  DELETE FROM Catalog_Routes WHERE account_key = (SELECT account_key FROM Account_Assessments WHERE assessment_id = NEW.review_id);
  UPDATE Accounts SET monitoring_status = CASE WHEN EXISTS(SELECT 1 FROM Pool_Memberships m WHERE m.account_key = Accounts.account_key) THEN 'active' ELSE 'paused' END, updated_at = CURRENT_TIMESTAMP
    WHERE account_key = (SELECT account_key FROM Account_Assessments WHERE assessment_id = NEW.review_id);
  INSERT INTO Links(id, profile_url, topic_name)
    SELECT 'pool:' || a.account_key, a.profile_url, s.primary_big_topic FROM Account_Assessments s
    JOIN Accounts a ON a.account_key = s.account_key WHERE s.assessment_id = NEW.review_id AND a.monitoring_status = 'active'
    ON CONFLICT(profile_url) DO UPDATE SET topic_name = excluded.topic_name;
  INSERT INTO Catalog_Routes(account_key, link_id, profile_url)
    SELECT a.account_key, l.id, l.profile_url FROM Account_Assessments s JOIN Accounts a ON a.account_key = s.account_key
    JOIN Links l ON l.profile_url = a.profile_url WHERE s.assessment_id = NEW.review_id AND a.monitoring_status = 'active';
END;
CREATE TRIGGER observation_creator_match BEFORE INSERT ON Post_Observations
WHEN (SELECT account_key FROM Posts WHERE post_key=NEW.post_key) !=
     (SELECT account_key FROM Account_Assessments WHERE assessment_id=NEW.assessment_id)
BEGIN
  SELECT RAISE(ABORT, 'post_creator_mismatch');
END;
