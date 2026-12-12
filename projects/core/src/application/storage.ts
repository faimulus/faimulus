import path from "node:path";
import { FaimulusError } from "../errors";
import { createSqliteRuntimeStorage } from "../persistence/sqlite";
import type { Environment } from "../utils/yaml";
import type { CreateFaimulusApplicationOptions } from "./contracts";
import { FaimulusApplicationError } from "./errors";

export function resolveApplicationStorage(
  options: CreateFaimulusApplicationOptions,
  environment: Environment,
  runDataDir: string,
) {
  const runDatabaseFile =
    options.runDatabaseFile ?? path.join(runDataDir, "runs.sqlite");
  const configDatabaseFile =
    options.configDatabaseFile ?? path.join(runDataDir, "server-config.sqlite");
  const channelSecretKey =
    options.channelSecretKey ?? environment["CHANNEL_SECRET_KEY"];
  if (
    !options.channelStore &&
    options.channelDrivers?.length &&
    !channelSecretKey
  )
    throw new FaimulusError(
      "CHANNEL_PERSISTENCE_NOT_CONFIGURED",
      "Channel persistence requires a channel secret key.",
      "configuration",
    );
  if (options.runStore && !options.checkpointStore)
    throw new FaimulusApplicationError(
      "CHECKPOINT_STORE_NOT_CONFIGURED",
      "A checkpoint store is required when a custom run store is provided.",
      "validation",
    );
  const needsDefaultStorage =
    !options.runStore ||
    !options.scheduleStore ||
    !options.authorizationStore ||
    !options.leaseStore ||
    !options.applicationEventStore ||
    (!options.channelStore && !!channelSecretKey);
  const defaultStorage = needsDefaultStorage
    ? createSqliteRuntimeStorage({
        runDatabaseFile,
        configDatabaseFile,
        channelDatabaseFile:
          options.channelDataFile ??
          environment["CHANNEL_DATA_FILE"] ??
          path.join(runDataDir, "channels.sqlite"),
        channelSecretKey: options.channelStore ? undefined : channelSecretKey,
        apiKeys: options.apiKeys,
      })
    : undefined;
  const runs = options.runStore ?? defaultStorage!.runs;
  const checkpointStore =
    options.checkpointStore ?? defaultStorage!.checkpoints;
  const schedules = options.scheduleStore ?? defaultStorage!.schedules;
  const authorization =
    options.authorizationStore ?? defaultStorage!.authorization;
  const leases = options.leaseStore ?? defaultStorage!.leases;
  const channels = options.channelStore ?? defaultStorage?.channels;
  const applicationEventStore =
    options.applicationEventStore ?? defaultStorage!.applicationEvents;
  return {
    defaultStorage,
    runs,
    checkpointStore,
    schedules,
    authorization,
    leases,
    channels,
    applicationEventStore,
  };
}
