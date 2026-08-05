import type { RuntimeStorage } from "../../runtime/storage";
import {
  SqliteAuthorizationStore,
  type ConfiguredApiKey,
} from "../../runtime/authorization/store";
import { SqliteChannelStore } from "../../runtime/channels/store";
import { SqliteApplicationEventStore } from "../../runtime/events/application";
import { SqliteRuntimeLeaseStore } from "../../runtime/leases";
import { SqliteRunStore } from "../../runtime/runs/sqlite/run-store";
import { SqliteScheduleStore } from "../../runtime/schedule/store";
import { createSqliteConnection, type SqliteConnection } from "./database";

export interface SqliteRuntimeStorageOptions {
  runDatabaseFile: string;
  configDatabaseFile: string;
  channelDatabaseFile?: string;
  channelSecretKey?: string;
  apiKeys?: readonly ConfiguredApiKey[];
}

/** Creates runtime stores with one owned connection per SQLite database. */
export function createSqliteRuntimeStorage(
  options: SqliteRuntimeStorageOptions,
): RuntimeStorage {
  if (options.channelSecretKey && !options.channelDatabaseFile)
    throw new Error(
      "channelDatabaseFile is required when channel storage is enabled",
    );
  const connections: SqliteConnection[] = [];
  try {
    const runConnection = createSqliteConnection(options.runDatabaseFile);
    connections.push(runConnection);
    const configConnection = createSqliteConnection(options.configDatabaseFile);
    connections.push(configConnection);
    const channelConnection = options.channelSecretKey
      ? createSqliteConnection(options.channelDatabaseFile!)
      : undefined;
    if (channelConnection) connections.push(channelConnection);

    const runs = new SqliteRunStore(runConnection.database);
    const storage: RuntimeStorage = {
      runs,
      checkpoints: runs,
      schedules: new SqliteScheduleStore(runConnection.database),
      authorization: new SqliteAuthorizationStore(
        configConnection.database,
        options.apiKeys ?? [],
      ),
      channels:
        channelConnection && options.channelSecretKey
          ? new SqliteChannelStore(
              channelConnection.database,
              options.channelSecretKey,
            )
          : undefined,
      leases: new SqliteRuntimeLeaseStore(configConnection.database),
      applicationEvents: new SqliteApplicationEventStore(
        runConnection.database,
      ),
      close: () => {
        for (const connection of [...connections].reverse()) connection.close();
      },
    };
    return storage;
  } catch (error) {
    for (const connection of [...connections].reverse()) connection.close();
    throw error;
  }
}
