/** Coordinates staged workspace replacement while keeping the public trigger stable. */
export class WorkspaceReloadCoordinator<TSnapshot, TScope = undefined> {
  private pending?: { scope: TScope | undefined; promise: Promise<TSnapshot> };
  private closed = false;

  constructor(
    private currentSnapshot: TSnapshot,
    private readonly prepare: (
      scope: TScope | undefined,
      current: TSnapshot,
    ) => Promise<TSnapshot>,
    private readonly commit: (snapshot: TSnapshot) => void,
    private readonly onPublished?: (snapshot: TSnapshot) => void,
    private readonly transition?: (
      candidate: TSnapshot,
      publish: () => void,
    ) => Promise<void>,
  ) {}

  get snapshot(): TSnapshot {
    return this.currentSnapshot;
  }

  get reloading(): boolean {
    return this.pending !== undefined;
  }

  /** Prepares a complete candidate before exposing it to runtime consumers. */
  reload(scope?: TScope): Promise<TSnapshot> {
    if (this.closed)
      return Promise.reject(new Error("Workspace reload is closed."));
    if (this.pending && this.pending.scope === scope)
      return this.pending.promise;
    const prepare = () => this.prepare(scope, this.currentSnapshot);
    const previous = this.pending?.promise ?? Promise.resolve();
    const promise = previous
      .then(prepare, prepare)
      .then(async (candidate) => {
        const publish = () => {
          this.commit(candidate);
          this.currentSnapshot = candidate;
          this.onPublished?.(candidate);
        };
        if (this.transition) await this.transition(candidate, publish);
        else publish();
        return candidate;
      })
      .finally(() => {
        if (this.pending?.promise === promise) this.pending = undefined;
      });
    this.pending = { scope, promise };
    return promise;
  }

  /** Stops accepting reloads and lets already accepted reloads finish. */
  async close(): Promise<void> {
    this.closed = true;
    await this.pending?.promise.catch(() => undefined);
  }
}
