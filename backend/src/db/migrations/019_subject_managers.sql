-- 019: Subject managers replace assignment managers.
--
-- A manager now looks after a whole subject. Anyone who manages at least one
-- assignment gets every assignment in that subject, so this widens access for
-- people who managed only part of one.

UPDATE roles SET name = 'subject_manager', updated_at = CURRENT_TIMESTAMP
WHERE name = 'assignment_manager';

CREATE TABLE IF NOT EXISTS subject_managers (
  user_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  subject_id UUID NOT NULL REFERENCES subjects(id) ON DELETE CASCADE,
  created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
  PRIMARY KEY (user_id, subject_id)
);
CREATE INDEX IF NOT EXISTS idx_subject_managers_subject_id ON subject_managers(subject_id);

-- The role check leaves out rows kept for people who are no longer managers.
INSERT INTO subject_managers (user_id, subject_id)
SELECT DISTINCT am.user_id, a.subject_id
FROM assignment_managers am
JOIN assignments a ON a.id = am.assignment_id
JOIN users u ON u.id = am.user_id
JOIN roles r ON r.id = u.role_id
WHERE r.name = 'subject_manager'
ON CONFLICT (user_id, subject_id) DO NOTHING;

DROP TABLE assignment_managers;
