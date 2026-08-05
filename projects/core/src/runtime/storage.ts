import type { WorkflowCheckpointStore } from "../runners/built-in";
import type { AuthorizationStore } from "./authorization/store";
import type { ChannelStore } from "./channels/store";
import type { ApplicationEventStore } from "./events/application";
import type { RuntimeLeaseStore } from "./leases";
import type { RunStore } from "./runs/model";
import type { ScheduleStore } from "./schedule/store";

/** Stores required by the reusable host runtime. */
export interface RuntimeStores {
  runs: RunStore;
  checkpoints: WorkflowCheckpointStore;
  schedules: ScheduleStore;
  authorization: AuthorizationStore;
  channels?: ChannelStore;
  leases: RuntimeLeaseStore;
  applicationEvents: ApplicationEventStore;
}

/** Runtime stores with explicit aggregate resource ownership. */
export interface RuntimeStorage extends RuntimeStores {
  close(): void | Promise<void>;
}
