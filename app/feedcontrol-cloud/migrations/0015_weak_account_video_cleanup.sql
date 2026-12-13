ALTER TABLE Weak_Account_Reviews
  ADD COLUMN warehouse_cleanup_status TEXT NOT NULL DEFAULT 'none'
  CHECK(warehouse_cleanup_status IN ('none','pending','done','failed'));

ALTER TABLE Weak_Account_Reviews
  ADD COLUMN deleted_videos_count INTEGER NOT NULL DEFAULT 0;

ALTER TABLE Weak_Account_Reviews
  ADD COLUMN cleanup_completed_at TEXT;

UPDATE Weak_Account_Reviews
SET warehouse_cleanup_status = 'pending'
WHERE status = 'archived' AND warehouse_cleanup_status = 'none';

CREATE INDEX IF NOT EXISTS idx_weak_account_reviews_cleanup
  ON Weak_Account_Reviews(status, warehouse_cleanup_status);
