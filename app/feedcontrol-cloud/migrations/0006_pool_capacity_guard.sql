-- Do not approve an assessment when any requested pool cannot accept it.
CREATE TRIGGER approval_pool_capacity_guard BEFORE UPDATE OF status ON Account_Reviews
WHEN NEW.status = 'approved' AND OLD.status = 'pending_review' AND EXISTS (
  SELECT 1
  FROM Account_Assessments s
  JOIN json_each(s.topic_ids) t
  JOIN Pools p ON p.topic_id = t.value
  WHERE s.assessment_id = NEW.review_id
    AND (
      SELECT COUNT(*)
      FROM Pool_Memberships m
      WHERE m.pool_id = p.pool_id AND m.account_key <> s.account_key
    ) >= p.target_max
)
BEGIN
  SELECT RAISE(ABORT, 'pool_capacity');
END;
