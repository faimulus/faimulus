import type {
  ChannelDriverDefinition,
  ChannelInstance,
  ChannelRunCompletion,
  ChannelInteractionRequest,
  ChannelOutboundReceipt,
  ChannelOutboundRequest,
  JsonSchema,
  JsonValue,
} from "@faimulus/driver-sdk";
import type { ChannelStore } from "./store";
import { ChannelRuntimeError } from "./errors";

interface ChannelDeliveryOptions {
  store: ChannelStore;
  serialized<T>(id: string, operation: () => Promise<T>): Promise<T>;
  instance(id: string): ChannelInstance | undefined;
  driver(type: string): ChannelDriverDefinition;
  validateValue(schema: JsonSchema, value: JsonValue, label: string): void;
}

/** Delivers messages and run notifications under the lifecycle's instance locks. */
export class ChannelDelivery {
  constructor(private readonly options: ChannelDeliveryOptions) {}

  /** Delivers a terminal run notification once per channel instance. */
  async complete(completion: ChannelRunCompletion): Promise<boolean> {
    const instanceId =
      completion.channelInstanceId ??
      (this.options.store.instance("whatsapp-default")
        ? "whatsapp-default"
        : undefined);
    if (!instanceId)
      throw new ChannelRuntimeError("Callback has no channel instance id");
    return this.options.serialized(instanceId, async () => {
      if (this.options.store.hasCompletion(instanceId, completion.runId))
        return false;
      const instance = this.options.instance(instanceId);
      if (!this.options.store.instance(instanceId))
        throw new ChannelRuntimeError(
          "Callback channel instance was not found",
          "not-found",
        );
      if (!instance?.handleCompletion)
        throw new ChannelRuntimeError(
          "Channel instance cannot handle completions",
          "conflict",
        );
      await instance.handleCompletion({
        ...completion,
        channelInstanceId: instanceId,
      });
      this.options.store.recordCompletion(instanceId, completion.runId);
      return true;
    });
  }

  /** Delivers a pending interaction once per channel instance. */
  async interactionRequest(
    request: ChannelInteractionRequest,
  ): Promise<boolean> {
    const instanceId = request.channelInstanceId;
    if (!instanceId)
      throw new ChannelRuntimeError(
        "Interaction request has no channel instance id",
      );
    return this.options.serialized(instanceId, async () => {
      if (this.options.store.hasEvent(instanceId, request.requestId))
        return false;
      const instance = this.options.instance(instanceId);
      if (!this.options.store.instance(instanceId))
        throw new ChannelRuntimeError(
          "Interaction request channel instance was not found",
          "not-found",
        );
      if (!instance?.handleInteractionRequest)
        throw new ChannelRuntimeError(
          "Channel instance cannot handle interaction requests",
          "conflict",
        );
      await instance.handleInteractionRequest(request);
      this.options.store.recordEvent(instanceId, request.requestId);
      return true;
    });
  }

  /** Sends a message through the external provider. */
  async send(
    id: string,
    request: ChannelOutboundRequest,
  ): Promise<ChannelOutboundReceipt> {
    return this.options.serialized(id, async () => {
      const existing =
        this.options.store.outboundReceipt<ChannelOutboundReceipt>(
          id,
          request.requestId,
        );
      if (existing) return existing;
      const record = this.options.store.instance(id);
      if (!record)
        throw new ChannelRuntimeError(
          "Channel instance was not found",
          "not-found",
        );
      const driver = this.options.driver(record.type);
      if (!driver.outboundTargetSchema || !driver.outboundMessageSchema)
        throw new ChannelRuntimeError(
          "Channel driver does not support proactive messages",
          "conflict",
        );
      this.options.validateValue(
        driver.outboundTargetSchema,
        request.target,
        "target",
      );
      this.options.validateValue(
        driver.outboundMessageSchema,
        request.message,
        "message",
      );
      const instance = this.options.instance(id);
      if (!instance?.sendMessage)
        throw new ChannelRuntimeError(
          "Channel instance is not running",
          "conflict",
        );
      const receipt = await instance.sendMessage(request);
      this.options.store.recordOutboundReceipt(
        id,
        request.requestId,
        receipt as unknown as JsonValue,
      );
      return receipt;
    });
  }
}
