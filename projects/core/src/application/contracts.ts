import type { ChannelDriverDefinition, JsonObject } from "@faimulus/driver-sdk";
import type { AiModelCatalog } from "../ai/catalog";
import type { AiProviderRegistry } from "../ai/provider";
import type {
  LoadedWorkspaceDrivers,
  WorkspaceDriverIssue,
} from "../drivers/workspace-drivers";
import type { MemoryDriverRegistry } from "../memory/driver";
import type {
  HttpRequestPolicy,
  HttpTransport,
  SecretResolver,
} from "../nodes/http-request";
import type { WorkflowCheckpointStore } from "../runners/built-in";
import type { ExternalExecutionBroker } from "../runners/external";
import type { ToolsetCatalog } from "../toolsets/catalog";
import type {
  DiscoveredWorkflow,
  WorkflowDiscoveryIssue,
} from "../workflow/manifest";
import type { WorkflowRunResult } from "../workflow/contracts";
import type { AiModelRegistryStore } from "../workspace/ai/contracts";
import type { WorkspaceConfigurationStore } from "../workspace/configuration";
import type { MemoryRegistryStore } from "../workspace/memory/contracts";
import type { ToolsetRegistryStore } from "../workspace/toolsets/contracts";
import type { BackgroundService } from "./lifecycle";
import type {
  AuthorizationStore,
  ConfiguredApiKey,
} from "../runtime/authorization/store";
import type { ChannelIntegrationRegistry } from "../runtime/channels/integrations";
import type { LocalFaimulusClient } from "../runtime/channels/faimulus-client";
import type { ChannelRuntime } from "../runtime/channels/runtime";
import type { ChannelAccountLinks } from "../runtime/channels/account-links";
import type { ChannelStore } from "../runtime/channels/store";
import type {
  ApplicationEventJournal,
  ApplicationEventStore,
} from "../runtime/events/application";
import type { RunEventBus } from "../runtime/events/run-events";
import type { WorkflowExecutionService } from "../runtime/execution/service";
import type { WorkflowLaunchService } from "../runtime/execution/launch-service";
import type { RuntimeLeaseStore } from "../runtime/leases";
import type { RuntimeLogger } from "../runtime/logging";
import type { RunStore } from "../runtime/runs/model";
import type { AsyncRunService } from "../runtime/runs/service";
import type {
  ScheduleService,
  ScheduleAuthorizationSource,
} from "../runtime/schedule/service";
import type { ScheduleStore } from "../runtime/schedule/store";
import type { RuntimeStores } from "../runtime/storage";
import type { McpOAuthService } from "../runtime/toolsets/mcp/oauth";
import type { Environment } from "../utils/yaml";
import type { WorkspaceSource } from "../workspace/sources";

export interface CreateFaimulusApplicationOptions {
  workspaceSources?: readonly WorkspaceSource[];
  runDataDir?: string;
  environment?: Environment;
  workspaceDiscoveryMode?: "strict" | "degraded";
  externalExecutionBroker?: ExternalExecutionBroker;
  aiProviderRegistry?: AiProviderRegistry;
  memoryDriverRegistry?: MemoryDriverRegistry;
  channelSecretKey?: string;
  runDatabaseFile?: string;
  configDatabaseFile?: string;
  channelDataFile?: string;
  mcpOAuthDatabaseFile?: string;
  mcpOAuthEncryptionKey?: string;
  mcpOAuthRedirectUri?: string;
  apiKeys?: readonly ConfiguredApiKey[];
  isolateResources?: boolean;
  scheduleAuthorizationSource?: ScheduleAuthorizationSource;
  logger?: RuntimeLogger;
  onDriverIssue?: (issue: WorkspaceDriverIssue) => void;
  modelCatalog?: AiModelCatalog;
  aiModelRegistryStore?: AiModelRegistryStore;
  toolsetCatalog?: ToolsetCatalog;
  toolsetRegistryStore?: ToolsetRegistryStore;
  memoryRegistryStore?: MemoryRegistryStore;
  secretResolver?: SecretResolver;
  httpPolicy?: HttpRequestPolicy;
  httpTransport?: HttpTransport;
  runStore?: RunStore;
  checkpointStore?: WorkflowCheckpointStore;
  scheduleStore?: ScheduleStore;
  authorizationStore?: AuthorizationStore;
  channelStore?: ChannelStore;
  leaseStore?: RuntimeLeaseStore;
  applicationEventStore?: ApplicationEventStore;
  asyncConcurrency?: number;
  callbackAllowedHosts?: readonly string[];
  callbackSecret?: string;
  callbackFetch?: typeof fetch;
  callbackResolveHostname?: (hostname: string) => Promise<readonly string[]>;
  runRetentionDays?: number;
  channelIntegrationRegistry?: ChannelIntegrationRegistry;
  channelDrivers?: readonly ChannelDriverDefinition[];
  channelId?: string;
  channelDataDir?: string;
  workspaceDriverDependencyRoot?: string;
  backgroundServices?: readonly BackgroundService[];
  /** Applies host-side grants before publishing a reload; throwing aborts it. */
  beforeWorkflowsReloaded?: (workflows: readonly DiscoveredWorkflow[]) => void;
  onWorkflowsReloaded?: (workflows: readonly DiscoveredWorkflow[]) => void;
}

/** Shared Node application used by HTTP and other local adapters. */
export interface FaimulusApplication {
  readonly workspaceSources: readonly WorkspaceSource[];
  readonly runDataDir: string;
  readonly discoveredWorkflows: readonly DiscoveredWorkflow[];
  readonly drivers: LoadedWorkspaceDrivers;
  readonly discoveryIssues: readonly WorkspaceDiscoveryIssue[];
  readonly configuration: WorkspaceConfigurationStore;
  readonly aiProviders: AiProviderRegistry;
  readonly memoryDrivers: MemoryDriverRegistry;
  readonly execution: WorkflowExecutionService;
  readonly launches: WorkflowLaunchService;
  readonly asyncRuns: AsyncRunService;
  readonly scheduler: ScheduleService;
  readonly channelRuntime?: ChannelRuntime;
  readonly channelAccountLinks?: ChannelAccountLinks;
  readonly channelClient?: LocalFaimulusClient;
  readonly channelIntegrations: ChannelIntegrationRegistry;
  readonly mcpOAuth?: McpOAuthService;
  readonly channelId: string;
  readonly events: {
    runs: RunEventBus;
    application: ApplicationEventJournal;
  };
  readonly stores: RuntimeStores & {
    aiModels: AiModelRegistryStore;
    memories: MemoryRegistryStore;
    toolsets: ToolsetRegistryStore;
    configuration: WorkspaceConfigurationStore;
  };
  workspace: {
    /** Reloads workspace workflows, configuration, and drivers. */
    reload(): Promise<readonly DiscoveredWorkflow[]>;
  };
  workflows: {
    list(): readonly DiscoveredWorkflow[];
    reload(): Promise<readonly DiscoveredWorkflow[]>;
    get(id: string): DiscoveredWorkflow;
    run(id: string, input: unknown): Promise<WorkflowRunResult>;
    enqueue(id: string, input: unknown): Promise<unknown>;
  };
  interactions: {
    list(): Promise<unknown[]>;
    respond(id: string, response: unknown): Promise<unknown>;
  };
  start(): Promise<void>;
  close(): Promise<void>;
}

export type WorkspaceDiscoveryIssue =
  | { kind: "workflow"; issue: WorkflowDiscoveryIssue }
  | { kind: "driver"; issue: WorkspaceDriverIssue };

export type ChannelConfigurationInput = {
  id: string;
  type: string;
  enabled: boolean;
  config: JsonObject;
};
