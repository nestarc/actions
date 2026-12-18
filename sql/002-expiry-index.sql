-- Optional, compatible with the original v1 reader and writer.
CREATE INDEX nestarc_action_expiry ON nestarc_actions (tenant_id, expires_at_ms)
  WHERE state IN ('pending', 'approved');
