/** Coordinates staged workspace replacement while keeping the public trigger stable. */
export class WorkspaceReloadCoordinator<TSnapshot> {
  private pending?: Promise<TSnapshot>;

  constructor(
    private currentSnapshot: TSnapshot,
    private readonly prepare: () => Promise<TSnapshot>,
    private readonly commit: (snapshot: TSnapshot) => void,
  ) {}

  get snapshot(): TSnapshot {
    return this.currentSnapshot;
  }

  /** Prepares a complete candidate before exposing it to runtime consumers. */
  reload(): Promise<TSnapshot> {
    if (this.pending) return this.pending;
    this.pending = this.prepare()
      .then((candidate) => {
        this.commit(candidate);
        this.currentSnapshot = candidate;
        return candidate;
      })
      .finally(() => {
        this.pending = undefined;
      });
    return this.pending;
  }
}
