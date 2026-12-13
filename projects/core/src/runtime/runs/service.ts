import type { WorkflowCapability } from "../../permissions/contracts";
import path from "node:path";
import {
  interactionQuestions,
  validateInteractionResponse,
} from "../../workflow/interaction-response";
import { loadWorkflow } from "../../workflow/loader";
import { runWorkflow } from "../../runners";
import type {
  InteractionRequest,
  NodeExecutionEnvelope,
  WorkflowRunResult,
} from "../../workflow/contracts";
import {
  AsyncDispatcher,
  validateCallbackUrl,
  type AsyncExecutionSlot,
} from "./dispatcher";
import { DebugGate, RunCancelledError } from "./debug-gate";
import { INLINE_RUN_REQUEST_PREFIX } from "./model";
import type {
  AsyncRunRecord,
  CreateAsyncRun,
  RunEvent,
  RunStore,
} from "./model";
import type { WorkflowExecutionService } from "../execution/service";
import {
  channelMcpDecisionLog,
  logChannelMcpWorkflowDecision,
} from "../execution/channel-mcp";
import {
  envelopeRoute,
  logWorkflowFinish,
  logWorkflowStart,
} from "../execution/logging";
import type { RuntimeLogger } from "../logging";
import { FaimulusError } from "../../errors";
import {
  ownsResource,
  requirePrincipal,
  resourceOwner,
} from "../../permissions/owner";
import type { DiscoveredWorkflow } from "../../workflow/manifest";
import { parseWorkflowReferenceKey } from "../../workflow/path";
import type { ChannelPermissionProfile } from "../channels/store";
import {
  isPersonalMcpTool,
  personalMcpToolKinds,
} from "../channels/account-links";
import { matchesTool } from "../../permissions/evaluator";

export interface RunEventPublisher {
  broadcast(event: RunEvent): void;
}

export interface ApplicationEventPublisher {
  publish(type: string, payload: Record<string, unknown>): unknown;
}

/** Options used to configure async run service. */
export interface AsyncRunServiceOptions {
  approvedChannelItems?: (
    instanceId: string,
  ) => readonly { id: string; tool: string }[];
  channelPermissionProfile?: (
    instanceId: string,
    workflowId: string,
  ) => ChannelPermissionProfile;
  store: RunStore;
  eventHub: RunEventPublisher;
  execution:
    | WorkflowExecutionService
    | ((reference: string) => WorkflowExecutionService);
  workflowRoot: string;
  workflowResolver?: (
    reference: string,
  ) =>
    | Pick<DiscoveredWorkflow, "flowPath" | "workflow">
    | Promise<Pick<DiscoveredWorkflow, "flowPath" | "workflow">>;
  retainWorkflow?: (reference: string) => () => void;
  log: RuntimeLogger;
  concurrency: number;
  callbackAllowedHosts: readonly string[];
  callbackSecret: string;
  callbackSecretForRun?: (run: AsyncRunRecord) => string | undefined;
  callbackFetch?: typeof fetch;
  callbackResolveHostname?: (hostname: string) => Promise<readonly string[]>;
  retentionDays: number;
  applicationEvents?: ApplicationEventPublisher;
  isolateResources?: boolean;
}

/** Coordinates the async run lifecycle and operations. */
export class AsyncRunService {
  private executionFor(reference: string): WorkflowExecutionService {
    const execution = this.options.execution;
    return typeof execution === "function" ? execution(reference) : execution;
  }

  private channelPermissionFilter(
    run: AsyncRunRecord,
    log?: ReturnType<typeof channelMcpDecisionLog>,
  ) {
    const prefix = "channel-shared:";
    const instanceId = run.channelInstanceId;
    if (
      !instanceId ||
      run.authorization?.trigger !== "channel" ||
      (!run.channelAccountBinding &&
        !run.permissions.some(({ id }) => id.startsWith(prefix)))
    )
      return undefined;

    return (permissions: readonly WorkflowCapability[]) => {
      const reference =
        run.channelAccountBinding &&
        parseWorkflowReferenceKey(run.workflowReference);
      const selected =
        reference &&
        this.options.channelPermissionProfile?.(
          instanceId,
          reference.workflowId,
        )?.permissionIds;
      const current = new Map(
        this.options
          .approvedChannelItems?.(instanceId)
          .map(({ id, tool }) => [prefix + id, tool]),
      );
      const included = new Set(
        permissions
          .filter(({ id }) => !id.startsWith(prefix))
          .map(({ tool }) => tool),
      );
      return permissions.filter(({ id, tool, required }) => {
        if (
          selected &&
          required === false &&
          !id.startsWith(prefix) &&
          !id.startsWith("shared:") &&
          [...personalMcpToolKinds.keys()].some((name) =>
            matchesTool(tool, name),
          ) &&
          !selected.includes(id)
        ) {
          for (const name of personalMcpToolKinds.keys())
            if (matchesTool(tool, name))
              log?.({
                tool: name,
                result: "denied",
                reason: "workflow_permission_missing",
              });
          return false;
        }
        if (!id.startsWith(prefix)) return true;
        if (included.has(tool)) return false;
        if (current.get(id) !== tool) {
          if (isPersonalMcpTool(tool))
            log?.({
              tool,
              result: "denied",
              reason: "channel_permission_missing",
            });
          return false;
        }
        included.add(tool);
        return true;
      });
    };
  }

  private channelExecution(run: AsyncRunRecord) {
    const log =
      run.channelAccountBinding && run.channelInstanceId
        ? channelMcpDecisionLog(this.options.log, run.id, run.channelInstanceId)
        : undefined;
    const filterPermissions = this.channelPermissionFilter(run, log);
    const channelAccount =
      run.channelAccountBinding &&
      run.channelInstanceId &&
      filterPermissions &&
      log
        ? {
            instanceId: run.channelInstanceId,
            binding: run.channelAccountBinding,
            log,
            permissions: run.permissions,
            filterPermissions,
          }
        : undefined;
    return { channelAccount, filterPermissions };
  }

  private channelConsentCheck(run: AsyncRunRecord) {
    const snapshot = run.authorization?.localChannelConsent;
    const instanceId = run.channelInstanceId;
    const reference = parseWorkflowReferenceKey(run.workflowReference);
    if (!snapshot?.length || !instanceId || !reference) return undefined;
    const allowedAtLaunch = new Set(snapshot);
    return (tool: string, capability: WorkflowCapability): boolean => {
      if (run.channelAccountBinding && isPersonalMcpTool(tool)) return false;
      if (!allowedAtLaunch.has(tool)) return false;
      const current = this.options.channelPermissionProfile?.(
        instanceId,
        reference.workflowId,
      );
      if (!current?.allowWithoutConsent.includes(tool)) return false;
      // The run's existing permissions are checked first. Do not use consent
      // rules to auto-approve a manifest or shared selection since removed.
      if (capability.id.startsWith("shared:"))
        return current.sharedPermissionIds.includes(
          capability.id.slice("shared:".length),
        );
      // Direct assignments are already rechecked by channelPermissionFilter.
      return (
        capability.id.startsWith("channel-shared:") ||
        capability.required !== false ||
        current.permissionIds === null ||
        current.permissionIds.includes(capability.id)
      );
    };
  }

  // AsyncRunService scope: durable run lifecycle management (queueing,
  // claiming, pausing, cancellation, interaction resolution, event emission,
  // and wake/dispatch coordination). It delegates actual workflow execution
  // mechanics to WorkflowExecutionService.
  private readonly gates = new Map<string, DebugGate>();
  private readonly controllers = new Map<string, AbortController>();
  private readonly settledListeners = new Set<
    (run: AsyncRunRecord) => void | Promise<void>
  >();
  private readonly resolvedInteractionRequests = new Set<string>();
  private readonly dispatcher: AsyncDispatcher;

  constructor(private readonly options: AsyncRunServiceOptions) {
    this.dispatcher = new AsyncDispatcher({
      store: options.store,
      ownedOnly: options.isolateResources,
      concurrency: options.concurrency,
      callbackAllowedHosts: options.callbackAllowedHosts,
      callbackSecret: options.callbackSecret,
      callbackSecretForRun: options.callbackSecretForRun,
      fetch: options.callbackFetch,
      resolveHostname: options.callbackResolveHostname,
      retentionDays: options.retentionDays,
      log: options.log.child({ component: "async-dispatcher" }),
      execute: (run, slot) => this.execute(run, slot),
      onSettled: (run) => this.publishSettled(run),
    });
  }

  /** Starts the async run service and its background processing. */
  start(): Promise<void> {
    this.options.log.info(
      { component: "async-runs" },
      "async run service starting",
    );
    return this.dispatcher.start();
  }

  /** Stops the async run service and waits for active work to settle. */
  async stop(): Promise<void> {
    for (const controller of this.controllers.values()) controller.abort();
    for (const gate of this.gates.values()) gate.cancel();
    await this.dispatcher.stop();
    this.options.log.info(
      { component: "async-runs" },
      "async run service stopped",
    );
  }

  /** Signals the async run service to check for newly available work. */
  wake(): void {
    this.dispatcher.wake();
  }

  /** Registers a listener for settled. */
  onSettled(
    listener: (run: AsyncRunRecord) => void | Promise<void>,
  ): () => void {
    this.settledListeners.add(listener);
    return () => this.settledListeners.delete(listener);
  }

  /** Validates an optional user callback and reports policy failures as application errors. */
  async validateRunCallbackUrl(value?: string): Promise<string | undefined> {
    if (!value) return undefined;
    if (!this.options.callbackSecret)
      throw new FaimulusError(
        "CALLBACK_CONFIGURATION_ERROR",
        "Async callback delivery is not configured.",
        "configuration",
      );
    try {
      return await validateCallbackUrl(
        value,
        this.options.callbackAllowedHosts,
        this.options.callbackResolveHostname,
      );
    } catch (error) {
      throw new FaimulusError(
        "CALLBACK_URL_INVALID",
        "callbackUrl is not allowed.",
        "invalid-input",
        { cause: error },
      );
    }
  }

  /** Persists and queues a run for processing. */
  async enqueue(values: CreateAsyncRun): Promise<AsyncRunRecord> {
    const release = this.options.retainWorkflow?.(values.workflowReference);
    try {
      const callbackUrl = await this.validateRunCallbackUrl(values.callbackUrl);
      return await this.persistQueuedRun({ ...values, callbackUrl });
    } finally {
      release?.();
    }
  }

  /** Queues a run whose callback URL has already been validated or supplied by a trusted integration. */
  async enqueueWithValidatedCallback(
    values: CreateAsyncRun,
  ): Promise<AsyncRunRecord> {
    const release = this.options.retainWorkflow?.(values.workflowReference);
    try {
      return await this.persistQueuedRun(values);
    } finally {
      release?.();
    }
  }

  private async persistQueuedRun(
    values: CreateAsyncRun,
  ): Promise<AsyncRunRecord> {
    // Persist first so the dispatcher can safely claim the run after it is woken.
    // Scheduled workflows enter the same queue here as runs created by the API.
    const run = await this.options.store.enqueue(this.withOwner(values));
    this.options.log.info(
      {
        asyncRunId: run.id,
        originalRequestId: run.requestId,
        workflowReference: run.workflowReference,
        scheduleId: run.scheduleId,
        debug: run.debug,
      },
      "async run queued",
    );
    const event = (await this.options.store.events(run.id)).at(-1);
    if (event) this.options.eventHub.broadcast(event);
    this.wake();
    return run;
  }

  /**
   * Records and executes a run immediately for a caller that waits for the
   * outcome. It bypasses queue capacity so nested synchronous calls cannot
   * starve each other.
   */
  async runInline(values: CreateAsyncRun): Promise<AsyncRunRecord> {
    const release = this.options.retainWorkflow?.(values.workflowReference);
    try {
      const run = await this.options.store.enqueue({
        ...this.withOwner(values),
        requestId: `${INLINE_RUN_REQUEST_PREFIX}${values.requestId}`,
        callbackUrl: undefined,
        debug: false,
        startRunning: true,
      });
      await this.dispatcher.executeInline(run);
      return (await this.options.store.find(run.id)) ?? run;
    } finally {
      release?.();
    }
  }

  private withOwner(values: CreateAsyncRun): CreateAsyncRun {
    if (!this.options.isolateResources) return values;
    const owner = resourceOwner(
      requirePrincipal(values.authorization?.principal),
    );
    return {
      ...values,
      owner,
      sourceKey:
        values.sourceKey === undefined
          ? undefined
          : JSON.stringify([owner, values.sourceKey]),
    };
  }

  /** Releases the current debug pause for the requested run. */
  continue(runId: string): boolean {
    const continued = this.gates.get(runId)?.continue() ?? false;
    if (continued)
      this.options.log.info(
        { asyncRunId: runId },
        "debug-paused async run continued",
      );
    return continued;
  }

  /** Cancels the requested operation if it is still active. */
  async cancel(runId: string): Promise<boolean> {
    const controller = this.controllers.get(runId);
    if (controller) {
      controller.abort();
      this.gates.get(runId)?.cancel();
      this.options.log.info(
        { asyncRunId: runId },
        "active async run cancellation requested",
      );
      return true;
    }
    const gate = this.gates.get(runId);
    if (gate) {
      gate.cancel();
      this.options.log.info(
        { asyncRunId: runId },
        "active async run cancellation requested",
      );
      return true;
    }
    const run = await this.options.store.find(runId);
    if (run?.status !== "suspended" || !run.continuationId) return false;
    const pending = (await this.options.store.interactionRequests()).find(
      (item) => item.continuationId === run.continuationId,
    );
    await this.options.store.complete(run.id, "cancelled", {});
    await this.options.store.deleteInteractionRequest(run.continuationId);
    if (pending?.broadcasted)
      this.options.applicationEvents?.publish("interaction-request.resolved", {
        requestId: run.continuationId,
        runId: run.id,
        ...(run.owner === undefined ? {} : { owner: run.owner }),
        cancelled: true,
        private: pending.private,
        broadcasted: pending.broadcasted,
      });
    await this.publishSettled((await this.options.store.find(run.id))!);
    this.options.log.info(
      { asyncRunId: run.id, continuationId: run.continuationId },
      "suspended async run cancelled",
    );
    this.wake();
    return true;
  }

  /** Publishes run settlement, including any newly durable interaction request. */
  async publishSettled(run: AsyncRunRecord): Promise<void> {
    const event = (await this.options.store.events(run.id)).at(-1);
    if (event) this.options.eventHub.broadcast(event);
    if (run.status === "suspended" && run.continuationId) {
      const interactionRequest =
        await this.options.store.registerInteractionRequest(run);
      if (interactionRequest?.broadcasted)
        this.options.applicationEvents?.publish(
          "interaction-request.required",
          {
            requestId: interactionRequest.continuationId,
            runId: run.id,
            ...(run.owner === undefined ? {} : { owner: run.owner }),
            scheduleId: run.scheduleId,
            questions: interactionQuestions(
              interactionRequest.checkpoint.request,
            ),
            private: interactionRequest.private,
            broadcasted: interactionRequest.broadcasted,
            createdAt: interactionRequest.createdAt,
          },
        );
      this.wake();
    }
    const listenerResults = await Promise.allSettled(
      [...this.settledListeners].map((listener) => listener(run)),
    );
    for (const result of listenerResults)
      if (result.status === "rejected")
        this.options.log.error(
          { err: result.reason, asyncRunId: run.id, status: run.status },
          "async run settled listener failed",
        );
  }

  /** Resolves interaction request through the async run service. */
  async resolveInteractionRequest(
    id: string,
    response: unknown,
    channel?: {
      integrationId: string;
      channelInstanceId: string;
      senderKey?: string;
    },
    owner?: string,
  ): Promise<AsyncRunRecord> {
    const pending = (
      await this.options.store.interactionRequests(
        this.options.isolateResources ? owner : undefined,
      )
    ).find((item) => item.continuationId === id);
    if (
      !this.options.isolateResources &&
      !pending &&
      this.resolvedInteractionRequests.has(id)
    )
      throw new FaimulusError(
        "INTERACTION_REQUEST_CONFLICT",
        "Interaction request was already resolved.",
        "conflict",
      );
    if (
      !pending ||
      (this.options.isolateResources &&
        (!owner || !ownsResource(owner, pending.run)))
    )
      throw new FaimulusError(
        "INTERACTION_REQUEST_NOT_FOUND",
        "Interaction request was not found.",
        "not-found",
      );
    const binding = pending.run.channelAccountBinding;
    if (
      (channel &&
        (pending.run.integrationId !== channel.integrationId ||
          pending.run.channelInstanceId !== channel.channelInstanceId)) ||
      (binding && binding.senderKey !== channel?.senderKey)
    )
      throw new FaimulusError(
        "INTERACTION_REQUEST_FORBIDDEN",
        "Interaction request does not belong to this channel.",
        "forbidden",
      );
    const normalizedResponse = normalizeInteractionResponse(
      pending.checkpoint.request,
      response,
    );
    const problem = validateInteractionResponse(
      pending.checkpoint.request,
      normalizedResponse,
    );
    if (problem)
      throw new FaimulusError(
        "INTERACTION_RESPONSE_INVALID",
        problem,
        "invalid-input",
      );
    const claimed = await this.options.store.claimInteractionRequest(id);
    if (!claimed)
      throw new FaimulusError(
        "INTERACTION_REQUEST_CONFLICT",
        "Interaction request is already being resolved.",
        "conflict",
      );
    try {
      await this.options.store.markRunning(claimed.run.id);
      for (const question of interactionQuestions(pending.checkpoint.request))
        if (question.kind === "approval")
          await this.publish(claimed.run.id, "permission.approval", {
            requestId: id,
            toolCall: question.toolCall,
            response: normalizedResponse,
            channel: channel && {
              integrationId: channel.integrationId,
              channelInstanceId: channel.channelInstanceId,
            },
          });
      const gate = claimed.run.debug
        ? new DebugGate(
            claimed.run.id,
            this.options.store,
            {
              release: () => undefined,
              acquire: async () => undefined,
            },
            (runId, type, payload) => this.publish(runId, type, payload),
            true,
          )
        : undefined;
      if (gate) this.gates.set(claimed.run.id, gate);
      const controller = new AbortController();
      this.controllers.set(claimed.run.id, controller);
      const { channelAccount, filterPermissions } = this.channelExecution(
        claimed.run,
      );
      let result: WorkflowRunResult;
      try {
        result = await this.executionFor(claimed.run.workflowReference).resume(
          id,
          normalizedResponse,
          {
            filterPermissions,
            channelAllows: this.channelConsentCheck(claimed.run),
            onPermissionDecision: channelAccount
              ? (decision) =>
                  logChannelMcpWorkflowDecision(channelAccount.log, decision)
              : undefined,
            sequential: claimed.run.debug,
            signal: controller.signal,
            beforeNode: async (nodeId) => {
              if (controller.signal.aborted) throw new RunCancelledError();
              await gate?.beforeNode(nodeId);
            },
            onNodeStart: gate
              ? (nodeId) =>
                  this.publish(claimed.run.id, "node.started", { nodeId })
              : undefined,
            onNodeEnd: gate
              ? (nodeId, envelope) =>
                  this.publishNodeEnd(claimed.run.id, nodeId, envelope)
              : undefined,
          },
          {
            permissions:
              filterPermissions?.(claimed.run.permissions) ??
              claimed.run.permissions,
            authorization: claimed.run.authorization,
            channelAccount,
            signal: controller.signal,
            logger: this.options.log.child({
              asyncRunId: claimed.run.id,
              originalRequestId: claimed.run.requestId,
            }),
          },
        );
      } finally {
        if (gate) this.gates.delete(claimed.run.id);
        this.controllers.delete(claimed.run.id);
      }
      await this.publishResumedNodeEvents(
        (await this.options.store.find(claimed.run.id))!,
        result,
      );
      await this.options.store.complete(claimed.run.id, result.status, {
        result,
        continuationId:
          result.finalEnvelope.status === "suspended"
            ? result.finalEnvelope.continuationId
            : undefined,
      });
      if (!this.options.isolateResources)
        this.resolvedInteractionRequests.add(id);
      await this.options.store.deleteInteractionRequest(id);
      if (claimed.broadcasted)
        this.options.applicationEvents?.publish(
          "interaction-request.resolved",
          {
            requestId: id,
            runId: claimed.run.id,
            ...(claimed.run.owner === undefined
              ? {}
              : { owner: claimed.run.owner }),
            private: claimed.private,
            broadcasted: claimed.broadcasted,
          },
        );
      const run = (await this.options.store.find(claimed.run.id))!;
      await this.publishSettled(run);
      this.options.log.info(
        {
          asyncRunId: run.id,
          continuationId: id,
          status: run.status,
        },
        "interaction request resolved",
      );
      this.wake();
      return run;
    } catch (error) {
      if (error instanceof Error && error.name === "RunCancelledError") {
        await this.options.store.complete(claimed.run.id, "cancelled", {});
        if (!this.options.isolateResources)
          this.resolvedInteractionRequests.add(id);
        await this.options.store.deleteInteractionRequest(id);
        const run = (await this.options.store.find(claimed.run.id))!;
        await this.publishSettled(run);
        this.wake();
        return run;
      }
      await this.options.store.releaseInteractionRequest(id);
      this.options.log.warn(
        { err: error, asyncRunId: claimed.run.id, continuationId: id },
        "interaction request resolution failed",
      );
      throw error;
    }
  }

  private async publishResumedNodeEvents(
    run: AsyncRunRecord,
    result: WorkflowRunResult,
  ): Promise<void> {
    const published = new Set<string>();
    const suspendedNodeId = Object.entries(run.nodeStates).find(
      ([, state]) => state.state === "suspended",
    )?.[0];

    if (suspendedNodeId) {
      const envelope =
        result.nodes[suspendedNodeId] ??
        (result.finalNodeId === suspendedNodeId
          ? result.finalEnvelope
          : {
              status: "success" as const,
              output: result.context?.nodes[suspendedNodeId]?.output,
              metadata: result.context?.nodes[suspendedNodeId]?.metadata,
            });
      await this.publishNodeEnd(run.id, suspendedNodeId, envelope);
      published.add(suspendedNodeId);
    }

    for (const [nodeId, envelope] of Object.entries(result.nodes)) {
      if (published.has(nodeId)) continue;
      const previousState = run.nodeStates[nodeId]?.state;
      if (previousState === "completed" || previousState === "failed") continue;
      if (previousState !== "suspended")
        await this.publish(run.id, "node.started", { nodeId });
      await this.publishNodeEnd(run.id, nodeId, envelope);
    }
  }

  private async publishNodeEnd(
    runId: string,
    nodeId: string,
    envelope: NodeExecutionEnvelope,
  ): Promise<void> {
    await this.publish(
      runId,
      envelope.status === "failure"
        ? "node.failed"
        : envelope.status === "suspended"
          ? "node.suspended"
          : "node.completed",
      {
        nodeId,
        status: envelope.status,
        output: envelope.output,
        route: envelopeRoute(envelope),
        durationMs: envelope.metadata?.durationMs,
        ...(typeof envelope.metadata?.creditsUsed === "number"
          ? { metadata: { creditsUsed: envelope.metadata.creditsUsed } }
          : {}),
        error: envelope.status === "failure" ? envelope.error : undefined,
      },
    );
  }

  private async publish(
    runId: string,
    type: string,
    payload: Record<string, unknown>,
  ): Promise<void> {
    if (type === "__existing") {
      const event = payload["event"] as RunEvent;
      this.options.eventHub.broadcast(event);
      return;
    }
    const event = await this.options.store.appendEvent(runId, type, payload);
    this.options.eventHub.broadcast(event);
  }

  private async execute(
    run: AsyncRunRecord,
    slot: AsyncExecutionSlot,
  ): Promise<{
    status: "success" | "failure" | "suspended";
    result: WorkflowRunResult;
    continuationId?: string;
  }> {
    // Dispatcher calls this once a queued run is claimed and capacity is held.
    // This method handles lifecycle/event choreography around execution, while
    // WorkflowExecutionService provides the runtime execution options.
    const execution = this.executionFor(run.workflowReference);
    const discovered = await this.options.workflowResolver?.(
      run.workflowReference,
    );
    const flowPath =
      discovered?.flowPath ??
      path.resolve(this.options.workflowRoot, run.workflowReference);
    const workflow =
      discovered?.workflow ??
      (await loadWorkflow(flowPath, { rootDir: this.options.workflowRoot }));
    const log = this.options.log.child({
      asyncRunId: run.id,
      originalRequestId: run.requestId,
    });
    logWorkflowStart(log, flowPath, workflow);
    const completed = Object.entries(run.nodeStates).filter(
      ([, node]) => node.state === "completed" && !node.error,
    );
    const resumedNodes = Object.fromEntries(
      completed.map(([nodeId, node]) => [
        nodeId,
        {
          status: "success" as const,
          output: node.output,
          route: node.route,
          metadata: { durationMs: node.durationMs },
        },
      ]),
    );
    const resumed = completed.at(-1);
    const controller = new AbortController();
    this.controllers.set(run.id, controller);
    const gate = run.debug
      ? new DebugGate(
          run.id,
          this.options.store,
          slot,
          (id, type, payload) => this.publish(id, type, payload),
          !!resumed,
        )
      : undefined;
    if (gate) this.gates.set(run.id, gate);
    await this.publish(run.id, "run.started", { status: "running" });
    for (const node of workflow.nodes)
      if (!run.nodeStates[node.id])
        await this.publish(run.id, "node.queued", { nodeId: node.id });
    const { channelAccount, filterPermissions } = this.channelExecution(run);
    const channelAllows = this.channelConsentCheck(run);
    const permissions = filterPermissions?.(run.permissions) ?? run.permissions;
    let result: WorkflowRunResult;
    try {
      result = await execution.withCatalog(
        async (
          catalog,
          remoteToolsets,
          modelCatalog,
          remoteModels,
          toolPolicies,
        ) => {
          const base = await execution.buildExecutionOptions(
            log,
            workflow,
            catalog,
            remoteToolsets,
            modelCatalog,
            remoteModels,
            permissions,
            run.authorization,
            true,
            toolPolicies,
            (decision, argumentsValue) => {
              logChannelMcpWorkflowDecision(channelAccount?.log, decision);
              return this.publish(run.id, "permission.decision", {
                ...decision,
                arguments: argumentsValue,
                trigger: run.authorization?.trigger ?? "internal",
                principal: run.authorization?.principal,
              });
            },
            run.sessionId,
            run.interactionRequest,
            controller.signal,
            !!run.channelAccountBinding,
          );
          // This is where the queued run, including a scheduled run, starts the workflow.
          return runWorkflow(workflow, run.input, {
            ...base,
            // Remote execution cannot recheck host-owned approvals mid-run.
            externalExecutionBroker:
              filterPermissions || channelAllows
                ? undefined
                : base.externalExecutionBroker,
            permissions: run.permissions,
            filterPermissions,
            channelAllows,
            sequential: run.debug,
            ...(resumed
              ? {
                  resumeFrom: {
                    nodeId: resumed[0],
                    envelope: resumedNodes[resumed[0]],
                    nodes: resumedNodes,
                  },
                }
              : {}),
            beforeNode: async (nodeId) => {
              if (controller.signal.aborted) throw new RunCancelledError();
              await gate?.beforeNode(nodeId);
            },
            onNodeStart: async (nodeId) => {
              base.onNodeStart(nodeId);
              await this.publish(run.id, "node.started", { nodeId });
            },
            onNodeEnd: async (nodeId, envelope) => {
              base.onNodeEnd(nodeId, envelope);
              await this.publish(
                run.id,
                envelope.status === "failure"
                  ? "node.failed"
                  : envelope.status === "suspended"
                    ? "node.suspended"
                    : "node.completed",
                {
                  nodeId,
                  status: envelope.status,
                  output: envelope.output,
                  route: envelopeRoute(envelope),
                  durationMs: envelope.metadata?.durationMs,
                  ...(typeof envelope.metadata?.creditsUsed === "number"
                    ? {
                        metadata: {
                          creditsUsed: envelope.metadata.creditsUsed,
                        },
                      }
                    : {}),
                  error:
                    envelope.status === "failure" ? envelope.error : undefined,
                },
              );
            },
          });
        },
        {
          permissions,
          authorization: run.authorization,
          channelAccount,
          signal: controller.signal,
          logger: log,
        },
      );
      if (controller.signal.aborted) throw new RunCancelledError();
    } finally {
      this.gates.delete(run.id);
      this.controllers.delete(run.id);
    }
    for (const node of workflow.nodes)
      if (!result.nodes[node.id])
        await this.publish(run.id, "node.skipped", { nodeId: node.id });
    logWorkflowFinish(log, flowPath, result);
    const continuationId =
      result.finalEnvelope.status === "suspended"
        ? result.finalEnvelope.continuationId
        : undefined;
    return { status: result.status, result, continuationId };
  }
}

function normalizeInteractionResponse(
  request: InteractionRequest,
  response: unknown,
): unknown {
  if (request.questions.length !== 1 || !isRecord(response)) return response;
  const question = request.questions[0];
  return Object.hasOwn(response, question.id)
    ? response[question.id]
    : response;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
