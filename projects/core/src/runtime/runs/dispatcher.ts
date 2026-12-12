import { createHmac } from "node:crypto";
import dns from "node:dns/promises";
import net from "node:net";
import { interactionQuestions } from "../../workflow/interaction-response";
import type { WorkflowRunResult } from "../../workflow/contracts";
import type {
  AsyncRunRecord,
  InteractionRequestRecord,
  RunStore,
} from "./model";
import { actionableWorkflowError } from "../execution/errors";
import { describeError, FaimulusError } from "../../errors";

export interface AsyncDispatcherLogger {
  debug(context: Record<string, unknown>, message: string): void;
  info(context: Record<string, unknown>, message: string): void;
  warn(context: Record<string, unknown>, message: string): void;
  error(context: Record<string, unknown>, message: string): void;
}

/** Type describing async run execution. */
export type AsyncRunExecution =
  | {
      status: "success" | "failure" | "suspended";
      result: WorkflowRunResult;
      continuationId?: string;
    }
  | { status: "failure"; error: { code: string; message: string } };

/** Data contract describing async execution slot. */
export interface AsyncExecutionSlot {
  release(): void;
  acquire(signal?: AbortSignal): Promise<void>;
}

/** Options used to configure async dispatcher. */
export interface AsyncDispatcherOptions {
  store: RunStore;
  execute(
    run: AsyncRunRecord,
    slot: AsyncExecutionSlot,
  ): Promise<AsyncRunExecution>;
  concurrency?: number;
  ownedOnly?: boolean;
  callbackAllowedHosts?: readonly string[];
  callbackSecret?: string;
  callbackSecretForRun?: (run: AsyncRunRecord) => string | undefined;
  fetch?: typeof fetch;
  resolveHostname?: (hostname: string) => Promise<readonly string[]>;
  retentionDays?: number;
  pollIntervalMs?: number;
  onSettled?(run: AsyncRunRecord): Promise<void>;
  log?: AsyncDispatcherLogger;
}

const MAX_CALLBACK_ATTEMPTS = 5;
const CALLBACK_TIMEOUT_MS = 10_000;
const BACKOFF_MS = [1_000, 5_000, 30_000, 120_000, 600_000];
const silentDispatcherLogger: AsyncDispatcherLogger = {
  debug: () => undefined,
  info: () => undefined,
  warn: () => undefined,
  error: () => undefined,
};

function isPrivateAddress(address: string): boolean {
  if (address.toLowerCase().startsWith("::ffff:"))
    return isPrivateAddress(address.slice(7));
  if (net.isIPv4(address)) {
    const [a, b, c] = address.split(".").map(Number);
    return (
      a === 10 ||
      a === 127 ||
      a === 0 ||
      a >= 224 ||
      (a === 100 && b >= 64 && b <= 127) ||
      (a === 169 && b === 254) ||
      (a === 172 && b >= 16 && b <= 31) ||
      (a === 192 && b === 168) ||
      (a === 192 && b === 0 && (c === 0 || c === 2)) ||
      (a === 198 && (b === 18 || b === 19 || (b === 51 && c === 100))) ||
      (a === 203 && b === 0 && c === 113)
    );
  }
  const normalized = address.toLowerCase();
  return (
    normalized === "::1" ||
    normalized === "::" ||
    normalized.startsWith("fc") ||
    normalized.startsWith("fd") ||
    normalized.startsWith("fe8") ||
    normalized.startsWith("fe9") ||
    normalized.startsWith("fea") ||
    normalized.startsWith("feb") ||
    normalized.startsWith("ff") ||
    normalized.startsWith("2001:db8:")
  );
}

function hostAllowed(hostname: string, allowed: readonly string[]): boolean {
  const host = hostname.toLowerCase();
  return allowed.some((entry) => {
    const rule = entry.trim().toLowerCase();
    return rule.startsWith("*.")
      ? host.endsWith(rule.slice(1)) && host !== rule.slice(2)
      : host === rule;
  });
}

/**
 * Validates a callback URL against the HTTPS, host allowlist, and public-address
 * requirements used to prevent server-side request forgery.
 */
export async function validateCallbackUrl(
  value: string,
  allowedHosts: readonly string[],
  resolveHostname: (hostname: string) => Promise<readonly string[]> = async (
    hostname,
  ) =>
    (await dns.lookup(hostname, { all: true })).map(({ address }) => address),
): Promise<string> {
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    throw new Error("callbackUrl must be a valid URL");
  }
  if (url.protocol !== "https:" || url.username || url.password)
    throw new Error(
      "callbackUrl must be an HTTPS URL without embedded credentials",
    );
  if (!hostAllowed(url.hostname, allowedHosts))
    throw new Error("callbackUrl host is not allowed");
  // Validate every DNS answer: accepting one public answer alongside a private
  // one would leave the request vulnerable to resolver selection and rebinding.
  const addresses = await resolveHostname(url.hostname);
  if (addresses.length === 0 || addresses.some(isPrivateAddress))
    throw new Error("callbackUrl must resolve only to public addresses");
  return url.toString();
}

function callbackPayload(run: AsyncRunRecord): Record<string, unknown> {
  const failedEnvelope =
    run.result?.status === "failure" &&
    run.result.finalEnvelope.status === "failure"
      ? run.result.finalEnvelope.error
      : undefined;
  return {
    event: "workflow.run.completed",
    channelId: run.integrationId,
    channelInstanceId: run.channelInstanceId,
    messageId: run.messageId,
    runId: run.id,
    status: run.status,
    result: run.status === "success" ? run.result : null,
    error: run.error ?? failedEnvelope ?? null,
    finishedAt: run.finishedAt,
  };
}

function callbackHost(value: string): string {
  try {
    return new URL(value).host;
  } catch {
    return "<invalid-host>";
  }
}

/** Implements async dispatcher. */
export class AsyncDispatcher {
  private readonly tasks = new Set<Promise<void>>();
  private readonly slotHolders = new Set<string>();
  private readonly slotWaiters: Array<{
    runId: string;
    resolve: () => void;
    reject: (reason: Error) => void;
    signal?: AbortSignal;
    abort: () => void;
  }> = [];
  private timer?: NodeJS.Timeout;
  private stopped = false;
  private ticking = false;
  private delivery?: Promise<void>;
  private readonly deliveryShutdown = new AbortController();
  private readonly log: AsyncDispatcherLogger;

  constructor(private readonly options: AsyncDispatcherOptions) {
    this.log = options.log ?? silentDispatcherLogger;
  }

  /** Starts the async dispatcher and its background processing. */
  async start(): Promise<void> {
    const recovered = await this.options.store.recoverRunning();
    this.log.info(
      { recoveredRunCount: recovered, concurrency: this.concurrency() },
      "async dispatcher started",
    );
    if (recovered > 0) await this.tick();
    const interval = this.options.pollIntervalMs ?? 250;
    this.timer = setInterval(() => this.wake(), interval);
    this.timer.unref();
    await this.tick();
    this.scheduleDelivery();
  }

  /** Signals the async dispatcher to check for newly available work. */
  wake(): void {
    this.scheduleTick();
    this.scheduleDelivery();
  }

  /** Executes an already running run outside the queue and settles it. */
  async executeInline(run: AsyncRunRecord): Promise<void> {
    const task = this.execute(run, {
      release: () => undefined,
      acquire: async () => undefined,
    }).finally(() => this.tasks.delete(task));
    this.tasks.add(task);
    await task;
  }

  /** Stops the async dispatcher and waits for active work to settle. */
  async stop(): Promise<void> {
    this.stopped = true;
    this.deliveryShutdown.abort();
    if (this.timer) clearInterval(this.timer);
    while (this.ticking) await new Promise((resolve) => setImmediate(resolve));
    while (this.slotWaiters.length) {
      const waiter = this.slotWaiters.shift()!;
      waiter.signal?.removeEventListener("abort", waiter.abort);
      waiter.reject(new Error("Dispatcher stopped"));
    }
    await Promise.allSettled([...this.tasks]);
    await this.delivery;
    this.log.info({}, "async dispatcher stopped");
  }

  private concurrency(): number {
    return Math.max(1, this.options.concurrency ?? 1);
  }

  private releaseSlot(runId: string): void {
    if (!this.slotHolders.delete(runId)) return;
    this.drainSlotWaiters();
    this.wake();
  }

  private acquireSlot(runId: string, signal?: AbortSignal): Promise<void> {
    if (this.slotHolders.has(runId)) return Promise.resolve();
    if (signal?.aborted) return Promise.reject(new Error("Slot wait aborted"));
    return new Promise<void>((resolve, reject) => {
      const waiter = {
        runId,
        resolve,
        reject,
        signal,
        abort: () => undefined,
      };
      waiter.abort = () => {
        const index = this.slotWaiters.indexOf(waiter);
        if (index >= 0) this.slotWaiters.splice(index, 1);
        reject(new Error("Slot wait aborted"));
        this.drainSlotWaiters();
        this.wake();
      };
      signal?.addEventListener("abort", waiter.abort, { once: true });
      this.slotWaiters.push(waiter);
      this.drainSlotWaiters();
    });
  }

  private drainSlotWaiters(): void {
    if (this.stopped) return;
    while (
      this.slotHolders.size < this.concurrency() &&
      this.slotWaiters.length
    ) {
      const waiter = this.slotWaiters.shift()!;
      waiter.signal?.removeEventListener("abort", waiter.abort);
      if (waiter.signal?.aborted) {
        waiter.reject(new Error("Slot wait aborted"));
        continue;
      }
      this.slotHolders.add(waiter.runId);
      waiter.resolve();
    }
  }

  private async tick(): Promise<void> {
    if (this.stopped || this.ticking) return;
    // Both the poll timer and an explicit wake can try to claim work.
    this.ticking = true;
    try {
      this.drainSlotWaiters();
      while (
        this.slotHolders.size < this.concurrency() &&
        this.slotWaiters.length === 0
      ) {
        const run = await this.options.store.claimNext(this.options.ownedOnly);
        if (!run) break;
        this.log.debug(
          { asyncRunId: run.id, workflowReference: run.workflowReference },
          "async run claimed",
        );
        // A workflow may temporarily release its slot while suspended on an
        // external runner or approval, allowing useful work to use the capacity.
        this.slotHolders.add(run.id);
        const slot: AsyncExecutionSlot = {
          release: () => this.releaseSlot(run.id),
          acquire: (signal) => this.acquireSlot(run.id, signal),
        };
        const task = this.execute(run, slot)
          .catch(async (error) => {
            this.log.error(
              { err: error, asyncRunId: run.id },
              "async run settlement failed",
            );
            try {
              await this.options.store.setStatus(run.id, "queued");
              this.log.warn(
                { asyncRunId: run.id },
                "async run requeued after settlement persistence failure",
              );
            } catch (recoveryError) {
              this.log.error(
                { err: recoveryError, asyncRunId: run.id },
                "async run could not be returned to a recoverable state",
              );
            }
          })
          .finally(() => {
            slot.release();
            this.tasks.delete(task);
            this.wake();
          });
        this.tasks.add(task);
      }
    } finally {
      this.ticking = false;
    }
  }

  private scheduleDelivery(): void {
    if (this.stopped || this.delivery) return;
    this.delivery = this.deliverAndPrune()
      .catch((error) =>
        this.log.error({ err: error }, "async callback delivery cycle failed"),
      )
      .finally(() => {
        this.delivery = undefined;
      });
  }

  private async deliverAndPrune(): Promise<void> {
    await this.deliverCallbacks();
    if (this.stopped) return;
    await this.deliverInteractionRequests();
    if (this.stopped) return;
    const before = new Date(
      Date.now() - (this.options.retentionDays ?? 7) * 86_400_000,
    ).toISOString();
    const deleted = await this.options.store.deleteExpired(before);
    if (deleted > 0)
      this.log.info(
        { deletedRunCount: deleted, before },
        "expired async runs deleted",
      );
  }

  private async execute(
    run: AsyncRunRecord,
    slot: AsyncExecutionSlot,
  ): Promise<void> {
    try {
      const execution = await this.options.execute(run, slot);
      await this.options.store.complete(run.id, execution.status, {
        result: "result" in execution ? execution.result : undefined,
        error: "error" in execution ? execution.error : undefined,
        continuationId:
          "continuationId" in execution ? execution.continuationId : undefined,
      });
      this.log.info(
        { asyncRunId: run.id, status: execution.status },
        "async run settled",
      );
    } catch (error) {
      if (error instanceof Error && error.name === "RunCancelledError") {
        await this.options.store.complete(run.id, "cancelled", {});
        this.log.info({ asyncRunId: run.id }, "async run cancelled");
      } else {
        await this.options.store.complete(run.id, "failure", {
          error:
            actionableWorkflowError(error) ??
            describeError(error, {
              code: "WORKFLOW_FAILED",
              category: "internal",
              message: "Workflow could not be loaded or executed.",
              includeDiagnostics: true,
            }),
        });
        this.log.error(
          { err: error, asyncRunId: run.id },
          "async run execution failed unexpectedly",
        );
      }
    }
    const settled = await this.options.store.find(run.id);
    if (settled) await this.options.onSettled?.(settled);
  }

  private async deliverCallbacks(): Promise<void> {
    const runs = await this.options.store.dueCallbacks(
      new Date().toISOString(),
      10,
      this.options.ownedOnly,
    );
    for (const run of runs) {
      if (this.stopped) break;
      if (!this.options.ownedOnly || run.owner) await this.deliverCallback(run);
    }
  }

  private async deliverInteractionRequests(): Promise<void> {
    const requests = await this.options.store.dueInteractionRequestDeliveries(
      new Date().toISOString(),
      10,
      this.options.ownedOnly,
    );
    for (const request of requests) {
      if (this.stopped) break;
      if (!this.options.ownedOnly || request.run.owner)
        await this.deliverInteractionRequest(request);
    }
  }

  /** Bounds DNS and HTTP; shutdown leaves retry state intact. */
  private async attemptDelivery(
    send: (signal: AbortSignal) => Promise<Response>,
  ): Promise<Response> {
    const signal = AbortSignal.any([
      this.deliveryShutdown.signal,
      AbortSignal.timeout(CALLBACK_TIMEOUT_MS),
    ]);
    signal.throwIfAborted();
    let abort: (() => void) | undefined;
    try {
      return await Promise.race([
        new Promise<never>((_, reject) => {
          abort = () => reject(signal.reason);
          signal.addEventListener("abort", abort, { once: true });
        }),
        send(signal),
      ]);
    } finally {
      if (abort) signal.removeEventListener("abort", abort);
    }
  }

  private async deliverInteractionRequest(
    request: InteractionRequestRecord,
  ): Promise<void> {
    const run = request.run;
    const { callbackUrl, integrationId } = run;
    if (!callbackUrl || !integrationId) return;
    const attempts = request.deliveryAttempts + 1;
    try {
      const body = JSON.stringify({
        event: "workflow.interaction-request.required",
        requestId: request.continuationId,
        channelId: run.integrationId,
        channelInstanceId: run.channelInstanceId,
        messageId: run.messageId,
        runId: run.id,
        questions: interactionQuestions(request.checkpoint.request),
        private: request.private,
        broadcasted: request.broadcasted,
        createdAt: request.createdAt,
      });
      const secret = this.options.callbackSecretForRun?.(run);
      if (!secret)
        throw new FaimulusError(
          "CALLBACK_CONFIGURATION_ERROR",
          "Callback signing is not configured.",
          "configuration",
        );
      // Sign the exact bytes sent over the wire so receivers can authenticate
      // the event before parsing or acting on its contents.
      const signature = createHmac("sha256", secret).update(body).digest("hex");
      const response = await this.attemptDelivery((signal) =>
        (this.options.fetch ?? fetch)(callbackUrl, {
          signal,
          method: "POST",
          redirect: "manual",
          body,
          headers: {
            "content-type": "application/json",
            "x-faimulus-event": "workflow.interaction-request.required",
            "x-faimulus-run-id": run.id,
            "x-faimulus-channel": integrationId,
            "x-faimulus-signature": `sha256=${signature}`,
          },
        }),
      );
      void response.body?.cancel().catch(() => undefined);
      if (!response.ok)
        throw new Error(`Callback returned HTTP ${response.status}`);
      await this.options.store.updateInteractionRequestDelivery(
        request.continuationId,
        { status: "delivered", attempts },
      );
      this.log.info(
        {
          asyncRunId: run.id,
          continuationId: request.continuationId,
          attempt: attempts,
          callbackHost: callbackHost(callbackUrl),
        },
        "interaction request callback delivered",
      );
    } catch (error) {
      if (this.stopped) return;
      const exhausted = attempts >= MAX_CALLBACK_ATTEMPTS;
      // Retry state is persisted rather than held by the dispatcher, preserving
      // delivery attempts across restarts and multi-process hand-offs.
      await this.options.store.updateInteractionRequestDelivery(
        request.continuationId,
        {
          status: exhausted ? "failed" : "pending",
          attempts,
          nextAttemptAt: exhausted
            ? undefined
            : new Date(
                Date.now() +
                  BACKOFF_MS[Math.min(attempts - 1, BACKOFF_MS.length - 1)],
              ).toISOString(),
          lastError:
            error instanceof Error
              ? error.message
              : "Interaction request delivery failed",
        },
      );
      this.log.warn(
        {
          err: error,
          asyncRunId: run.id,
          continuationId: request.continuationId,
          attempt: attempts,
          exhausted,
        },
        "interaction request callback delivery failed",
      );
    }
  }

  private async deliverCallback(run: AsyncRunRecord): Promise<void> {
    if (!run.callbackUrl) return;
    const attempts = run.callbackAttempts + 1;
    try {
      const callbackUrl = run.callbackUrl;
      const body = JSON.stringify(callbackPayload(run));
      const secret = run.integrationId
        ? this.options.callbackSecretForRun?.(run)
        : this.options.callbackSecret;
      if (!secret)
        throw new FaimulusError(
          "CALLBACK_CONFIGURATION_ERROR",
          "Callback signing is not configured.",
          "configuration",
        );
      const signature = createHmac("sha256", secret).update(body).digest("hex");
      const response = await this.attemptDelivery(async (signal) => {
        const url = run.integrationId
          ? new URL(callbackUrl).toString()
          : await validateCallbackUrl(
              callbackUrl,
              this.options.callbackAllowedHosts ?? [],
              this.options.resolveHostname,
            );
        signal.throwIfAborted();
        return (this.options.fetch ?? fetch)(url, {
          signal,
          method: "POST",
          redirect: "manual",
          body,
          headers: {
            "content-type": "application/json",
            "x-faimulus-event": "workflow.run.completed",
            "x-faimulus-run-id": run.id,
            ...(run.integrationId
              ? { "x-faimulus-channel": run.integrationId }
              : {}),
            "x-faimulus-signature": `sha256=${signature}`,
          },
        });
      });
      void response.body?.cancel().catch(() => undefined);
      if (!response.ok)
        throw new FaimulusError(
          "CALLBACK_DEPENDENCY_UNAVAILABLE",
          "The callback endpoint rejected delivery.",
          "dependency",
          { cause: new Error(`Callback returned HTTP ${response.status}`) },
        );
      await this.options.store.updateCallback(run.id, {
        status: "delivered",
        attempts,
      });
      this.log.info(
        {
          asyncRunId: run.id,
          attempt: attempts,
          callbackHost: callbackHost(callbackUrl),
        },
        "async run callback delivered",
      );
    } catch (error) {
      if (this.stopped) return;
      const exhausted = attempts >= MAX_CALLBACK_ATTEMPTS;
      const failure = describeError(error, {
        code: exhausted
          ? "CALLBACK_DELIVERY_EXHAUSTED"
          : "CALLBACK_DELIVERY_FAILED",
        category: "dependency",
        message: exhausted
          ? "Callback delivery failed after all retry attempts."
          : "Callback delivery failed and will be retried.",
        includeDiagnostics: true,
      });
      await this.options.store.updateCallback(run.id, {
        status: exhausted ? "failed" : "pending",
        attempts,
        nextAttemptAt: exhausted
          ? undefined
          : new Date(
              Date.now() +
                BACKOFF_MS[Math.min(attempts - 1, BACKOFF_MS.length - 1)],
            ).toISOString(),
        error: failure,
      });
      this.log.warn(
        { err: error, asyncRunId: run.id, attempt: attempts, exhausted },
        "async run callback delivery failed",
      );
    }
  }

  private scheduleTick(): void {
    void this.tick().catch((error) =>
      this.log.error({ err: error }, "async dispatcher tick failed"),
    );
  }
}
