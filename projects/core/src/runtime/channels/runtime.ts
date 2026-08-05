import fs from "node:fs/promises";
import path from "node:path";
import Ajv, { type ValidateFunction } from "ajv";
import type {
  ChannelDriverDefinition,
  ChannelInstance,
  ChannelRunCompletion,
  ChannelInteractionRequest,
  ChannelOutboundReceipt,
  ChannelOutboundRequest,
  ChannelStatus,
  JsonObject,
  JsonSchema,
  JsonValue,
} from "@faimulus/driver-sdk";
import type { ChannelInstanceRecord, ChannelStore } from "./store";
import type { RuntimeLeaseStore } from "../leases";
import { FaimulusError, type FaimulusErrorCategory } from "../../errors";
import type { RuntimeLogger } from "../logging";

/** Host operations available to a channel driver runtime. */
export interface FaimulusClient {
  workflows(): Promise<
    readonly import("@faimulus/driver-sdk").ChannelWorkflowDescriptor[]
  >;
  submit(
    channelInstanceId: string,
    request: import("@faimulus/driver-sdk").ChannelMessageSubmission,
  ): Promise<import("@faimulus/driver-sdk").ChannelSubmittedRun>;
  resolve(
    channelInstanceId: string,
    requestId: string,
    response: JsonValue,
  ): Promise<import("@faimulus/driver-sdk").ChannelInteractionResolvedRun>;
}

export interface ChannelRuntimeLeaseOptions {
  store: RuntimeLeaseStore;
  ownerId: string;
  ttlMs?: number;
}

/** Data contract describing channel instance view. */
export interface ChannelInstanceView extends ChannelInstanceRecord {
  status: ChannelStatus;
}

/** User-facing channel lifecycle error with a transport-neutral category. */
export class ChannelRuntimeError extends FaimulusError {
  constructor(
    message: string,
    category: Extract<
      FaimulusErrorCategory,
      "invalid-input" | "not-found" | "conflict"
    > = "invalid-input",
    code = category === "not-found"
      ? "CHANNEL_NOT_FOUND"
      : category === "conflict"
        ? "CHANNEL_CONFLICT"
        : "CHANNEL_INVALID",
    options: { cause?: unknown; details?: unknown } = {},
  ) {
    super(code, message, category, options);
    this.name = "ChannelRuntimeError";
  }
}

/** Implements channel runtime. */
export class ChannelRuntime {
  private readonly ajv = new Ajv({
    allErrors: true,
    strict: false,
    useDefaults: true,
  });
  private readonly drivers: ReadonlyMap<string, ChannelDriverDefinition>;
  private readonly validators = new Map<string, ValidateFunction>();
  private readonly instances = new Map<string, ChannelInstance>();
  private readonly controllers = new Map<string, AbortController>();
  private readonly statuses = new Map<string, ChannelStatus>();
  private readonly operations = new Map<string, Promise<void>>();
  private readonly leaseTimers = new Map<string, NodeJS.Timeout>();

  constructor(
    drivers: readonly ChannelDriverDefinition[],
    private readonly store: ChannelStore,
    private readonly faimulus: FaimulusClient,
    private readonly dataDirectory: string,
    private readonly log: RuntimeLogger,
    private readonly leases?: ChannelRuntimeLeaseOptions,
  ) {
    this.drivers = new Map(drivers.map((driver) => [driver.type, driver]));
    if (this.drivers.size !== drivers.length)
      throw new ChannelRuntimeError("Channel driver types must be unique");
  }

  /** Performs the driver catalog operation for the channel runtime. */
  driverCatalog(): readonly ChannelDriverDefinition[] {
    return [...this.drivers.values()];
  }

  /** Starts the channel runtime and its background processing. */
  async start(): Promise<void> {
    this.log.info(
      {
        component: "channel-runtime",
        instanceCount: this.store.instances().length,
        driverCount: this.drivers.size,
      },
      "channel runtime starting",
    );
    await Promise.all(
      this.store.instances().map((record) => this.rebuild(record)),
    );
    this.log.info(
      {
        component: "channel-runtime",
        runningInstanceCount: this.instances.size,
      },
      "channel runtime started",
    );
  }

  /** Stops the channel runtime and waits for active work to settle. */
  async stop(): Promise<void> {
    const results = await Promise.allSettled(
      [...this.instances.keys()].map((id) =>
        this.serialized(id, () => this.stopInstance(id)),
      ),
    );
    for (const result of results)
      if (result.status === "rejected")
        this.log.error(
          { component: "channel-runtime", err: result.reason },
          "channel instance failed to stop",
        );
    this.log.info(
      {
        component: "channel-runtime",
        failureCount: results.filter((result) => result.status === "rejected")
          .length,
      },
      "channel runtime stopped",
    );
    const failures = results
      .filter((result) => result.status === "rejected")
      .map((result) => result.reason);
    if (failures.length)
      throw new AggregateError(failures, "Channel runtime shutdown failed");
  }

  /** Starts one configured instance for a scoped foreground operation. */
  async startScoped(id: string): Promise<ChannelInstanceView> {
    const record = this.store.instance(id);
    if (!record)
      throw new ChannelRuntimeError(
        "Channel instance was not found",
        "not-found",
      );
    await this.serialized(id, () => this.rebuild(record));
    return this.get(id);
  }

  /** Stops one scoped foreground instance and releases its lease. */
  async stopScoped(id: string): Promise<void> {
    await this.serialized(id, () => this.stopInstance(id));
  }

  /** Returns all entries currently visible to the channel runtime. */
  list(): ChannelInstanceView[] {
    return this.store.instances().map((record) => this.view(record));
  }

  /** Returns the requested entry from the channel runtime. */
  get(id: string): ChannelInstanceView {
    const record = this.store.instance(id);
    if (!record)
      throw new ChannelRuntimeError(
        "Channel instance was not found",
        "not-found",
      );
    return this.view(record);
  }

  /** Creates  through the channel runtime. */
  async create(values: {
    id: string;
    type: string;
    enabled: boolean;
    config: JsonObject;
  }): Promise<ChannelInstanceView> {
    validateIdentifier(values.id, "instance id");
    const driver = this.driver(values.type);
    if (this.store.instance(values.id))
      throw new ChannelRuntimeError(
        "Channel instance id already exists",
        "conflict",
      );
    const config = this.validatedConfig(driver, values.config);
    const record = this.store.createInstance({ ...values, config });
    await this.serialized(record.id, () => this.rebuild(record));
    return this.get(record.id);
  }

  /** Updates  through the channel runtime. */
  async update(
    id: string,
    values: { enabled: boolean; config: JsonObject },
  ): Promise<ChannelInstanceView> {
    const current = this.store.instance(id);
    if (!current)
      throw new ChannelRuntimeError(
        "Channel instance was not found",
        "not-found",
      );
    const config = this.validatedConfig(
      this.driver(current.type),
      values.config,
    );
    const record = this.store.updateInstance(id, { ...values, config })!;
    await this.serialized(id, () => this.rebuild(record));
    return this.get(id);
  }

  /** Deletes  from the channel runtime. */
  async delete(id: string): Promise<void> {
    const record = this.store.instance(id);
    if (!record)
      throw new ChannelRuntimeError(
        "Channel instance was not found",
        "not-found",
      );
    await this.serialized(id, async () => {
      await this.stopInstance(id);
      await fs.rm(this.driverDataDirectory(record), {
        recursive: true,
        force: true,
      });
      this.store.deleteInstance(id);
      this.statuses.delete(id);
    });
  }

  /** Executes an operator action through the channel runtime. */
  async action(
    id: string,
    actionId: string,
    input?: JsonValue,
  ): Promise<JsonValue | void> {
    return this.serialized(id, async () => {
      const record = this.store.instance(id);
      if (!record)
        throw new ChannelRuntimeError(
          "Channel instance was not found",
          "not-found",
        );
      const driver = this.driver(record.type);
      const action = driver.actions?.find(
        ({ id: candidate }) => candidate === actionId,
      );
      if (!action)
        throw new ChannelRuntimeError(
          "Channel action was not found",
          "not-found",
        );
      if (action.inputSchema) {
        const validate = this.ajv.compile(action.inputSchema as object);
        if (!validate(input ?? null))
          throw new ChannelRuntimeError(this.validationMessage(validate));
      }
      const instance = this.instances.get(id);
      if (!instance?.executeAction)
        throw new ChannelRuntimeError(
          "Channel action is unavailable",
          "conflict",
        );
      return instance.executeAction(actionId, input);
    });
  }

  /** Completes the operation and persists its result. */
  async complete(completion: ChannelRunCompletion): Promise<boolean> {
    const instanceId =
      completion.channelInstanceId ??
      (this.store.instance("whatsapp-default")
        ? "whatsapp-default"
        : undefined);
    if (!instanceId)
      throw new ChannelRuntimeError("Callback has no channel instance id");
    return this.serialized(instanceId, async () => {
      if (this.store.hasCompletion(instanceId, completion.runId)) return false;
      const instance = this.instances.get(instanceId);
      if (!this.store.instance(instanceId))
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
      this.store.recordCompletion(instanceId, completion.runId);
      return true;
    });
  }

  /** Performs the interaction request operation for the channel runtime. */
  async interactionRequest(
    request: ChannelInteractionRequest,
  ): Promise<boolean> {
    const instanceId = request.channelInstanceId;
    if (!instanceId)
      throw new ChannelRuntimeError(
        "Interaction request has no channel instance id",
      );
    return this.serialized(instanceId, async () => {
      if (this.store.hasEvent(instanceId, request.requestId)) return false;
      const instance = this.instances.get(instanceId);
      if (!this.store.instance(instanceId))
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
      this.store.recordEvent(instanceId, request.requestId);
      return true;
    });
  }

  /** Sends a message through the external provider. */
  async send(
    id: string,
    request: ChannelOutboundRequest,
  ): Promise<ChannelOutboundReceipt> {
    return this.serialized(id, async () => {
      const existing = this.store.outboundReceipt<ChannelOutboundReceipt>(
        id,
        request.requestId,
      );
      if (existing) return existing;
      const record = this.store.instance(id);
      if (!record)
        throw new ChannelRuntimeError(
          "Channel instance was not found",
          "not-found",
        );
      const driver = this.driver(record.type);
      if (!driver.outboundTargetSchema || !driver.outboundMessageSchema)
        throw new ChannelRuntimeError(
          "Channel driver does not support proactive messages",
          "conflict",
        );
      this.validateValue(driver.outboundTargetSchema, request.target, "target");
      this.validateValue(
        driver.outboundMessageSchema,
        request.message,
        "message",
      );
      const instance = this.instances.get(id);
      if (!instance?.sendMessage)
        throw new ChannelRuntimeError(
          "Channel instance is not running",
          "conflict",
        );
      const receipt = await instance.sendMessage(request);
      this.store.recordOutboundReceipt(
        id,
        request.requestId,
        receipt as unknown as JsonValue,
      );
      return receipt;
    });
  }

  private async rebuild(record: ChannelInstanceRecord): Promise<void> {
    await this.stopInstance(record.id);
    if (!record.enabled) {
      this.statuses.set(record.id, {
        state: "disabled",
        message: "Channel instance is disabled.",
        updatedAt: new Date().toISOString(),
      });
      return;
    }
    if (this.leases) {
      const lease = this.leases.store.acquire(
        "channel",
        record.id,
        this.leases.ownerId,
        this.leases.ttlMs,
      );
      if (!lease)
        throw new ChannelRuntimeError(
          `Channel instance '${record.id}' is owned by another process`,
          "conflict",
        );
      this.startLeaseRenewal(record.id);
    }
    const driver = this.drivers.get(record.type);
    if (!driver) {
      this.failed(
        record.id,
        `Channel driver '${record.type}' is not installed`,
      );
      return;
    }
    const controller = new AbortController();
    const driverDataDirectory = this.driverDataDirectory(record);
    await fs.mkdir(driverDataDirectory, { recursive: true });
    const logger = this.driverLogger(record.id, record.type);
    try {
      this.statuses.set(record.id, {
        state: "starting",
        updatedAt: new Date().toISOString(),
      });
      const instance = driver.createChannel({
        instanceId: record.id,
        config: record.config,
        store: this.store.scopedStore(record.id),
        secrets: this.store.scopedSecrets(record.id),
        dataDirectory: driverDataDirectory,
        signal: controller.signal,
        log: logger,
        listWorkflows: () => this.faimulus.workflows(),
        submitMessage: (request) => this.faimulus.submit(record.id, request),
        resolveInteractionRequest: (requestId, response) =>
          this.faimulus.resolve(record.id, requestId, response),
        publishEvent: async (event) => {
          logger.info("Channel event", {
            event: event.type,
            payloadKeys: Object.keys(event.payload).slice(0, 20),
          });
        },
        publishStatus: async (status) => {
          this.statuses.set(record.id, status);
        },
      });
      this.controllers.set(record.id, controller);
      this.instances.set(record.id, instance);
      await instance.start();
      this.statuses.set(record.id, await instance.status());
      logger.info("Channel instance started");
    } catch (error) {
      controller.abort();
      this.instances.delete(record.id);
      this.controllers.delete(record.id);
      this.failed(record.id, errorMessage(error));
      logger.error("Channel instance failed to start", {
        error: errorMessage(error),
      });
      this.releaseLease(record.id);
    }
  }

  private async stopInstance(id: string): Promise<void> {
    const instance = this.instances.get(id);
    const controller = this.controllers.get(id);
    if (!instance) return;
    this.statuses.set(id, {
      state: "stopping",
      updatedAt: new Date().toISOString(),
    });
    controller?.abort();
    try {
      await instance.stop();
      this.statuses.set(id, {
        state: "stopped",
        updatedAt: new Date().toISOString(),
      });
      this.log.info({ instanceId: id }, "channel instance stopped");
    } catch (error) {
      this.log.error(
        { instanceId: id, err: error },
        "channel instance failed to stop",
      );
      throw error;
    } finally {
      this.instances.delete(id);
      this.controllers.delete(id);
      this.releaseLease(id);
    }
  }

  private view(record: ChannelInstanceRecord): ChannelInstanceView {
    return {
      ...record,
      status: this.statuses.get(record.id) ?? {
        state: record.enabled ? "starting" : "disabled",
        updatedAt: new Date().toISOString(),
      },
    };
  }

  private driver(type: string): ChannelDriverDefinition {
    const driver = this.drivers.get(type);
    if (!driver)
      throw new ChannelRuntimeError(`Channel driver '${type}' was not found`);
    return driver;
  }

  private validatedConfig(
    driver: ChannelDriverDefinition,
    value: JsonObject,
  ): JsonObject {
    this.validateValue(driver.configSchema, value, "config");
    return value;
  }

  private validateValue(
    schema: JsonSchema,
    value: JsonValue,
    label: string,
  ): void {
    const key = JSON.stringify(schema);
    let validate = this.validators.get(key);
    if (!validate) {
      validate = this.ajv.compile(schema as object);
      this.validators.set(key, validate);
    }
    if (!validate(value))
      throw new ChannelRuntimeError(
        `${label} ${this.validationMessage(validate)}`,
      );
  }

  private validationMessage(validate: ValidateFunction): string {
    return this.ajv.errorsText(validate.errors, { separator: "; " });
  }

  private driverDataDirectory(record: ChannelInstanceRecord): string {
    return path.join(this.dataDirectory, "drivers", record.id);
  }

  private failed(id: string, message: string): void {
    this.statuses.set(id, {
      state: "failed",
      message,
      updatedAt: new Date().toISOString(),
    });
  }

  private driverLogger(instanceId: string, driverType: string) {
    return {
      debug: (message: string, context?: JsonObject) =>
        this.log.debug({ instanceId, driverType, ...context }, message),
      info: (message: string, context?: JsonObject) =>
        this.log.info({ instanceId, driverType, ...context }, message),
      warn: (message: string, context?: JsonObject) =>
        this.log.warn({ instanceId, driverType, ...context }, message),
      error: (message: string, context?: JsonObject) =>
        this.log.error({ instanceId, driverType, ...context }, message),
    };
  }

  private startLeaseRenewal(id: string): void {
    if (!this.leases || this.leaseTimers.has(id)) return;
    const ttl = this.leases.ttlMs ?? 30_000;
    const timer = setInterval(
      () => {
        const renewed = this.leases?.store.renew(
          "channel",
          id,
          this.leases.ownerId,
          ttl,
        );
        if (!renewed) {
          this.log.warn(
            { instanceId: id, component: "channel-runtime" },
            "channel lease was lost",
          );
          void this.serialized(id, () => this.stopInstance(id)).catch((error) =>
            this.log.error(
              { instanceId: id, component: "channel-runtime", err: error },
              "channel instance failed to stop after lease loss",
            ),
          );
        }
      },
      Math.max(1_000, Math.floor(ttl / 3)),
    );
    timer.unref();
    this.leaseTimers.set(id, timer);
  }

  private releaseLease(id: string): void {
    const timer = this.leaseTimers.get(id);
    if (timer) clearInterval(timer);
    this.leaseTimers.delete(id);
    if (this.leases)
      this.leases.store.release("channel", id, this.leases.ownerId);
  }

  private async serialized<T>(
    id: string,
    operation: () => Promise<T>,
  ): Promise<T> {
    const previous = this.operations.get(id) ?? Promise.resolve();
    let release: () => void;
    const current = new Promise<void>((resolve) => {
      release = resolve;
    });
    this.operations.set(
      id,
      previous.then(() => current),
    );
    await previous;
    try {
      return await operation();
    } finally {
      release!();
      if (this.operations.get(id) === current) this.operations.delete(id);
    }
  }
}

function validateIdentifier(value: string, label: string): void {
  if (!/^[a-z][a-z0-9-]{0,62}$/.test(value))
    throw new ChannelRuntimeError(`Invalid ${label}`);
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
