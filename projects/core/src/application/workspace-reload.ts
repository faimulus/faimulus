import { randomUUID } from "node:crypto";
import type { LoadedWorkspaceDrivers } from "../drivers/workspace-drivers";
import { FaimulusError } from "../errors";
import {
  ChannelDriverReloadError,
  type ChannelRuntime,
} from "../runtime/channels/runtime";
import type { LocalFaimulusClient } from "../runtime/channels/faimulus-client";
import type { WorkflowLaunchService } from "../runtime/execution/launch-service";
import type { RuntimeLogger } from "../runtime/logging";
import type { ScheduleService } from "../runtime/schedule/service";
import {
  createWorkflowCatalog,
  discoverWorkspaceWorkflows,
} from "../workflow/manifest";
import { WorkspaceMemoryRegistryStore } from "../workspace/memory/store";
import { WorkspaceReloadCoordinator } from "../workspace/reload";
import type { WorkspaceSource } from "../workspace/sources";
import type {
  CreateFaimulusApplicationOptions,
  WorkspaceDiscoveryIssue,
} from "./contracts";
import {
  assertValidDrivers,
  type WorkspaceConfigurationLoader,
} from "./workspace-configuration";
import type {
  WorkspaceGenerations,
  WorkspaceSnapshot,
} from "./workspace-generations";
import type { ChannelDriverDefinition } from "@faimulus/driver-sdk";

export function createApplicationReloadCoordinator({
  initialSnapshot,
  workspaceSources,
  runtimeId,
  configurationLoader,
  generations,
  channelCatalog,
  channelRuntime,
  channelClient,
  launches,
  scheduler,
  discoveryIssues,
  options,
  logger,
}: {
  initialSnapshot: WorkspaceSnapshot;
  workspaceSources: readonly WorkspaceSource[];
  runtimeId: string;
  configurationLoader: WorkspaceConfigurationLoader;
  generations: WorkspaceGenerations;
  channelCatalog: (
    drivers: LoadedWorkspaceDrivers,
  ) => readonly ChannelDriverDefinition[];
  channelRuntime: ChannelRuntime | undefined;
  channelClient: LocalFaimulusClient | undefined;
  launches: WorkflowLaunchService;
  scheduler: ScheduleService;
  discoveryIssues: WorkspaceDiscoveryIssue[];
  options: Pick<
    CreateFaimulusApplicationOptions,
    "beforeWorkflowsReloaded" | "onWorkflowsReloaded"
  >;
  logger: RuntimeLogger;
}): WorkspaceReloadCoordinator<WorkspaceSnapshot, "workspace"> {
  const {
    loadDrivers,
    driverRegistries,
    loadAiModels,
    loadMemories,
    loadToolsets,
    prepareMcpOAuth,
  } = configurationLoader;
  const reloadCoordinator = new WorkspaceReloadCoordinator<
    WorkspaceSnapshot,
    "workspace"
  >(
    initialSnapshot,
    async (scope, current) => {
      // Do not reopen an install or compiled package being removed by retirement.
      await generations.waitForRetirement();
      const { workflows, catalog } = await prepareReloadSection(
        "workflows",
        async () => {
          const discovered = await discoverWorkspaceWorkflows(
            workspaceSources,
            {
              strict: true,
            },
          );
          const runtimeSnapshotId = `${runtimeId}.${randomUUID()}`;
          const workflows = discovered.map((workflow) => ({
            ...workflow,
            runtimeSnapshotId,
          }));
          return { workflows, catalog: createWorkflowCatalog(workflows) };
        },
      );
      if (scope !== "workspace")
        return generations.create(
          workflows,
          current,
          catalog,
          current.mcpOAuth,
        );

      const nextDrivers = await prepareReloadSection("drivers", async () => {
        const loaded = await loadDrivers();
        assertValidDrivers(loaded);
        if (channelRuntime) channelCatalog(loaded);
        return driverRegistries(loaded);
      });
      const registries = {
        ...nextDrivers,
        aiModels: await prepareReloadSection("ai-models", () =>
          loadAiModels(nextDrivers.providers),
        ),
        memories: await prepareReloadSection("memories", () =>
          loadMemories(
            nextDrivers.memoryDrivers,
            current.memories instanceof WorkspaceMemoryRegistryStore
              ? current.memories
              : undefined,
          ),
        ),
        toolsets: await prepareReloadSection("toolsets", loadToolsets),
      };
      const mcpOAuth = await prepareReloadSection("mcp-credentials", () =>
        prepareMcpOAuth(registries.toolsets, current.mcpOAuth),
      );
      return generations.create(workflows, registries, catalog, mcpOAuth);
    },
    (candidate) => {
      const current = reloadCoordinator.snapshot;
      try {
        options.beforeWorkflowsReloaded?.(candidate.workflows);
      } catch (cause) {
        throw workspaceReloadError("authorization", cause);
      }
      generations.retainReplacement(current, candidate);
      launches.replaceWorkflows(candidate.workflows);
      scheduler.replaceWorkflows(candidate.workflows);
      for (let index = discoveryIssues.length - 1; index >= 0; index--) {
        const entry = discoveryIssues[index];
        if (entry.kind === "workflow" || candidate.drivers !== current.drivers)
          discoveryIssues.splice(index, 1);
      }
    },
    (candidate) => {
      generations.scheduleRetirement();
      try {
        options.onWorkflowsReloaded?.(candidate.workflows);
      } catch (error) {
        logger.error({ err: error }, "workspace reload observer failed");
      }
    },
    async (candidate, publish) => {
      const current = reloadCoordinator.snapshot;
      try {
        if (channelRuntime && candidate.drivers !== current.drivers)
          await channelRuntime.reloadDrivers(
            channelCatalog(candidate.drivers),
            publish,
            () => channelClient!.workflows(candidate.workflows),
          );
        else publish();
      } catch (cause) {
        if (candidate.mcpOAuth !== current.mcpOAuth)
          candidate.mcpOAuth?.close();
        if (
          cause instanceof FaimulusError &&
          cause.code === "WORKSPACE_RELOAD_FAILED"
        )
          throw cause;
        throw workspaceReloadError("channels", cause);
      }
    },
  );
  return reloadCoordinator;
}

async function prepareReloadSection<T>(
  section: Parameters<typeof workspaceReloadError>[0],
  prepare: () => Promise<T>,
): Promise<T> {
  try {
    return await prepare();
  } catch (cause) {
    throw workspaceReloadError(section, cause);
  }
}

function workspaceReloadError(
  section:
    | "workflows"
    | "drivers"
    | "channels"
    | "ai-models"
    | "memories"
    | "toolsets"
    | "mcp-credentials"
    | "authorization",
  cause: unknown,
): FaimulusError {
  return new FaimulusError(
    "WORKSPACE_RELOAD_FAILED",
    "Workspace reload failed; the active configuration was not changed.",
    "configuration",
    {
      cause,
      details:
        cause instanceof ChannelDriverReloadError
          ? { section, ...cause.details }
          : { section },
    },
  );
}
