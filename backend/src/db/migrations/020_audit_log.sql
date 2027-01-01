-- History of every change to accounts, subjects, assignments, groups and
-- memberships.
--
-- There are no foreign keys on purpose: a row must outlive the account, subject,
-- assignment or group it is about. People are stored by ID only, so a deleted
-- account leaves no name behind.
CREATE TABLE IF NOT EXISTS audit_log (
  id BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  actor_id UUID NOT NULL,
  action VARCHAR(50) NOT NULL,
  user_id UUID,
  subject_id UUID,
  subject_name VARCHAR(100),
  assignment_id UUID,
  assignment_name VARCHAR(100),
  group_id UUID,
  group_name VARCHAR(100),
  details JSONB
);

-- For the daily clean-up of old rows
CREATE INDEX IF NOT EXISTS idx_audit_log_created_at ON audit_log(created_at);
