import path from "node:path";
import { randomUUID } from "node:crypto";
import { FaimulusError } from "../errors";
import type {
  LoadedWorkspaceDrivers,
  WorkspaceDriverIssue,
} from "../drivers/workspace-drivers";
import { LocalFaimulusClient } from "../runtime/channels/faimulus-client";
import { ChannelRuntime } from "../runtime/channels/runtime";
import type { ChannelAccountLinks } from "../runtime/channels/account-links";
import type { ChannelStore } from "../runtime/channels/store";
import type { RuntimeLeaseStore } from "../runtime/leases";
import type { RuntimeLogger } from "../runtime/logging";
import type { RunStore } from "../runtime/runs/model";
import type { AsyncRunService } from "../runtime/runs/service";
import type { Environment } from "../utils/yaml";
import type { WorkspaceSource } from "../workspace/sources";
import type {
  CreateFaimulusApplicationOptions,
  WorkspaceDiscoveryIssue,
} from "./contracts";
import type { WorkspaceSnapshot } from "./workspace-generations";

export function configureApplicationChannels({
  channelAccountLinks,
  options,
  environment,
  runDataDir,
  workspaceSources,
  discoveryMode,
  discoveryIssues,
  drivers,
  channels,
  runs,
  leases,
  asyncRuns,
  logger,
  current,
}: {
  channelAccountLinks?: ChannelAccountLinks;
  options: CreateFaimulusApplicationOptions;
  environment: Environment;
  runDataDir: string;
  workspaceSources: readonly WorkspaceSource[];
  discoveryMode: "strict" | "degraded";
  discoveryIssues: WorkspaceDiscoveryIssue[];
  drivers: LoadedWorkspaceDrivers;
  channels: ChannelStore | undefined;
  runs: RunStore;
  leases: RuntimeLeaseStore;
  asyncRuns: AsyncRunService;
  logger: RuntimeLogger;
  current: () => WorkspaceSnapshot;
}) {
  const channelId =
    options.channelId ?? environment["CHANNEL_ID"] ?? "channel-host";
  const channelDataDir = path.resolve(
    options.channelDataDir ??
      environment["CHANNEL_DATA_DIR"] ??
      path.join(runDataDir, "channels"),
  );
  const channelCatalog = (
    loaded: LoadedWorkspaceDrivers,
    onDuplicate?: (issue: WorkspaceDriverIssue) => void,
  ) => {
    const channelDrivers = [...(options.channelDrivers ?? [])];
    const channelTypes = new Set(channelDrivers.map((driver) => driver.type));
    for (const driver of loaded.channels) {
      if (channelTypes.has(driver.type)) {
        const issue: WorkspaceDriverIssue = {
          sourceId: driver.origin.sourceId,
          kind: "channel",
          driverName: driver.type,
          type: driver.type,
          manifestPath: path.join(
            workspaceSources.find(
              (source) => source.id === driver.origin.sourceId,
            )!.path,
            "drivers",
            "channel",
            driver.type,
            "manifest.yaml",
          ),
          stage: "registration",
          cause: "Duplicate channel driver type",
        };
        if (!onDuplicate)
          throw new FaimulusError(
            "WORKSPACE_DRIVER_REGISTRATION_FAILED",
            `Channel driver '${driver.type}' is registered more than once.`,
            "configuration",
          );
        onDuplicate(issue);
        continue;
      }
      channelTypes.add(driver.type);
      channelDrivers.push(driver);
    }
    return channelDrivers;
  };
  if (!channels) return { channelId, channelCatalog };

  const channelDrivers = channelCatalog(
    drivers,
    discoveryMode === "degraded"
      ? (issue) => {
          discoveryIssues.push({ kind: "driver", issue });
          options.onDriverIssue?.(issue);
        }
      : undefined,
  );
  const channelClient = new LocalFaimulusClient({
    channelId,
    logger,
    isolateResources: options.isolateResources,
    workflows: () => current().workflows,
    asyncRuns,
    runStore: runs,
    channelStore: channels,
    accountLinks: channelAccountLinks,
    registeredTool: (toolsetName, toolName) =>
      current().execution.hasRegisteredTool(toolsetName, toolName),
  });
  const channelRuntime = new ChannelRuntime(
    channelDrivers,
    channels,
    channelClient,
    channelDataDir,
    logger,
    {
      store: leases,
      ownerId: `application-${process.pid}-${randomUUID()}`,
    },
    channelAccountLinks,
  );
  asyncRuns.onSettled(async (run) => {
    if (!channelClient.owns(run)) return;
    if (
      run.status === "success" ||
      run.status === "failure" ||
      run.status === "cancelled"
    ) {
      await channelRuntime.complete(await channelClient.completionPayload(run));
    } else if (run.status === "suspended") {
      const request = await channelClient.interactionRequestPayload(run);
      if (request) await channelRuntime.interactionRequest(request);
    }
  });
  return { channelId, channelCatalog, channelRuntime, channelClient };
}
