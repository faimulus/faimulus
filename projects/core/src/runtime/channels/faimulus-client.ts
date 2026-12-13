import {
  type AsyncRunRecord,
  type InteractionRequestRecord,
  type RunStore,
} from "../runs/model";
import { AsyncRunService } from "../runs/service";
import type { RuntimeLogger } from "../logging";
import { DEFAULT_CHANNEL_INTERACTION_REQUEST_SETTINGS } from "../runs/interaction-settings";
import { interactionQuestions } from "../../workflow/interaction-response";
import type { DiscoveredWorkflow } from "../../workflow/manifest";
import type {
  ChannelInteractionQuestion,
  ChannelInteractionRequest,
  ChannelMessageSubmission,
  ChannelMessageIdentity,
  ChannelInteractionResolvedRun,
  ChannelRunCompletion,
  ChannelSubmittedRun,
  ChannelWorkflowRunResult,
  ChannelWorkflowDescriptor,
  JsonValue,
} from "@faimulus/driver-sdk";
import { launchAuthorization } from "../authorization/launch";
import { resourceOwner, type ResourcePrincipal } from "../../permissions/owner";
import { workflowReferenceKey } from "../../workflow/path";
import { resolveRunPermissions } from "../../permissions/run-permissions";
import { matchesTool } from "../../permissions/evaluator";
import { FaimulusError } from "../../errors";
import type { ChannelStore } from "./store";
import {
  personalMcpToolKinds,
  type ChannelAccountLinks,
} from "./account-links";

/** Data contract describing Faimulus client. */
export interface FaimulusClient {
  workflows(): Promise<readonly ChannelWorkflowDescriptor[]>;
  submit(
    channelInstanceId: string,
    request: ChannelMessageSubmission,
    identity?: ChannelMessageIdentity,
  ): Promise<ChannelSubmittedRun>;
  resolve(
    channelInstanceId: string,
    requestId: string,
    response: JsonValue,
    identity?: ChannelMessageIdentity,
  ): Promise<ChannelInteractionResolvedRun>;
}

/** Implements local Faimulus client. */
export class LocalFaimulusClient implements FaimulusClient {
  constructor(
    private readonly options: {
      channelId: string;
      isolateResources?: boolean;
      workflows: () => readonly DiscoveredWorkflow[];
      asyncRuns: AsyncRunService;
      runStore: RunStore;
      channelStore: ChannelStore;
      registeredTool: (
        toolsetName: string,
        toolName: string,
      ) => Promise<boolean>;
      accountLinks?: ChannelAccountLinks;
      logger?: RuntimeLogger;
    },
  ) {}

  /** Returns workflows visible to the local Faimulus client. */
  async workflows(discovered = this.options.workflows()): Promise<
    readonly (ChannelWorkflowDescriptor & {
      permissions: { id: string; tool: string; optional: boolean }[];
    })[]
  > {
    return discovered.map(({ manifest, origin }) => ({
      id: manifest.id,
      name: manifest.name,
      description: manifest.description,
      origin,
      permissions: (manifest.permissions?.tools ?? []).map(
        ({ id, tool, required }) => ({
          id,
          tool,
          optional: required === false,
        }),
      ),
    }));
  }

  /** Returns the host's selection, or undefined when the manifest applies as-is. */
  permissionProfile(channelInstanceId: string, workflowId: string) {
    this.requireInstance(channelInstanceId);
    return this.options.channelStore.permissionProfile(
      channelInstanceId,
      workflowId,
    );
  }

  permissionSelections(channelInstanceId: string, workflowId: string) {
    this.requireInstance(channelInstanceId);
    return this.options.channelStore.permissionSelections(
      channelInstanceId,
      workflowId,
    );
  }

  setPermissionProfile(
    channelInstanceId: string,
    workflowId: string,
    permissionIds: readonly string[] | null,
    sharedPermissionIds?: readonly string[],
    allowWithoutConsent?: readonly string[],
  ): void {
    this.requireInstance(channelInstanceId);
    const workflow = this.workflow(workflowId);
    resolveRunPermissions(
      workflow.manifest.permissions?.tools ?? [],
      permissionIds ?? undefined,
    );
    this.options.channelStore.setPermissionProfile(
      channelInstanceId,
      workflowId,
      permissionIds,
      sharedPermissionIds,
      allowWithoutConsent,
    );
  }

  get sharedPermissionSets() {
    return this.options.channelStore.sharedPermissions;
  }

  channelSharedPermissionSets(instanceId: string) {
    this.requireInstance(instanceId);
    return this.sharedPermissionSets.forInstance(instanceId);
  }

  detachChannelSharedPermissionSet(instanceId: string, setId: string): void {
    this.requireInstance(instanceId);
    this.sharedPermissionSets.detachFromInstance(instanceId, setId);
  }

  async addSharedPermissionItem(setId: string, tool: string) {
    const qualified = /^([^/*]+)\/([^/*]+)$/.exec(tool);
    if (
      tool.trim() !== tool ||
      !qualified ||
      !(await this.options.registeredTool(qualified[1], qualified[2]))
    )
      throw new FaimulusError(
        "INVALID_SHARED_PERMISSION_TOOL",
        "Specify one registered tool by its fully qualified name.",
        "invalid-input",
      );
    return this.sharedPermissionSets.addItem(setId, tool);
  }

  attachSharedPermissionSet(setId: string, workflowId: string) {
    this.workflow(workflowId);
    return this.sharedPermissionSets.attach(setId, workflowId);
  }

  deletePermissionProfile(
    channelInstanceId: string,
    workflowId: string,
    allowProtectedReset = true,
  ): void {
    this.requireInstance(channelInstanceId);
    this.options.channelStore.deletePermissionProfile(
      channelInstanceId,
      workflowId,
      allowProtectedReset,
    );
  }

  private requireInstance(channelInstanceId: string): void {
    if (!this.options.channelStore.instance(channelInstanceId))
      throw new FaimulusError(
        "CHANNEL_NOT_FOUND",
        "Channel instance was not found.",
        "not-found",
      );
  }

  private workflow(workflowId: string): DiscoveredWorkflow {
    const workflow = this.options
      .workflows()
      .find(({ manifest }) => manifest.id === workflowId);
    if (!workflow)
      throw new FaimulusError(
        "WORKFLOW_NOT_FOUND",
        "Workflow was not found.",
        "not-found",
      );
    return workflow;
  }

  /** Submits the request for processing. */
  async submit(
    channelInstanceId: string,
    request: ChannelMessageSubmission,
    identity?: ChannelMessageIdentity,
  ): Promise<ChannelSubmittedRun> {
    const senderKey = this.options.accountLinks?.senderKey(
      channelInstanceId,
      identity,
    );
    const requestId = this.options.isolateResources
      ? JSON.stringify([channelInstanceId, request.messageId])
      : `channel:${channelInstanceId}:${request.messageId}`;
    const sourceKey = senderKey
      ? JSON.stringify([requestId, senderKey])
      : requestId;
    const owner = resourceOwner(this.principal(channelInstanceId));
    const lookupKey = this.options.isolateResources
      ? JSON.stringify([owner, sourceKey])
      : sourceKey;
    // Redelivery belongs to the original run even when the selection is now stale.
    const existing = await this.options.runStore.findBySourceKey(lookupKey);
    if (
      existing &&
      (!this.options.isolateResources || existing.owner === owner)
    )
      return { runId: existing.id, status: existing.status };

    const workflow = this.workflow(request.workflowId);
    let bindingUnavailable = senderKey ? undefined : "private_identity_missing";
    const binding = senderKey
      ? this.options.accountLinks?.binding(
          channelInstanceId,
          senderKey,
          (reason) => {
            bindingUnavailable = reason;
          },
        )
      : undefined;
    const declared = workflow.manifest.permissions?.tools ?? [];
    const profile = this.options.channelStore.permissionSelections(
      channelInstanceId,
      request.workflowId,
    );
    const permissions = resolveRunPermissions(
      declared,
      profile.permissionIds ?? undefined,
    );
    const selected = new Set(profile.sharedPermissionIds);
    const included = new Set<string>();
    for (const { id, tool } of profile.sharedPermissions) {
      // Check every declaration, including disabled manifest capabilities.
      if (
        !selected.has(id) ||
        included.has(tool) ||
        declared.some((capability) => matchesTool(capability.tool, tool))
      )
        continue;
      permissions.push({ id: `shared:${id}`, tool, required: false });
      included.add(tool);
    }
    for (const { id, tool } of this.sharedPermissionSets.approvedForInstance(
      channelInstanceId,
    )) {
      if (declared.some((capability) => matchesTool(capability.tool, tool)))
        continue;
      // Preserve alternative grants for live revocation; the runner deduplicates
      // the effective list after checking which assignments are still valid.
      permissions.push({ id: `channel-shared:${id}`, tool, required: false });
    }
    const run = await this.options.asyncRuns.enqueueWithValidatedCallback({
      workflowReference: workflowReferenceKey(workflow),
      input: request.input,
      requestId,
      sourceKey,
      integrationId: this.options.channelId,
      channelInstanceId,
      sessionId: binding ? `whatsapp:${binding.linkId}` : channelInstanceId,
      channelAccountBinding: binding,
      messageId: request.messageId,
      interactionRequest: binding
        ? DEFAULT_CHANNEL_INTERACTION_REQUEST_SETTINGS
        : (request.interactionRequest ??
          DEFAULT_CHANNEL_INTERACTION_REQUEST_SETTINGS),
      permissions,
      authorization: {
        ...launchAuthorization({
          trigger: "channel",
          principal: this.principal(channelInstanceId),
          capabilities: permissions,
        }),
        ...(profile.allowWithoutConsent.length && {
          localChannelConsent: profile.allowWithoutConsent,
        }),
      },
    });
    if (
      this.options.accountLinks &&
      bindingUnavailable &&
      this.options.channelStore.instance(channelInstanceId)?.type === "whatsapp"
    ) {
      for (const tool of personalMcpToolKinds.keys()) {
        if (
          !permissions.some((capability) => matchesTool(capability.tool, tool))
        )
          continue;
        this.options.logger?.debug(
          {
            runId: run.id,
            instanceId: channelInstanceId,
            tool,
            result: "unavailable",
            reason: bindingUnavailable,
          },
          "WhatsApp personal MCP binding",
        );
      }
    }
    return { runId: run.id, status: run.status };
  }

  private principal(channelInstanceId: string): ResourcePrincipal {
    return {
      type: "channel",
      id: this.options.isolateResources
        ? JSON.stringify(["host", this.options.channelId, channelInstanceId])
        : channelInstanceId,
    };
  }

  /** Resolves  through the local Faimulus client. */
  async resolve(
    channelInstanceId: string,
    requestId: string,
    response: JsonValue,
    identity?: ChannelMessageIdentity,
  ): Promise<ChannelInteractionResolvedRun> {
    const run = await this.options.asyncRuns.resolveInteractionRequest(
      requestId,
      response,
      {
        integrationId: this.options.channelId,
        channelInstanceId,
        senderKey: this.options.accountLinks?.senderKey(
          channelInstanceId,
          identity,
        ),
      },
      resourceOwner(this.principal(channelInstanceId)),
    );
    return { runId: run.id, status: run.status };
  }

  owns(run: AsyncRunRecord): boolean {
    return (
      run.integrationId === this.options.channelId &&
      (!this.options.isolateResources ||
        (!!run.channelInstanceId &&
          run.owner === resourceOwner(this.principal(run.channelInstanceId))))
    );
  }

  /** Performs the completion payload operation for the local Faimulus client. */
  async completionPayload(run: AsyncRunRecord): Promise<ChannelRunCompletion> {
    const failedEnvelope =
      run.result?.status === "failure" &&
      run.result.finalEnvelope.status === "failure"
        ? run.result.finalEnvelope.error
        : undefined;
    return {
      event: "workflow.run.completed",
      channelId: run.integrationId,
      channelInstanceId: run.channelInstanceId,
      messageId: run.messageId ?? "",
      runId: run.id,
      status: run.status as "success" | "failure" | "cancelled",
      result:
        run.status === "success"
          ? ((run.result ?? null) as ChannelWorkflowRunResult | null)
          : null,
      error: (run.error ?? failedEnvelope ?? null) as JsonValue | null,
      finishedAt: run.finishedAt,
    };
  }

  /** Performs the interaction request payload operation for the local Faimulus client. */
  async interactionRequestPayload(
    run: AsyncRunRecord,
  ): Promise<ChannelInteractionRequest | undefined> {
    if (!run.continuationId) return undefined;
    const request = (await this.options.runStore.interactionRequests())
      .filter((item: InteractionRequestRecord) => item.run.id === run.id)
      .at(0);
    if (!request) return undefined;
    return {
      event: "workflow.interaction-request.required",
      requestId: request.continuationId,
      channelId: run.integrationId,
      channelInstanceId: run.channelInstanceId,
      messageId: run.messageId ?? "",
      runId: run.id,
      questions: interactionQuestions(
        request.checkpoint.request,
      ) as readonly ChannelInteractionQuestion[],
      private: request.private,
      broadcasted: request.broadcasted,
      createdAt: request.createdAt,
    };
  }
}
