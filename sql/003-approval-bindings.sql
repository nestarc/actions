-- Optional. Install after 001-actions before enabling bindApproval in the host policy.
-- Do not infer bindings for older approvals from today's permissions.
BEGIN;
CREATE TABLE nestarc_approval_bindings (
  tenant_id text NOT NULL,
  action_id text NOT NULL,
  approver_id text NOT NULL,
  issuance_id text NOT NULL CHECK (issuance_id <> ''),
  generation_id text CHECK (generation_id <> ''),
  PRIMARY KEY (tenant_id, action_id),
  FOREIGN KEY (tenant_id, action_id) REFERENCES nestarc_actions (tenant_id, action_id)
);
ALTER TABLE nestarc_approval_bindings ENABLE ROW LEVEL SECURITY;
ALTER TABLE nestarc_approval_bindings FORCE ROW LEVEL SECURITY;
CREATE POLICY nestarc_approval_read ON nestarc_approval_bindings FOR SELECT
  USING (tenant_id = nullif(current_setting('nestarc.tenant_id',true),''));
-- ActionsService locks the pending action before calling the approval policy.
-- Never allow a runtime writer to backfill a decision after that transition.
CREATE POLICY nestarc_approval_record ON nestarc_approval_bindings FOR INSERT
  WITH CHECK (
    tenant_id = nullif(current_setting('nestarc.tenant_id',true),'')
    AND EXISTS (
      SELECT 1 FROM nestarc_actions AS a
      WHERE a.tenant_id = nestarc_approval_bindings.tenant_id
        AND a.action_id = nestarc_approval_bindings.action_id
        AND a.state = 'pending'
      FOR SHARE
    )
  );
COMMIT;
