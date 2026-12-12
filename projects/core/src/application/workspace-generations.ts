import path from "node:path";
import { FaimulusError } from "../errors";
import type { WorkspaceDriverCache } from "../drivers/workspace-drivers";
import type { WorkflowCheckpointStore } from "../runners/built-in";
import {
  WorkflowExecutionService,
  type WorkflowExecutionServiceOptions,
} from "../runtime/execution/service";
import type { RuntimeLogger } from "../runtime/logging";
import type { RunStore } from "../runtime/runs/model";
import type { McpOAuthService } from "../runtime/toolsets/mcp/oauth";
import type { WorkflowCatalog } from "../workflow/catalog";
import { loadWorkflow } from "../workflow/loader";
import type { DiscoveredWorkflow } from "../workflow/manifest";
import {
  parseWorkflowReferenceKey,
  workflowReferenceKey,
} from "../workflow/path";
import type { WorkspaceSource } from "../workspace/sources";
import type { CreateFaimulusApplicationOptions } from "./contracts";
import type { WorkspaceConfigurationLoader } from "./workspace-configuration";

type WorkspaceRegistries = ReturnType<
  WorkspaceConfigurationLoader["driverRegistries"]
> & {
  aiModels: Awaited<ReturnType<WorkspaceConfigurationLoader["loadAiModels"]>>;
  memories: Awaited<ReturnType<WorkspaceConfigurationLoader["loadMemories"]>>;
  toolsets: Awaited<ReturnType<WorkspaceConfigurationLoader["loadToolsets"]>>;
};

export interface WorkspaceSnapshot extends WorkspaceRegistries {
  workflows: readonly DiscoveredWorkflow[];
  references: Set<string>;
  execution: WorkflowExecutionService;
  mcpOAuth: McpOAuthService | undefined;
}

type RetainedWorkflow = {
  workflow?: Pick<DiscoveredWorkflow, "flowPath" | "workflow">;
  fallbackPath?: { flowPath: string; workflowRoot: string };
  execution: WorkflowExecutionService;
  pendingEnqueues: number;
  enqueueRevision: number;
};

/** Keeps the execution catalogs for each workflow generation until its last run settles. */
export class WorkspaceGenerations {
  private readonly retiredSnapshots = new Set<WorkspaceSnapshot>();
  private readonly workflowsByReference = new Map<string, RetainedWorkflow>();
  private readonly continuationExecutions = new Map<
    string,
    WorkflowExecutionService
  >();
  private retirement: Promise<void> | undefined;
  private retirementRequested = false;
  private stoppingRetirement = false;

  constructor(
    private readonly executionOptions: Omit<
      WorkflowExecutionServiceOptions,
      | "aiProviderRegistry"
      | "aiModelRegistryStore"
      | "toolsetRegistryStore"
      | "memoryCatalog"
      | "workflowCatalog"
      | "mcpOAuth"
    >,
    private readonly options: {
      runtimeId: string;
      workspaceSources: readonly WorkspaceSource[];
      runs: RunStore;
      checkpointStore: WorkflowCheckpointStore;
      driverCache: WorkspaceDriverCache;
      logger: RuntimeLogger;
      application: Pick<
        CreateFaimulusApplicationOptions,
        "aiModelRegistryStore" | "memoryRegistryStore" | "toolsetRegistryStore"
      >;
    },
    private readonly current: () => WorkspaceSnapshot,
    private readonly isReloading: () => boolean,
  ) {}

  create(
    workflows: readonly DiscoveredWorkflow[],
    {
      drivers,
      providers,
      memoryDrivers,
      aiModels,
      memories,
      toolsets,
    }: WorkspaceRegistries,
    workflowCatalog: WorkflowCatalog,
    mcpOAuth: McpOAuthService | undefined,
  ): WorkspaceSnapshot {
    return {
      workflows,
      references: new Set<string>(),
      drivers,
      providers,
      memoryDrivers,
      aiModels,
      memories,
      toolsets,
      mcpOAuth,
      execution: new WorkflowExecutionService(
        {
          ...this.executionOptions,
          aiProviderRegistry: providers,
          aiModelRegistryStore: aiModels,
          toolsetRegistryStore: toolsets,
          memoryCatalog: memories.catalog(),
          workflowCatalog,
          mcpOAuth,
        },
        this.continuationExecutions,
        () => this.scheduleRetirement(),
      ),
    };
  }

  retainReplacement(
    current: WorkspaceSnapshot,
    candidate: WorkspaceSnapshot,
  ): void {
    this.retiredSnapshots.add(current);
    this.retain(candidate);
  }

  retain({ workflows, execution, references }: WorkspaceSnapshot): void {
    for (const workflow of workflows) {
      const reference = workflowReferenceKey(workflow);
      references.add(reference);
      this.workflowsByReference.set(reference, {
        workflow,
        execution,
        pendingEnqueues: 0,
        enqueueRevision: 0,
      });
    }
  }

  executionFor(reference: string): WorkflowExecutionService {
    return this.lookup(reference, true).execution;
  }

  async workflowFor(
    reference: string,
  ): Promise<Pick<DiscoveredWorkflow, "flowPath" | "workflow">> {
    const retained = this.lookup(reference, true);
    if (retained.workflow) return retained.workflow;
    const { flowPath, workflowRoot } = retained.fallbackPath!;
    return (retained.workflow = {
      flowPath,
      workflow: await loadWorkflow(flowPath, { rootDir: workflowRoot }),
    });
  }

  pinEnqueue(reference: string): () => void {
    const retained = this.lookup(reference);
    retained.pendingEnqueues++;
    retained.enqueueRevision++;
    return () => {
      retained.pendingEnqueues--;
      this.scheduleRetirement();
    };
  }

  waitForRetirement(): Promise<void> | undefined {
    return this.retirement;
  }

  // A queued or suspended run may return long after its generation stops being
  // current. Keep its catalogs alongside the already-retained workflow.
  private lookup(reference: string, recover = false): RetainedWorkflow {
    const retained = this.workflowsByReference.get(reference);
    if (retained) return retained;
    // Process restarts can recover from the original source, not a new
    // override. Never substitute a newer generation for one retired here.
    const snapshotId = reference.split("?snapshot=", 2)[1];
    if (
      recover &&
      snapshotId &&
      !snapshotId.startsWith(`${this.options.runtimeId}.`)
    ) {
      const parsed = parseWorkflowReferenceKey(reference);
      const source = this.options.workspaceSources.find(
        (item) => item.id === parsed?.sourceId,
      );
      if (parsed && source) {
        const { execution, workflows, references } = this.current();
        const workflowRoot = path.join(source.path, "workflows");
        const fallback: RetainedWorkflow = {
          execution,
          workflow: workflows.find(
            (item) =>
              item.origin.sourceId === parsed.sourceId &&
              item.manifest.id === parsed.workflowId &&
              item.sourceRelativeFlowPath === parsed.sourceRelativeFlowPath,
          ),
          fallbackPath: {
            workflowRoot,
            flowPath: path.resolve(workflowRoot, parsed.sourceRelativeFlowPath),
          },
          pendingEnqueues: 0,
          enqueueRevision: 0,
        };
        references.add(reference);
        this.workflowsByReference.set(reference, fallback);
        return fallback;
      }
    }
    throw new FaimulusError(
      "WORKFLOW_GENERATION_UNAVAILABLE",
      "The workflow generation used by this run is no longer available.",
      "configuration",
    );
  }

  private ownedRegistries({
    aiModels,
    memories,
    toolsets,
  }: WorkspaceRegistries) {
    return [
      ...(!this.options.application.aiModelRegistryStore ? [aiModels] : []),
      ...(!this.options.application.memoryRegistryStore ? [memories] : []),
      ...(!this.options.application.toolsetRegistryStore ? [toolsets] : []),
    ];
  }

  private async retireUnusedSnapshots() {
    for (const snapshot of this.retiredSnapshots) {
      const { execution } = snapshot;
      const { active, revision } = execution.activity;
      if (active) continue;
      const references = [...snapshot.references];
      const retained = references.map((reference) =>
        this.workflowsByReference.get(reference)!,
      );
      if (retained.some(({ pendingEnqueues }) => pendingEnqueues)) continue;
      const enqueueRevisions = retained.map(
        ({ enqueueRevision }) => enqueueRevision,
      );
      const activeRuns = await Promise.all(
        references.map((reference) =>
          this.options.runs.findActiveByWorkflowReference(reference),
        ),
      );
      if (activeRuns.some((items) => items.length)) continue;

      for (const [id, pinned] of this.continuationExecutions)
        if (
          pinned === execution &&
          !(await this.options.checkpointStore.getWorkflow(id))
        ) {
          if (this.continuationExecutions.get(id) === execution)
            this.continuationExecutions.delete(id);
        }
      if ([...this.continuationExecutions.values()].includes(execution))
        continue;
      // An enqueue can become durable while the store query is in flight.
      if (
        execution.activity.revision !== revision ||
        retained.some(
          (entry, index) => entry.enqueueRevision !== enqueueRevisions[index],
        )
      )
        continue;

      this.retiredSnapshots.delete(snapshot);
      for (const reference of references)
        this.workflowsByReference.delete(reference);
      const stillUsed = new Set(
        [this.current(), ...this.retiredSnapshots].flatMap((candidate) =>
          this.ownedRegistries(candidate),
        ),
      );
      for (const registry of this.ownedRegistries(snapshot)) {
        if (stillUsed.has(registry)) continue;
        try {
          await registry.close();
        } catch (error) {
          this.options.logger.error(
            { err: error },
            "retired workspace registry failed to close",
          );
        }
      }
    }
  }

  scheduleRetirement(afterReload = false) {
    if (
      this.stoppingRetirement ||
      (!afterReload && !this.retiredSnapshots.size)
    )
      return;
    this.retirementRequested = true;
    this.retirement ??= Promise.resolve().then(async () => {
      try {
        while (this.retirementRequested && !this.stoppingRetirement) {
          this.retirementRequested = false;
          await this.retireUnusedSnapshots();
          if (!this.isReloading())
            await this.options.driverCache.prune(
              [this.current(), ...this.retiredSnapshots].map(
                ({ drivers }) => drivers,
              ),
            );
        }
      } catch (error) {
        this.options.logger.error(
          { err: error },
          "workspace generation retirement failed",
        );
      } finally {
        this.retirement = undefined;
        if (this.retirementRequested) this.scheduleRetirement(true);
      }
    });
  }

  async close(): Promise<void> {
    this.stoppingRetirement = true;
    await this.retirement;
    const registries = new Set(
      [this.current(), ...this.retiredSnapshots].flatMap((candidate) =>
        this.ownedRegistries(candidate),
      ),
    );
    this.retiredSnapshots.clear();
    this.workflowsByReference.clear();
    this.continuationExecutions.clear();
    const results = await Promise.allSettled(
      [...registries].map(async (registry) => registry.close()),
    );
    const failures = results.flatMap((result) =>
      result.status === "rejected" ? [result.reason] : [],
    );
    if (failures.length)
      throw new AggregateError(failures, "Workspace registry shutdown failed");
  }
}
