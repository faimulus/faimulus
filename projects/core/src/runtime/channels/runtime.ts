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

export class ChannelDriverReloadError extends Error {
  constructor(
    readonly details: {
      reason: "driver-in-use" | "invalid-configuration" | "transition-failed";
      instanceId: string;
      unavailableInstances?: readonly string[];
    },
    cause?: unknown,
  ) {
    super("Could not reload channel drivers.", { cause });
  }
}

const LIFECYCLE = Symbol("channel lifecycle");
type ChannelOperation = string | typeof LIFECYCLE;
interface ChannelIngress {
  paused: boolean;
  pending: Set<Promise<unknown>>;
}

interface ChannelActivation {
  published: boolean;
  statuses: Map<string, ChannelStatus>;
  listWorkflows?: FaimulusClient["workflows"];
  holdLeaseOnFailure?: boolean;
}

interface ActiveChannel {
  ingress: ChannelIngress;
  instance: ChannelInstance;
  controller: AbortController;
  config: JsonObject;
}

/** Implements channel runtime. */
export class ChannelRuntime {
  private readonly ajv = new Ajv({
    allErrors: true,
    strict: false,
    useDefaults: true,
  });
  private drivers: ReadonlyMap<string, ChannelDriverDefinition>;
  private started = false;
  private readonly validators = new Map<string, ValidateFunction>();
  private readonly instances = new Map<string, ActiveChannel>();
  private readonly statuses = new Map<string, ChannelStatus>();
  private readonly operations = new Map<ChannelOperation, Promise<void>>();
  private readonly leaseTimers = new Map<string, NodeJS.Timeout>();

  constructor(
    drivers: readonly ChannelDriverDefinition[],
    private readonly store: ChannelStore,
    private readonly faimulus: FaimulusClient,
    private readonly dataDirectory: string,
    private readonly log: RuntimeLogger,
    private readonly leases?: ChannelRuntimeLeaseOptions,
  ) {
    this.drivers = driverMap(drivers);
  }

  /** Performs the driver catalog operation for the channel runtime. */
  driverCatalog(): readonly ChannelDriverDefinition[] {
    return [...this.drivers.values()];
  }

  /**
   * Makes the new catalog visible only after all affected instances start.
   * The workspace publication runs under the same per-instance locks.
   */
  async reloadDrivers(
    drivers: readonly ChannelDriverDefinition[],
    publish: () => void,
    listWorkflows?: FaimulusClient["workflows"],
  ): Promise<void> {
    const next = driverMap(drivers);
    await this.serialized(LIFECYCLE, async () => {
      const previous = this.drivers;
      const records = this.store
        .instances()
        .filter(({ type }) => previous.get(type) !== next.get(type));
      const changes = records.map((record) => {
        const driver = next.get(record.type);
        if (!driver)
          throw new ChannelDriverReloadError({
            reason: "driver-in-use",
            instanceId: record.id,
          });
        let config: JsonObject;
        try {
          config = this.validatedConfig(driver, structuredClone(record.config));
        } catch (cause) {
          throw new ChannelDriverReloadError(
            { reason: "invalid-configuration", instanceId: record.id },
            cause,
          );
        }
        return { record, driver, config };
      });
      const ids = records.map(({ id }) => id);
      await this.withPausedIngress(ids, () =>
        this.serialized(ids, async () => {
          const activation: ChannelActivation = {
            published: false,
            statuses: new Map(),
            listWorkflows,
            holdLeaseOnFailure: true,
          };
          const attempted: Array<{
            record: ChannelInstanceRecord;
            priorConfig?: JsonObject;
            priorStatus?: ChannelStatus;
          }> = [];
          let failedInstance: string | undefined;
          try {
            for (const { record, driver, config } of changes) {
              const active = this.activeChannel(record.id);
              if (!record.enabled || (!this.started && !active)) continue;
              failedInstance = record.id;
              attempted.push({
                record,
                priorConfig: active?.config,
                priorStatus: this.statuses.get(record.id),
              });
              await this.stopInstance(record.id, true);
              await this.startInstance(
                { ...record, config },
                driver,
                activation,
              );
            }
            failedInstance = attempted.find(
              ({ record }) =>
                !this.activeChannel(record.id) ||
                !canActivate(activation.statuses.get(record.id)),
            )?.record.id;
            if (failedInstance)
              throw new Error("Channel stopped before activation");
            this.drivers = next;
            publish();
            this.activate(activation);
          } catch (cause) {
            this.drivers = previous;
            const restoring: ChannelActivation = {
              published: false,
              statuses: new Map(),
            };
            const unavailableInstances: string[] = [];
            for (const {
              record,
              priorConfig,
              priorStatus,
            } of attempted.reverse()) {
              try {
                await this.stopInstance(record.id, priorConfig !== undefined);
                if (priorConfig)
                  await this.startInstance(
                    { ...record, config: priorConfig },
                    previous.get(record.type),
                    restoring,
                  );
                else if (priorStatus) this.statuses.set(record.id, priorStatus);
                else this.statuses.delete(record.id);
              } catch (error) {
                unavailableInstances.push(record.id);
                this.failed(
                  record.id,
                  "The previous channel driver could not be restored.",
                );
                this.log.error(
                  { instanceId: record.id, err: error },
                  "channel driver rollback failed",
                );
              }
            }
            this.activate(restoring);
            if (!failedInstance && !unavailableInstances.length) throw cause;
            throw new ChannelDriverReloadError(
              {
                reason: "transition-failed",
                instanceId: failedInstance ?? unavailableInstances[0],
                ...(unavailableInstances.length
                  ? { unavailableInstances }
                  : {}),
              },
              cause,
            );
          }
        }),
      );
    });
  }

  /** Starts the channel runtime and its background processing. */
  async start(): Promise<void> {
    await this.serialized(LIFECYCLE, async () => {
      const records = this.store.instances();
      this.log.info(
        {
          component: "channel-runtime",
          instanceCount: records.length,
          driverCount: this.drivers.size,
        },
        "channel runtime starting",
      );
      await Promise.all(records.map((record) => this.rebuild(record)));
      this.started = true;
      this.log.info(
        {
          component: "channel-runtime",
          runningInstanceCount: this.instances.size,
        },
        "channel runtime started",
      );
    });
  }

  /** Stops the channel runtime and waits for active work to settle. */
  async stop(): Promise<void> {
    await this.serialized(LIFECYCLE, async () => {
      this.started = false;
      const results = await Promise.allSettled(
        [...this.instances.keys()].map((id) =>
          this.serialized(id, () => this.stopInstance(id)),
        ),
      );
      // A failed stop may still hold its lease. Let it expire on shutdown
      // rather than renewing it after the host closes the lease store.
      for (const timer of this.leaseTimers.values()) clearInterval(timer);
      this.leaseTimers.clear();
      const failures = results
        .filter((result) => result.status === "rejected")
        .map((result) => result.reason);
      this.log.info(
        { component: "channel-runtime", failureCount: failures.length },
        "channel runtime stopped",
      );
      if (failures.length)
        throw new AggregateError(failures, "Channel runtime shutdown failed");
    });
  }

  /** Starts one configured instance for a scoped foreground operation. */
  async startScoped(id: string): Promise<ChannelInstanceView> {
    return this.serialized(LIFECYCLE, () =>
      this.serialized(id, async () => {
        await this.rebuild(this.record(id));
        return this.get(id);
      }),
    );
  }

  /** Stops one scoped foreground instance and releases its lease. */
  async stopScoped(id: string): Promise<void> {
    await this.serialized(LIFECYCLE, () =>
      this.serialized(id, () => this.stopInstance(id)),
    );
  }

  /** Returns all entries currently visible to the channel runtime. */
  list(): ChannelInstanceView[] {
    return this.store.instances().map((record) => this.view(record));
  }

  /** Returns the requested entry from the channel runtime. */
  get(id: string): ChannelInstanceView {
    return this.view(this.record(id));
  }

  /** Creates and starts a channel instance. */
  async create(values: {
    id: string;
    type: string;
    enabled: boolean;
    config: JsonObject;
  }): Promise<ChannelInstanceView> {
    validateIdentifier(values.id, "instance id");
    return this.serialized(LIFECYCLE, () =>
      this.serialized(values.id, async () => {
        const driver = this.driver(values.type);
        if (this.store.instance(values.id))
          throw new ChannelRuntimeError(
            "Channel instance id already exists",
            "conflict",
          );
        const config = this.validatedConfig(driver, values.config);
        const record = this.store.createInstance({ ...values, config });
        await this.rebuild(record);
        return this.get(record.id);
      }),
    );
  }

  /** Updates a channel instance and restarts it with the new configuration. */
  async update(
    id: string,
    values: { enabled: boolean; config: JsonObject },
  ): Promise<ChannelInstanceView> {
    return this.serialized(LIFECYCLE, () =>
      this.serialized(id, async () => {
        const current = this.record(id);
        const config = this.validatedConfig(
          this.driver(current.type),
          values.config,
        );
        const record = this.store.updateInstance(id, { ...values, config })!;
        await this.rebuild(record);
        return this.get(id);
      }),
    );
  }

  /** Stops and deletes a channel instance. */
  async delete(id: string): Promise<void> {
    await this.serialized(LIFECYCLE, () =>
      this.serialized(id, async () => {
        const record = this.record(id);
        await this.stopInstance(id);
        await fs.rm(this.driverDataDirectory(record), {
          recursive: true,
          force: true,
        });
        this.store.deleteInstance(id);
        this.statuses.delete(id);
      }),
    );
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
      const instance = this.activeChannel(id)?.instance;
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
      const instance = this.activeChannel(instanceId)?.instance;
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
      const instance = this.activeChannel(instanceId)?.instance;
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
      const instance = this.activeChannel(id)?.instance;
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
    await this.startInstance(record, this.drivers.get(record.type));
  }

  private async startInstance(
    record: ChannelInstanceRecord,
    driver: ChannelDriverDefinition | undefined,
    activation?: ChannelActivation,
  ): Promise<void> {
    if (!driver) {
      this.failed(
        record.id,
        `Channel driver '${record.type}' is not installed`,
      );
      if (activation) throw new Error("Channel driver is not installed");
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
    const controller = new AbortController();
    const driverDataDirectory = this.driverDataDirectory(record);
    const logger = this.driverLogger(record.id, record.type);
    const ingress: ChannelIngress = { paused: false, pending: new Set() };
    const reportStatus = (status: ChannelStatus) => {
      if (controller.signal.aborted) return;
      if (activation?.published === false)
        activation.statuses.set(record.id, status);
      else this.statuses.set(record.id, status);
    };
    const fromDriver = <T>(operation: () => Promise<T>): Promise<T> => {
      if (
        controller.signal.aborted ||
        ingress.paused ||
        activation?.published === false
      )
        return Promise.reject(
          new ChannelRuntimeError(
            "Channel instance is not accepting messages",
            "conflict",
          ),
        );
      const task = Promise.resolve().then(operation);
      ingress.pending.add(task);
      return task.finally(() => ingress.pending.delete(task));
    };
    try {
      this.statuses.set(record.id, {
        state: "starting",
        updatedAt: new Date().toISOString(),
      });
      await fs.mkdir(driverDataDirectory, { recursive: true });
      const instance = driver.createChannel({
        instanceId: record.id,
        config: structuredClone(record.config),
        store: this.store.scopedStore(record.id),
        secrets: this.store.scopedSecrets(record.id),
        dataDirectory: driverDataDirectory,
        signal: controller.signal,
        log: logger,
        listWorkflows: () =>
          activation?.published === false && activation.listWorkflows
            ? activation.listWorkflows()
            : this.faimulus.workflows(),
        submitMessage: (request) =>
          fromDriver(() => this.faimulus.submit(record.id, request)),
        resolveInteractionRequest: (requestId, response) =>
          fromDriver(() =>
            this.faimulus.resolve(record.id, requestId, response),
          ),
        publishEvent: async (event) => {
          logger.info("Channel event", {
            event: event.type,
            payloadKeys: Object.keys(event.payload).slice(0, 20),
          });
        },
        publishStatus: async (status) => reportStatus(status),
      });
      this.instances.set(record.id, {
        instance,
        controller,
        ingress,
        config: record.config,
      });
      await instance.start();
      const status = await instance.status();
      if (controller.signal.aborted)
        throw new Error("Channel lease was lost during startup");
      if (activation && !canActivate(status))
        throw new Error("Channel driver did not reach a running state");
      reportStatus(status);
      logger.info("Channel instance started");
    } catch (error) {
      controller.abort();
      try {
        await this.stopInstance(record.id, activation?.holdLeaseOnFailure);
      } catch {
        // Keep the failed instance for another stop attempt before any restart.
      }
      this.failed(
        record.id,
        activation
          ? "The channel driver failed to start."
          : errorMessage(error),
      );
      logger.error("Channel instance failed to start", {
        error: errorMessage(error),
      });
      if (activation) throw error;
    }
  }

  private activate(activation: ChannelActivation): void {
    activation.published = true;
    for (const [id, status] of activation.statuses)
      if (this.activeChannel(id)) this.statuses.set(id, status);
    activation.statuses.clear();
    activation.listWorkflows = undefined;
  }

  private async stopInstance(id: string, holdLease = false): Promise<void> {
    const active = this.instances.get(id);
    if (active) {
      this.statuses.set(id, {
        state: "stopping",
        updatedAt: new Date().toISOString(),
      });
      active.controller.abort();
      try {
        await active.instance.stop();
      } catch (error) {
        this.failed(id, "The channel instance failed to stop.");
        this.log.error(
          { instanceId: id, err: error },
          "channel instance failed to stop",
        );
        throw error;
      }
      this.instances.delete(id);
      this.statuses.set(id, {
        state: "stopped",
        updatedAt: new Date().toISOString(),
      });
      this.log.info({ instanceId: id }, "channel instance stopped");
    }
    if (!holdLease && this.leaseTimers.has(id)) this.releaseLease(id);
  }

  private async withPausedIngress<T>(
    ids: readonly string[],
    operation: () => Promise<T>,
  ): Promise<T> {
    const paused = ids.flatMap((id) => {
      const active = this.activeChannel(id);
      return active ? [active.ingress] : [];
    });
    for (const ingress of paused) ingress.paused = true;
    try {
      // Resolving an interaction can itself send a completion to the channel.
      // Drain these callbacks before reserving the delivery locks.
      await Promise.allSettled(paused.flatMap(({ pending }) => [...pending]));
      return await operation();
    } finally {
      for (const ingress of paused) ingress.paused = false;
    }
  }

  private activeChannel(id: string): ActiveChannel | undefined {
    const active = this.instances.get(id);
    return active?.controller.signal.aborted ? undefined : active;
  }

  private record(id: string): ChannelInstanceRecord {
    const record = this.store.instance(id);
    if (!record)
      throw new ChannelRuntimeError(
        "Channel instance was not found",
        "not-found",
      );
    return record;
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
          const expired = this.instances.get(id);
          expired?.controller.abort();
          void this.serialized(id, async () => {
            if (this.instances.get(id) === expired) await this.stopInstance(id);
          }).catch((error) =>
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
    operationKeys: ChannelOperation | readonly ChannelOperation[],
    operation: () => Promise<T>,
  ): Promise<T> {
    const keys: readonly ChannelOperation[] =
      typeof operationKeys === "string" || operationKeys === LIFECYCLE
        ? [operationKeys]
        : operationKeys;
    const previous = Promise.all(keys.map((key) => this.operations.get(key)));
    let release!: () => void;
    const released = new Promise<void>((resolve) => {
      release = resolve;
    });
    const pending = previous.then(() => released);
    // Reserve all keys before waiting so deliveries cannot slip between a
    // stopped channel and its replacement or rollback.
    for (const key of keys) this.operations.set(key, pending);
    await previous;
    try {
      return await operation();
    } finally {
      release();
      for (const key of keys)
        if (this.operations.get(key) === pending) this.operations.delete(key);
    }
  }
}

function driverMap(
  drivers: readonly ChannelDriverDefinition[],
): ReadonlyMap<string, ChannelDriverDefinition> {
  const catalog = new Map(drivers.map((driver) => [driver.type, driver]));
  if (catalog.size !== drivers.length)
    throw new ChannelRuntimeError("Channel driver types must be unique");
  return catalog;
}

function canActivate(status: ChannelStatus | undefined): boolean {
  return (
    status?.state === "ready" ||
    status?.state === "starting" ||
    status?.state === "degraded"
  );
}

function validateIdentifier(value: string, label: string): void {
  if (!/^[a-z][a-z0-9-]{0,62}$/.test(value))
    throw new ChannelRuntimeError(`Invalid ${label}`);
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
