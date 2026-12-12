import type { RuntimeLogger } from "../runtime/logging";

export interface BackgroundService {
  start(): void | Promise<void>;
  stop(): void | Promise<void>;
}

export type ApplicationResource = () => void | Promise<void>;

/** Owns application service startup, rollback, and resource shutdown. */
export class ApplicationLifecycle {
  private readonly startedServices: BackgroundService[] = [];
  private starting?: Promise<void>;
  private closing?: Promise<void>;

  constructor(
    private readonly services: readonly BackgroundService[],
    private readonly resources: readonly ApplicationResource[],
    private readonly logger: RuntimeLogger,
  ) {}

  start(): Promise<void> {
    if (this.closing)
      return Promise.reject(new Error("Application is closing or closed."));
    return (this.starting ??= Promise.resolve().then(() =>
      this.startServices(),
    ));
  }

  private async startServices(): Promise<void> {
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

  close(prepare?: ApplicationResource): Promise<void> {
    return (this.closing ??= Promise.resolve().then(() =>
      this.closeResources(prepare),
    ));
  }

  private async closeResources(prepare?: ApplicationResource): Promise<void> {
    // Startup owns rollback on failure; shutdown still owns the resources.
    await this.starting?.catch(() => undefined);
    const failures: unknown[] = [];
    try {
      await prepare?.();
    } catch (error) {
      failures.push(error);
      this.logger.error(
        { err: error },
        "application shutdown preparation failed",
      );
    }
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
    this.logger.info({}, "application closed");
    if (failures.length)
      throw new AggregateError(failures, "Application shutdown failed");
  }
}
