import path from "node:path";
import {
  type AsyncRunRecord,
  type InteractionRequestRecord,
  type RunStore,
} from "../runs/model";
import { AsyncRunService } from "../runs/service";
import { DEFAULT_CHANNEL_INTERACTION_REQUEST_SETTINGS } from "../runs/interaction-settings";
import { interactionQuestions } from "../../workflow/interaction-response";
import type { DiscoveredWorkflow } from "../../workflow/manifest";
import type {
  ChannelInteractionQuestion,
  ChannelInteractionRequest,
  ChannelMessageSubmission,
  ChannelInteractionResolvedRun,
  ChannelRunCompletion,
  ChannelSubmittedRun,
  ChannelWorkflowRunResult,
  ChannelWorkflowDescriptor,
  JsonValue,
} from "@faimulus/driver-sdk";
import { launchAuthorization } from "../authorization/launch";

/** Data contract describing Faimulus client. */
export interface FaimulusClient {
  workflows(): Promise<readonly ChannelWorkflowDescriptor[]>;
  submit(
    channelInstanceId: string,
    request: ChannelMessageSubmission,
  ): Promise<ChannelSubmittedRun>;
  resolve(
    channelInstanceId: string,
    requestId: string,
    response: JsonValue,
  ): Promise<ChannelInteractionResolvedRun>;
}

/** Implements local Faimulus client. */
export class LocalFaimulusClient implements FaimulusClient {
  constructor(
    private readonly options: {
      channelId: string;
      workflowRoot: string;
      workflows: readonly DiscoveredWorkflow[];
      asyncRuns: AsyncRunService;
      runStore: RunStore;
    },
  ) {}

  /** Returns workflows visible to the local Faimulus client. */
  async workflows(): Promise<readonly ChannelWorkflowDescriptor[]> {
    return this.options.workflows.map(({ manifest }) => ({
      id: manifest.id,
      name: manifest.name,
      description: manifest.description,
    }));
  }

  /** Submits the request for processing. */
  async submit(
    channelInstanceId: string,
    request: ChannelMessageSubmission,
  ): Promise<ChannelSubmittedRun> {
    const workflow = this.options.workflows.find(
      ({ manifest }) => manifest.id === request.workflowId,
    );
    if (!workflow) throw new Error("Workflow was not found.");
    const run = await this.options.asyncRuns.enqueueValidated({
      flowPath: path
        .relative(this.options.workflowRoot, workflow.flowPath)
        .split(path.sep)
        .join("/"),
      input: request.input,
      requestId: `channel:${channelInstanceId}:${request.messageId}`,
      sourceKey: `channel:${channelInstanceId}:${request.messageId}`,
      integrationId: this.options.channelId,
      channelInstanceId,
      sessionId: channelInstanceId,
      messageId: request.messageId,
      interactionRequest:
        request.interactionRequest ??
        DEFAULT_CHANNEL_INTERACTION_REQUEST_SETTINGS,
      permissions: workflow.manifest.permissions?.tools ?? [],
      authorization: launchAuthorization({
        trigger: "channel",
        principal: { id: channelInstanceId, type: "channel" },
        capabilities: workflow.manifest.permissions?.tools ?? [],
      }),
    });
    return { runId: run.id, status: run.status };
  }

  /** Resolves  through the local Faimulus client. */
  async resolve(
    channelInstanceId: string,
    requestId: string,
    response: JsonValue,
  ): Promise<ChannelInteractionResolvedRun> {
    const run = await this.options.asyncRuns.resolveInteractionRequest(
      requestId,
      response,
      {
        integrationId: this.options.channelId,
        channelInstanceId,
      },
    );
    return { runId: run.id, status: run.status };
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
