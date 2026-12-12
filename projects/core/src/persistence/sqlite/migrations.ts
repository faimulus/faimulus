import type { DatabaseSync } from "node:sqlite";

export function migrateRunDatabase(database: DatabaseSync): void {
  database.exec(`
    CREATE TABLE IF NOT EXISTS async_runs (
      id TEXT PRIMARY KEY, flow_path TEXT NOT NULL, input_json TEXT NOT NULL, status TEXT NOT NULL,
      request_id TEXT NOT NULL, created_at TEXT NOT NULL, updated_at TEXT NOT NULL,
      started_at TEXT, finished_at TEXT, result_json TEXT, error_json TEXT, continuation_id TEXT,
      callback_url TEXT, callback_status TEXT, callback_attempts INTEGER NOT NULL DEFAULT 0,
      callback_next_attempt_at TEXT, callback_last_error TEXT,
      debug INTEGER NOT NULL DEFAULT 0, pause_state_json TEXT,
      schedule_id TEXT, scheduled_for TEXT, source_key TEXT,
      integration_id TEXT, channel_instance_id TEXT, message_id TEXT,
      interaction_request_json TEXT NOT NULL DEFAULT '{"private":false,"broadcasted":false}',
      permissions_json TEXT NOT NULL DEFAULT '[]',
      authorization_json TEXT, session_id TEXT, channel_account_binding_json TEXT
    );
    CREATE INDEX IF NOT EXISTS async_runs_queue ON async_runs(status, created_at);
    CREATE INDEX IF NOT EXISTS async_runs_callbacks ON async_runs(callback_status, callback_next_attempt_at);
    CREATE INDEX IF NOT EXISTS async_runs_flow_status_created ON async_runs(flow_path, status, created_at);
    CREATE TABLE IF NOT EXISTS workflow_checkpoints (
      id TEXT PRIMARY KEY, checkpoint_json TEXT NOT NULL, created_at TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS run_events (
      run_id TEXT NOT NULL REFERENCES async_runs(id) ON DELETE CASCADE, sequence INTEGER NOT NULL,
      type TEXT NOT NULL, timestamp TEXT NOT NULL, payload_json TEXT NOT NULL,
      PRIMARY KEY (run_id, sequence)
    );
    CREATE TABLE IF NOT EXISTS interaction_requests (
      id TEXT PRIMARY KEY,
      run_id TEXT NOT NULL REFERENCES async_runs(id) ON DELETE CASCADE,
      private INTEGER NOT NULL,
      broadcasted INTEGER NOT NULL,
      state TEXT NOT NULL DEFAULT 'pending',
      delivery_status TEXT,
      delivery_attempts INTEGER NOT NULL DEFAULT 0,
      delivery_next_attempt_at TEXT,
      delivery_last_error TEXT,
      created_at TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS interaction_requests_delivery
      ON interaction_requests(delivery_status, delivery_next_attempt_at);
  `);
  const columns = database.prepare("PRAGMA table_info(async_runs)").all();
  if (!columns.some(({ name }) => name === "owner"))
    database.exec("ALTER TABLE async_runs ADD COLUMN owner TEXT");
  database.exec(
    "CREATE INDEX IF NOT EXISTS async_runs_owner_history ON async_runs(owner, flow_path, created_at, id)",
  );
  if (!columns.some(({ name }) => name === "channel_account_binding_json"))
    database.exec(
      "ALTER TABLE async_runs ADD COLUMN channel_account_binding_json TEXT",
    );
  database.exec(
    "CREATE INDEX IF NOT EXISTS async_runs_session ON async_runs(session_id, created_at)",
  );
  database.exec(
    "CREATE INDEX IF NOT EXISTS async_runs_schedule_status ON async_runs(schedule_id, status)",
  );
  database.exec(
    "CREATE UNIQUE INDEX IF NOT EXISTS async_runs_source_key ON async_runs(source_key) WHERE source_key IS NOT NULL",
  );
}

export function migrateScheduleDatabase(database: DatabaseSync): void {
  database.exec(`
    CREATE TABLE IF NOT EXISTS schedules (
      id TEXT PRIMARY KEY, workflow_id TEXT NOT NULL, input_json TEXT NOT NULL,
      timing_json TEXT NOT NULL, enabled INTEGER NOT NULL, next_run_at TEXT,
      last_triggered_at TEXT, last_run_id TEXT, skipped_occurrences INTEGER NOT NULL DEFAULT 0,
      error TEXT, created_at TEXT NOT NULL, updated_at TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS schedules_due ON schedules(enabled, next_run_at);
  `);
  const columns = database
    .prepare("PRAGMA table_info(schedules)")
    .all() as Array<{ name: string }>;
  if (!columns.some(({ name }) => name === "owner"))
    database.exec("ALTER TABLE schedules ADD COLUMN owner TEXT");
  if (!columns.some(({ name }) => name === "authorization_json"))
    database.exec("ALTER TABLE schedules ADD COLUMN authorization_json TEXT");
  if (!columns.some(({ name }) => name === "interaction_request_json"))
    database.exec(
      `ALTER TABLE schedules ADD COLUMN interaction_request_json
       TEXT NOT NULL DEFAULT '{"private":false,"broadcasted":true}'`,
    );
}

export function migrateAuthorizationDatabase(database: DatabaseSync): void {
  database.exec(`
    CREATE TABLE IF NOT EXISTS principal_grants (
      principal_id TEXT NOT NULL,
      capability_id TEXT NOT NULL,
      tool TEXT NOT NULL,
      arguments_json TEXT,
      PRIMARY KEY (principal_id, capability_id, tool)
    );
  `);
}

export function migrateLeaseDatabase(database: DatabaseSync): void {
  database.exec(`
    CREATE TABLE IF NOT EXISTS runtime_leases (
      resource_type TEXT NOT NULL,
      resource_id TEXT NOT NULL,
      owner_id TEXT NOT NULL,
      expires_at TEXT NOT NULL,
      renewed_at TEXT NOT NULL,
      PRIMARY KEY (resource_type, resource_id)
    );
  `);
}

export function migrateChannelDatabase(database: DatabaseSync): void {
  database.exec(`
    CREATE TABLE IF NOT EXISTS channel_instances (
      id TEXT PRIMARY KEY,
      driver_type TEXT NOT NULL,
      enabled INTEGER NOT NULL,
      config_json TEXT NOT NULL,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS channel_permission_profiles (
      instance_id TEXT NOT NULL REFERENCES channel_instances(id) ON DELETE CASCADE,
      workflow_id TEXT NOT NULL,
      permission_ids_json TEXT NOT NULL,
      PRIMARY KEY (instance_id, workflow_id)
    );
    CREATE TABLE IF NOT EXISTS channel_tool_consent_profiles (
      instance_id TEXT NOT NULL REFERENCES channel_instances(id) ON DELETE CASCADE,
      workflow_id TEXT NOT NULL,
      allow_without_consent_json TEXT NOT NULL,
      PRIMARY KEY (instance_id, workflow_id)
    );
    CREATE TABLE IF NOT EXISTS channel_shared_permission_sets (
      id TEXT PRIMARY KEY,
      name TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS channel_shared_permission_items (
      id TEXT PRIMARY KEY,
      set_id TEXT NOT NULL REFERENCES channel_shared_permission_sets(id) ON DELETE CASCADE,
      tool TEXT NOT NULL,
      UNIQUE (set_id, tool)
    );
    CREATE TABLE IF NOT EXISTS channel_shared_permission_attachments (
      id TEXT PRIMARY KEY,
      set_id TEXT NOT NULL REFERENCES channel_shared_permission_sets(id) ON DELETE CASCADE,
      workflow_id TEXT NOT NULL,
      UNIQUE (set_id, workflow_id)
    );
    CREATE INDEX IF NOT EXISTS channel_shared_permission_workflow
      ON channel_shared_permission_attachments(workflow_id);
    CREATE TABLE IF NOT EXISTS channel_shared_permission_selections (
      instance_id TEXT NOT NULL REFERENCES channel_instances(id) ON DELETE CASCADE,
      attachment_id TEXT NOT NULL REFERENCES channel_shared_permission_attachments(id) ON DELETE CASCADE,
      item_id TEXT NOT NULL REFERENCES channel_shared_permission_items(id) ON DELETE CASCADE,
      PRIMARY KEY (instance_id, attachment_id, item_id)
    );
    CREATE INDEX IF NOT EXISTS channel_shared_permission_selection_attachment
      ON channel_shared_permission_selections(attachment_id);
    CREATE INDEX IF NOT EXISTS channel_shared_permission_selection_item
      ON channel_shared_permission_selections(item_id);
    CREATE TABLE IF NOT EXISTS channel_shared_set_assignments (
      instance_id TEXT NOT NULL REFERENCES channel_instances(id) ON DELETE CASCADE,
      set_id TEXT NOT NULL REFERENCES channel_shared_permission_sets(id) ON DELETE CASCADE,
      PRIMARY KEY (instance_id, set_id)
    );
    CREATE UNIQUE INDEX IF NOT EXISTS channel_shared_item_set_id
      ON channel_shared_permission_items(set_id, id);
    CREATE TABLE IF NOT EXISTS channel_shared_set_approvals (
      instance_id TEXT NOT NULL,
      set_id TEXT NOT NULL,
      item_id TEXT NOT NULL,
      PRIMARY KEY (instance_id, set_id, item_id),
      FOREIGN KEY (instance_id, set_id)
        REFERENCES channel_shared_set_assignments(instance_id, set_id) ON DELETE CASCADE,
      FOREIGN KEY (set_id, item_id)
        REFERENCES channel_shared_permission_items(set_id, id) ON DELETE CASCADE
    );
    CREATE TABLE IF NOT EXISTS channel_values (
      instance_id TEXT NOT NULL REFERENCES channel_instances(id) ON DELETE CASCADE,
      key TEXT NOT NULL,
      value_json TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      PRIMARY KEY (instance_id, key)
    );
    CREATE TABLE IF NOT EXISTS channel_secrets (
      instance_id TEXT NOT NULL REFERENCES channel_instances(id) ON DELETE CASCADE,
      key TEXT NOT NULL,
      encrypted_value TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      PRIMARY KEY (instance_id, key)
    );
    CREATE TABLE IF NOT EXISTS channel_completions (
      instance_id TEXT NOT NULL REFERENCES channel_instances(id) ON DELETE CASCADE,
      run_id TEXT NOT NULL,
      completed_at TEXT NOT NULL,
      PRIMARY KEY (instance_id, run_id)
    );
    CREATE TABLE IF NOT EXISTS channel_outbound_requests (
      instance_id TEXT NOT NULL REFERENCES channel_instances(id) ON DELETE CASCADE,
      request_id TEXT NOT NULL,
      receipt_json TEXT NOT NULL,
      created_at TEXT NOT NULL,
      PRIMARY KEY (instance_id, request_id)
    );
    CREATE TABLE IF NOT EXISTS channel_events (
      instance_id TEXT NOT NULL REFERENCES channel_instances(id) ON DELETE CASCADE,
      event_id TEXT NOT NULL,
      handled_at TEXT NOT NULL,
      PRIMARY KEY (instance_id, event_id)
    );
    CREATE TABLE IF NOT EXISTS whatsapp_pairings (
      instance_id TEXT NOT NULL REFERENCES channel_instances(id) ON DELETE CASCADE,
      principal_id TEXT NOT NULL,
      code_hash TEXT NOT NULL UNIQUE,
      expires_at INTEGER NOT NULL,
      PRIMARY KEY (instance_id, principal_id)
    );
    CREATE TABLE IF NOT EXISTS whatsapp_account_links (
      id TEXT PRIMARY KEY,
      instance_id TEXT NOT NULL REFERENCES channel_instances(id) ON DELETE CASCADE,
      principal_id TEXT NOT NULL,
      sender_key TEXT NOT NULL,
      tools_json TEXT NOT NULL DEFAULT '[]',
      UNIQUE (instance_id, sender_key),
      UNIQUE (instance_id, principal_id)
    );
  `);
}

export function migrateApplicationEventDatabase(database: DatabaseSync): void {
  database.exec(`
    CREATE TABLE IF NOT EXISTS application_events (
      sequence INTEGER PRIMARY KEY AUTOINCREMENT, type TEXT NOT NULL,
      timestamp TEXT NOT NULL, payload_json TEXT NOT NULL
    );
  `);
}
