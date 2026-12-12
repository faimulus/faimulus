import { describeError, FaimulusError } from "../../errors";
import type { AsyncRunError, RunStore } from "../runs/model";
import type {
  DiscoveredWorkflow,
  WebhookJsonInputField,
} from "../../workflow/manifest";
import type { InteractionRequestSettings } from "../../workflow/contracts";
import type {
  CapabilityGrant,
  LaunchAuthorization,
} from "../../permissions/contracts";
import {
  requirePrincipal,
  resourceOwner,
  type ResourcePrincipal,
} from "../../permissions/owner";
import {
  entitledCapabilities,
  launchAuthorization,
} from "../authorization/launch";
import { isDeepStrictEqual } from "node:util";
import {
  type ScheduleRecord,
  type ScheduleStore,
  type ScheduleTiming,
} from "./store";
import { AsyncRunService } from "../runs/service";
import type { RuntimeLogger } from "../logging";
import { workflowReferenceKey } from "../../workflow/path";

const UNIT_MS = {
  minutes: 60_000,
  hours: 3_600_000,
  days: 86_400_000,
} as const;

function fail(
  message: string,
  category: "invalid-input" | "not-found" = "invalid-input",
): never {
  throw new FaimulusError(
    category === "not-found" ? "SCHEDULE_NOT_FOUND" : "SCHEDULE_INVALID",
    message,
    category,
  );
}

function localParts(value: string): number[] {
  const match = value.match(
    /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})(?::(\d{2}))?$/,
  );
  if (!match) fail("Local date and time must use YYYY-MM-DDTHH:mm format");
  const parts = match
    .slice(1)
    .map((part) => (part === undefined ? 0 : Number(part)));
  const [year, month, day, hour, minute, second = 0] = parts;
  const date = new Date(Date.UTC(year, month - 1, day, hour, minute, second));
  if (
    date.getUTCFullYear() !== year ||
    date.getUTCMonth() !== month - 1 ||
    date.getUTCDate() !== day ||
    date.getUTCHours() !== hour ||
    date.getUTCMinutes() !== minute ||
    date.getUTCSeconds() !== second
  )
    fail("Local date and time is invalid");
  return [year, month, day, hour, minute, second];
}

/** Converts a local wall-clock timestamp in an IANA timezone to a UTC instant. */
export function localDateTimeToUtc(value: string, timeZone: string): string {
  let formatter: Intl.DateTimeFormat;
  try {
    formatter = new Intl.DateTimeFormat("en-CA", {
      timeZone,
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
      hour: "2-digit",
      minute: "2-digit",
      second: "2-digit",
      hourCycle: "h23",
    });
  } catch {
    fail("timeZone must be a valid IANA timezone");
  }
  const wanted = localParts(value);
  const naive = Date.UTC(
    wanted[0],
    wanted[1] - 1,
    wanted[2],
    wanted[3],
    wanted[4],
    wanted[5],
  );
  const matches: number[] = [];
  for (let delta = -14 * 60; delta <= 14 * 60; delta += 15) {
    const candidate = naive + delta * 60_000;
    const values = Object.fromEntries(
      formatter
        .formatToParts(candidate)
        .filter((part) => part.type !== "literal")
        .map((part) => [part.type, Number(part.value)]),
    );
    const actual = [
      values["year"],
      values["month"],
      values["day"],
      values["hour"],
      values["minute"],
      values["second"],
    ];
    if (actual.every((part, index) => part === wanted[index]))
      matches.push(candidate);
  }
  if (matches.length === 0)
    fail("Local date and time does not exist in the selected timezone");
  if (matches.length > 1)
    fail("Local date and time is ambiguous in the selected timezone");
  return new Date(matches[0]).toISOString();
}

function intervalMs(
  timing: Extract<ScheduleTiming, { type: "interval" }>,
): number {
  if (!Number.isInteger(timing.every.value) || timing.every.value < 1)
    fail("Interval value must be a positive integer");
  const unitKey = timing.every.unit as keyof typeof UNIT_MS;
  const unit = UNIT_MS[unitKey];
  if (!unit) fail("Interval unit is invalid");
  const result = timing.every.value * unit;
  if (result < UNIT_MS.minutes || result > 365 * UNIT_MS.days)
    fail("Interval must be between one minute and 365 days");
  return result;
}

/** Calculates the first eligible execution time for a schedule definition. */
export function firstRunAt(timing: ScheduleTiming): string {
  return timing.type === "once"
    ? localDateTimeToUtc(timing.runAtLocal, timing.timeZone)
    : localDateTimeToUtc(timing.startsAtLocal, timing.timeZone);
}

function nextRunAt(schedule: ScheduleRecord, now: number): string | undefined {
  if (schedule.timing.type === "once") return undefined;
  const interval = intervalMs(schedule.timing);
  let next = new Date(schedule.nextRunAt!).getTime() + interval;
  if (next <= now) next += (Math.floor((now - next) / interval) + 1) * interval;
  return new Date(next).toISOString();
}

function validatedInput(
  fields: readonly WebhookJsonInputField[],
  input: unknown,
): Record<string, unknown> {
  if (!input || typeof input !== "object" || Array.isArray(input))
    fail("Schedule input must be a JSON object");
  const record = { ...(input as Record<string, unknown>) };
  const allowed = new Set(fields.map((field) => field.name));
  const extra = Object.keys(record).find((key) => !allowed.has(key));
  if (extra) fail(`Unexpected schedule input field '${extra}'`);
  for (const field of fields) {
    if (record[field.name] === undefined && field.default !== undefined)
      record[field.name] = field.default;
    const value = record[field.name];
    if (field.required && (value === undefined || value === ""))
      fail(`Schedule input field '${field.name}' is required`);
    if (value === undefined) continue;
    const type = field.type ?? "text";
    if (type === "number" && typeof value !== "number")
      fail(`Schedule input field '${field.name}' must be a number`);
    if (type === "boolean" && typeof value !== "boolean")
      fail(`Schedule input field '${field.name}' must be a boolean`);
    if (
      ["text", "textarea", "password"].includes(type) &&
      typeof value !== "string"
    )
      fail(`Schedule input field '${field.name}' must be a string`);
    if (
      field.options &&
      !field.options.some((option) => option.value === value)
    )
      fail(`Schedule input field '${field.name}' must use an allowed option`);
  }
  return record;
}

/** Fresh account, workflow and capability authorization from the host. */
export type ScheduleAuthorizationSource = (
  principal: ResourcePrincipal,
  workflow: DiscoveredWorkflow,
) => Promise<{
  active: boolean;
  allowed: boolean;
  grants: readonly CapabilityGrant[];
}>;

class ScheduleAuthorizationError extends FaimulusError {
  constructor(
    code: string,
    message: string,
    category: "dependency" | "forbidden",
  ) {
    super(code, message, category);
  }
}

/** Coordinates the schedule lifecycle and operations. */
export class ScheduleService {
  private timer?: NodeJS.Timeout;
  private ticking = false;
  private workflows: Map<string, DiscoveredWorkflow>;

  constructor(
    private readonly options: {
      discoveredWorkflows: readonly DiscoveredWorkflow[];
      store: ScheduleStore;
      runStore: RunStore;
      asyncRuns: AsyncRunService;
      pollIntervalMs?: number;
      isolateResources?: boolean;
      authorizationSource?: ScheduleAuthorizationSource;
      now?: () => Date;
      log: RuntimeLogger;
    },
  ) {
    this.workflows = new Map(
      options.discoveredWorkflows.map((item) => [item.manifest.id, item]),
    );
  }

  /** Replaces the workflow definitions available to schedules. */
  replaceWorkflows(workflows: readonly DiscoveredWorkflow[]): void {
    this.workflows = new Map(workflows.map((item) => [item.manifest.id, item]));
  }

  /** Performs the descriptors operation for the schedule service. */
  descriptors() {
    return [...this.workflows.values()]
      .filter((workflow) => workflow.manifest.schedule)
      .map((workflow) => ({
        id: workflow.manifest.id,
        name: workflow.manifest.name,
        description: workflow.manifest.description,
        origin: workflow.origin,
        inputFields: workflow.manifest.schedule?.inputSchema?.fields ?? [],
      }));
  }

  /** Returns a workflow that is available to the scheduler. */
  workflow(id: string): DiscoveredWorkflow {
    return this.schedulable(id);
  }

  /** Starts the schedule service and its background processing. */
  start(): void {
    this.timer = setInterval(
      () => this.scheduleTick(),
      this.options.pollIntervalMs ?? 1_000,
    );
    this.timer.unref();
    this.options.log.info(
      { component: "scheduler", workflowCount: this.workflows.size },
      "schedule service started",
    );
    this.scheduleTick();
  }

  /** Stops the schedule service and waits for active work to settle. */
  async stop(): Promise<void> {
    if (this.timer) clearInterval(this.timer);
    while (this.ticking) await new Promise((resolve) => setImmediate(resolve));
    this.options.log.info(
      { component: "scheduler" },
      "schedule service stopped",
    );
  }

  /** Checks the current authority and intersects its grants with the original consent. */
  async authorize(
    workflow: DiscoveredWorkflow,
    principal: ResourcePrincipal,
    consent?: readonly CapabilityGrant[],
  ): Promise<LaunchAuthorization> {
    if (principal.type === "channel")
      throw new ScheduleAuthorizationError(
        "SCHEDULE_PRINCIPAL_INVALID",
        "Schedules require a user or an explicit service identity.",
        "forbidden",
      );
    let decision;
    try {
      decision = await this.options.authorizationSource?.(principal, workflow);
    } catch {
      // Do not surface private upstream errors, response bodies, or credentials.
    }
    if (!decision)
      throw new ScheduleAuthorizationError(
        "SCHEDULE_AUTHORITY_UNAVAILABLE",
        "Current schedule authorization could not be verified.",
        "dependency",
      );
    if (!decision.active || !decision.allowed)
      throw new ScheduleAuthorizationError(
        "SCHEDULE_EXECUTION_DENIED",
        "The account is inactive or is no longer allowed to schedule this workflow.",
        "forbidden",
      );

    const capabilities = workflow.manifest.permissions?.tools ?? [];
    const requestedIds = new Set(
      workflow.manifest.schedule?.authorization?.grants ?? [],
    );
    for (const capability of capabilities)
      if (capability.required) requestedIds.add(capability.id);
    const current = entitledCapabilities(
      capabilities,
      decision.grants.filter((grant) => grant.arguments !== false),
    );
    const entitled = consent ? entitledCapabilities(current, consent) : current;
    if (
      [...requestedIds].some(
        (id) => !entitled.some((capability) => capability.id === id),
      )
    )
      throw new ScheduleAuthorizationError(
        "SCHEDULE_CAPABILITY_DENIED",
        "A required capability no longer has current entitlement and schedule consent.",
        "forbidden",
      );

    return {
      ...launchAuthorization({
        trigger: "schedule",
        principal,
        capabilities: entitled,
        grantIds: [...requestedIds],
      }),
      requireGrants: true,
    };
  }

  /** Creates  through the schedule service. */
  create(values: {
    workflowId: string;
    input: unknown;
    timing: ScheduleTiming;
    enabled: boolean;
    authorization?: LaunchAuthorization;
    interactionRequest: InteractionRequestSettings;
  }): ScheduleRecord {
    const workflow = this.schedulable(values.workflowId);
    const input = validatedInput(
      workflow.manifest.schedule?.inputSchema?.fields ?? [],
      values.input,
    );
    const next = firstRunAt(values.timing);
    if (
      values.timing.type === "once" &&
      new Date(next).getTime() <= this.now().getTime()
    )
      fail("One-time schedules must be in the future");
    if (values.timing.type === "interval") intervalMs(values.timing);
    const owner = this.options.isolateResources
      ? resourceOwner(requirePrincipal(values.authorization?.principal))
      : undefined;
    const schedule = this.options.store.create({
      ...values,
      owner,
      input,
      nextRunAt: next,
    });
    this.options.log.info(
      {
        scheduleId: schedule.id,
        workflowId: schedule.workflowId,
        enabled: schedule.enabled,
        nextRunAt: schedule.nextRunAt,
      },
      "schedule created",
    );
    if (schedule.enabled) this.scheduleTick();
    return schedule;
  }

  /** Updates  through the schedule service. */
  update(
    id: string,
    patch: {
      input?: unknown;
      timing?: ScheduleTiming;
      enabled?: boolean;
      interactionRequest?: InteractionRequestSettings;
    },
  ): ScheduleRecord {
    const current = this.options.store.find(id);
    if (!current) fail("Schedule was not found", "not-found");
    const workflow = this.schedulable(current.workflowId);
    const input = validatedInput(
      workflow.manifest.schedule?.inputSchema?.fields ?? [],
      patch.input ?? current.input,
    );
    const timing = patch.timing ?? current.timing;
    const enabled = patch.enabled ?? current.enabled;
    const interactionRequest =
      patch.interactionRequest ?? current.interactionRequest;
    const next = firstRunAt(timing);
    if (
      timing.type === "once" &&
      enabled &&
      new Date(next).getTime() <= this.now().getTime()
    )
      fail("Enabled one-time schedules must be in the future");
    if (timing.type === "interval") intervalMs(timing);
    const schedule = this.options.store.update(id, {
      input,
      timing,
      enabled,
      nextRunAt: next,
      interactionRequest,
    })!;
    this.options.log.info(
      {
        scheduleId: schedule.id,
        workflowId: schedule.workflowId,
        enabled,
        nextRunAt: schedule.nextRunAt,
      },
      "schedule updated",
    );
    if (enabled) this.scheduleTick();
    return schedule;
  }

  /** Processes one scheduling cycle for the schedule service. */
  async tick(): Promise<void> {
    if (this.ticking) return;
    this.ticking = true;
    try {
      const now = this.now();
      for (const schedule of this.options.store.due(now.toISOString())) {
        if (this.options.isolateResources && !schedule.owner) continue;
        try {
          const workflow = this.workflows.get(schedule.workflowId);
          if (!workflow?.manifest.schedule) {
            const failure: AsyncRunError = {
              code: "SCHEDULE_WORKFLOW_UNAVAILABLE",
              category: "configuration",
              message: "Workflow is missing or no longer allows scheduling.",
            };
            this.options.store.disable(schedule.id, failure);
            this.options.log.warn(
              { scheduleId: schedule.id, workflowId: schedule.workflowId },
              "schedule disabled because workflow is unavailable",
            );
            continue;
          }
          const next = nextRunAt(schedule, now.getTime());
          const active = await this.options.runStore.findActiveByScheduleId(
            schedule.id,
          );
          if (!this.isCurrent(schedule, workflow)) continue;
          if (active.length) {
            this.options.store.markTriggered(schedule.id, {
              nextRunAt: next,
              skipped: true,
            });
            this.options.log.debug(
              {
                scheduleId: schedule.id,
                workflowId: schedule.workflowId,
                activeRunCount: active.length,
                nextRunAt: next,
              },
              "schedule trigger skipped because a run is active",
            );
            continue;
          }
          let authorization = schedule.authorization;
          if (this.options.isolateResources) {
            const principal = requirePrincipal(authorization?.principal);
            if (resourceOwner(principal) !== schedule.owner) continue;
            try {
              authorization = await this.authorize(
                workflow,
                principal,
                authorization?.grants ?? [],
              );
            } catch (error) {
              if (!(error instanceof ScheduleAuthorizationError)) throw error;
              if (this.isCurrent(schedule, workflow))
                this.options.store.markTriggered(schedule.id, {
                  nextRunAt: next,
                  skipped: true,
                  error: describeError(error),
                });
              continue;
            }
            if (!this.isCurrent(schedule, workflow)) continue;
          }
          const values = {
            workflowReference: workflowReferenceKey(workflow),
            input: schedule.input,
            requestId: `schedule:${schedule.id}:${schedule.nextRunAt}`,
            scheduleId: schedule.id,
            scheduledFor: schedule.nextRunAt,
            sourceKey: this.options.isolateResources
              ? JSON.stringify(["schedule", schedule.id, schedule.nextRunAt])
              : undefined,
            permissions: workflow.manifest.permissions?.tools ?? [],
            authorization,
            interactionRequest: schedule.interactionRequest,
          };
          const run = this.options.isolateResources
            ? await this.options.asyncRuns.enqueueWithValidatedCallback(values)
            : await this.options.asyncRuns.enqueue(values);
          if (isDeepStrictEqual(this.options.store.find(schedule.id), schedule))
            this.options.store.markTriggered(schedule.id, {
              nextRunAt: next,
              runId: run.id,
              skipped: false,
            });
          this.options.log.info(
            {
              scheduleId: schedule.id,
              workflowId: schedule.workflowId,
              asyncRunId: run.id,
              scheduledFor: schedule.nextRunAt,
              nextRunAt: next,
            },
            "schedule triggered",
          );
        } catch (error) {
          const failure = describeError(error, {
            code: "SCHEDULE_TRIGGER_FAILED",
            category: "internal",
            message: "The scheduled run could not be queued.",
            includeDiagnostics: true,
          });
          if (isDeepStrictEqual(this.options.store.find(schedule.id), schedule))
            this.options.store.recordError(schedule.id, failure);
          this.options.log.error(
            {
              err: error,
              scheduleId: schedule.id,
              workflowId: schedule.workflowId,
              errorCode: failure.code,
            },
            "schedule trigger failed",
          );
        }
      }
    } finally {
      this.ticking = false;
    }
  }

  private isCurrent(
    schedule: ScheduleRecord,
    workflow: DiscoveredWorkflow,
  ): boolean {
    return (
      this.workflows.get(schedule.workflowId) === workflow &&
      isDeepStrictEqual(this.options.store.find(schedule.id), schedule)
    );
  }

  private schedulable(id: string): DiscoveredWorkflow {
    const workflow = this.workflows.get(id);
    if (!workflow?.manifest.schedule)
      fail("Schedulable workflow was not found", "not-found");
    return workflow;
  }

  private now(): Date {
    return this.options.now?.() ?? new Date();
  }

  private scheduleTick(): void {
    void this.tick().catch((error) =>
      this.options.log.error(
        { err: error, component: "scheduler" },
        "schedule tick failed",
      ),
    );
  }
}
