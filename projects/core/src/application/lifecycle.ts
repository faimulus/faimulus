import type { RuntimeLogger } from "../runtime/logging";

export interface BackgroundService {
  start(): void | Promise<void>;
  stop(): void | Promise<void>;
}

export type ApplicationResource = () => void | Promise<void>;

/** Owns application service startup, rollback, and resource shutdown. */
export class ApplicationLifecycle {
  private readonly startedServices: BackgroundService[] = [];
  private resourcesClosed = false;

  constructor(
    private readonly services: readonly BackgroundService[],
    private readonly resources: readonly ApplicationResource[],
    private readonly logger: RuntimeLogger,
  ) {}

  async start(): Promise<void> {
    if (this.startedServices.length) return;
    try {
      for (const service of this.services) {
        await service.start();
        this.startedServices.push(service);
      }
    } catch (error) {
      this.logger.error(
        { err: error },
        "application background service failed to start",
      );
      const failures: unknown[] = [error];
      for (const service of this.startedServices.splice(0).reverse())
        try {
          await service.stop();
        } catch (stopError) {
          failures.push(stopError);
          this.logger.error(
            { err: stopError },
            "background service rollback failed",
          );
        }
      throw failures.length === 1
        ? error
        : new AggregateError(failures, "Background service startup failed");
    }
    this.logger.info(
      { serviceCount: this.startedServices.length },
      "application background services started",
    );
  }

  async close(): Promise<void> {
    if (this.resourcesClosed) return;
    const failures: unknown[] = [];
    for (const service of this.startedServices.splice(0).reverse())
      try {
        await service.stop();
      } catch (error) {
        failures.push(error);
        this.logger.error({ err: error }, "background service failed to stop");
      }
    for (const close of [...this.resources].reverse())
      try {
        await close();
      } catch (error) {
        failures.push(error);
        this.logger.error(
          { err: error },
          "application resource failed to close",
        );
      }
    this.resourcesClosed = true;
    this.logger.info({}, "application closed");
    if (failures.length)
      throw new AggregateError(failures, "Application shutdown failed");
  }
}
