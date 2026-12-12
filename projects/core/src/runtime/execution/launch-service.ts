import type { LaunchAuthorization } from "../../permissions/contracts";
import { resolveRunPermissions } from "../../permissions/run-permissions";
import type { DiscoveredWorkflow } from "../../workflow/manifest";
import type { InteractionRequestSettings } from "../../workflow/contracts";
import { FaimulusError, normalizeError } from "../../errors";
import { workflowReferenceKey } from "../../workflow/path";
import type { AsyncRunService } from "../runs/service";
import { DEFAULT_INTERACTION_REQUEST_SETTINGS } from "../runs/interaction-settings";
import type { RuntimeLogger } from "../logging";
import { logWorkflowFinish, logWorkflowStart } from "./logging";
import type { WorkflowExecutionService } from "./service";

export interface WorkflowExecuteOptions {
  authorization?: LaunchAuthorization;
  permissionIds?: readonly string[];
  sessionId?: string;
  logger?: RuntimeLogger;
  mapExecutionError?: (error: unknown) => FaimulusError;
}

export interface WorkflowEnqueueOptions {
  requestId: string;
  callbackUrl?: string;
  debug?: boolean;
  authorization?: LaunchAuthorization;
  permissionIds?: readonly string[];
  sessionId?: string;
  interactionRequest: InteractionRequestSettings;
  scheduleId?: string;
  scheduledFor?: string;
  sourceKey?: string;
  integrationId?: string;
  channelInstanceId?: string;
  messageId?: string;
}

/** Transport-neutral workflow lookup, execution, and enqueue coordination. */
export class WorkflowLaunchService {
  private registry: ReadonlyMap<string, DiscoveredWorkflow>;

  constructor(
    workflows: readonly DiscoveredWorkflow[],
    private readonly execution:
      WorkflowExecutionService | (() => WorkflowExecutionService),
    private readonly asyncRuns: AsyncRunService,
    private readonly logger: RuntimeLogger,
  ) {
    this.registry = new Map(
      workflows.map((workflow) => [workflow.manifest.id, workflow]),
    );
  }

  get workflows(): readonly DiscoveredWorkflow[] {
    return [...this.registry.values()];
  }

  /** Replaces the set used for new launches. */
  replaceWorkflows(workflows: readonly DiscoveredWorkflow[]): void {
    this.registry = new Map(
      workflows.map((workflow) => [workflow.manifest.id, workflow]),
    );
  }

  find(workflowId: string): DiscoveredWorkflow | undefined {
    return this.registry.get(workflowId);
  }

  get(workflowId: string): DiscoveredWorkflow {
    const workflow = this.find(workflowId);
    if (!workflow)
      throw new FaimulusError(
        "WORKFLOW_NOT_FOUND",
        `Workflow '${workflowId}' was not found.`,
        "not-found",
      );
    return workflow;
  }

  async execute(
    workflowId: string,
    input: unknown,
    options: WorkflowExecuteOptions = {},
  ) {
    const workflow = this.get(workflowId);
    const permissions = resolveRunPermissions(
      workflow.manifest.permissions?.tools ?? [],
      options.permissionIds,
    );
    const log = options.logger ?? this.logger;
    logWorkflowStart(log, workflow.flowPath, workflow.workflow);
    try {
      const execution =
        typeof this.execution === "function"
          ? this.execution()
          : this.execution;
      const result = await execution.run(
        workflow.workflow,
        input,
        log,
        permissions,
        options.authorization,
        false,
        undefined,
        options.sessionId,
      );
      logWorkflowFinish(log, workflow.flowPath, result);
      return result;
    } catch (error) {
      log.error(
        { err: error, workflowId, workflowPath: workflow.flowPath },
        "workflow execution crashed",
      );
      if (options.mapExecutionError) throw options.mapExecutionError(error);
      throw normalizeError(error, {
        code: "WORKFLOW_EXECUTION_FAILED",
        category: "internal",
        message: "Workflow execution failed.",
      });
    }
  }

  /**
   * Executes a workflow for a waiting caller while recording it as a run, so
   * the graph, node states and events can be inspected afterwards.
   */
  executeRecorded(
    workflowId: string,
    input: unknown,
    options: WorkflowExecuteOptions & { requestId: string },
  ) {
    const workflow = this.get(workflowId);
    return this.asyncRuns.runInline({
      workflowReference: workflowReferenceKey(workflow),
      input,
      requestId: options.requestId,
      authorization: options.authorization,
      sessionId: options.sessionId,
      permissions: resolveRunPermissions(
        workflow.manifest.permissions?.tools ?? [],
        options.permissionIds,
      ),
      interactionRequest: DEFAULT_INTERACTION_REQUEST_SETTINGS,
    });
  }

  enqueue(workflowId: string, input: unknown, options: WorkflowEnqueueOptions) {
    return this.asyncRuns.enqueue(
      this.buildQueuedRun(workflowId, input, options),
    );
  }

  enqueueWithValidatedCallback(
    workflowId: string,
    input: unknown,
    options: WorkflowEnqueueOptions,
  ) {
    return this.asyncRuns.enqueueWithValidatedCallback(
      this.buildQueuedRun(workflowId, input, options),
    );
  }

  private buildQueuedRun(
    workflowId: string,
    input: unknown,
    options: WorkflowEnqueueOptions,
  ) {
    const workflow = this.get(workflowId);
    const { permissionIds, ...runOptions } = options;
    return {
      workflowReference: workflowReferenceKey(workflow),
      input,
      ...runOptions,
      permissions: resolveRunPermissions(
        workflow.manifest.permissions?.tools ?? [],
        permissionIds,
      ),
    };
  }
}
