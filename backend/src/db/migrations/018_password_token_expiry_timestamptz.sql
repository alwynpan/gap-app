-- 018: Store password link expiry as an absolute instant.
--
-- `expires_at` was TIMESTAMP, so the backend's UTC offset was dropped on write
-- and a link lived hours too long or too short whenever the backend and the
-- database ran in different time zones.
--
-- Existing links are read as UTC, the default zone of the shipped containers.

ALTER TABLE password_reset_tokens
  ALTER COLUMN expires_at TYPE TIMESTAMPTZ USING expires_at AT TIME ZONE 'UTC';
