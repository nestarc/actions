-- Apply once as the schema owner. Use a restricted role for the runtime.
BEGIN;

CREATE TABLE nestarc_actions (
  tenant_id text NOT NULL,
  action_id text NOT NULL,
  name text NOT NULL,
  business_key text NOT NULL,
  format_version smallint NOT NULL DEFAULT 1,
  principal_id text NOT NULL,
  agent_id text NOT NULL,
  grant_id text NOT NULL,
  input jsonb NOT NULL CHECK (jsonb_typeof(input) = 'object'),
  digest text NOT NULL,
  preview_digest text NOT NULL,
  summary jsonb NOT NULL CHECK (jsonb_typeof(summary) = 'object'),
  policy_version text NOT NULL,
  expires_at_ms bigint NOT NULL,
  state text NOT NULL CHECK (state IN ('pending','approved','rejected','revoked','executed')),
  approver_id text,
  result jsonb,
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  PRIMARY KEY (tenant_id, action_id),
  UNIQUE (tenant_id, name, business_key),
  CHECK ((state = 'executed') = (result IS NOT NULL)),
  CHECK (state NOT IN ('approved','executed') OR approver_id IS NOT NULL),
  CHECK (approver_id IS NULL OR agent_id <> approver_id)
);

CREATE TABLE nestarc_action_events (
  event_id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  tenant_id text NOT NULL,
  action_id text NOT NULL,
  state text NOT NULL,
  performed_by text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  FOREIGN KEY (tenant_id, action_id) REFERENCES nestarc_actions (tenant_id, action_id),
  UNIQUE (tenant_id, action_id, state)
);

ALTER TABLE nestarc_actions ENABLE ROW LEVEL SECURITY;
ALTER TABLE nestarc_actions FORCE ROW LEVEL SECURITY;
CREATE POLICY nestarc_actions_tenant ON nestarc_actions
  USING (tenant_id = nullif(current_setting('nestarc.tenant_id',true),''))
  WITH CHECK (tenant_id = nullif(current_setting('nestarc.tenant_id',true),''));
ALTER TABLE nestarc_action_events ENABLE ROW LEVEL SECURITY;
ALTER TABLE nestarc_action_events FORCE ROW LEVEL SECURITY;
CREATE POLICY nestarc_events_tenant ON nestarc_action_events
  USING (tenant_id = nullif(current_setting('nestarc.tenant_id',true),''))
  WITH CHECK (tenant_id = nullif(current_setting('nestarc.tenant_id',true),''));

COMMIT;
