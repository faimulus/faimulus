import { createToolsetCatalogFromHttpMcp } from "../../toolsets/mcp/http";
import { ToolsetCatalog } from "../../toolsets/catalog";
import { resumeWorkflow, runWorkflow } from "../../runners";
import type { AiModelCatalog } from "../../ai/catalog";
import type { AiProviderRegistry } from "../../ai/provider";
import type {
  HttpRequestPolicy,
  HttpTransport,
  SecretResolver,
} from "../../nodes/http-request";
import type {
  ExternalExecutionBroker,
  RemoteExecutionConfiguration,
} from "../../runners/external";
import type {
  RunWorkflowOptions,
  WorkflowCheckpointStore,
} from "../../runners/built-in";
import type {
  InteractionRequestSettings,
  WorkflowDocument,
  WorkflowRunResult,
} from "../../workflow/contracts";
import type { MemoryCatalog } from "../../memory/catalog";
import type { WorkflowCatalog } from "../../workflow/catalog";
import type {
  LaunchAuthorization,
  PermissionDecision,
  ToolPolicy,
  WorkflowCapability,
} from "../../permissions/contracts";
import type {
  ToolsetRecord,
  ToolsetRegistryStore,
} from "../../workspace/toolsets/contracts";
import type {
  AiModelRegistryStore,
  RemoteAiModelDefinition,
} from "../../workspace/ai/contracts";
import { workflowHooks } from "./logging";
import type { RuntimeLogger } from "../logging";

function toHttpDefinitions(records: readonly ToolsetRecord[]) {
  return records
    .filter((record) => record.enabled)
    .map((record) => ({
      name: record.name,
      url: record.provider.endpointUrl,
      headers:
        record.provider.authToken === undefined
          ? undefined
          : { Authorization: `Bearer ${record.provider.authToken}` },
    }));
}

function toToolPolicies(
  policies: Awaited<ReturnType<ToolsetRegistryStore["listPolicies"]>>,
): Map<string, ToolPolicy> {
  return new Map<string, ToolPolicy>(
    policies.map((policy) => [
      `${policy.toolsetName}/${policy.toolName}`,
      {
        tool: `${policy.toolsetName}/${policy.toolName}`,
        action: policy.action,
      } as ToolPolicy,
    ]),
  );
}

function referencedWorkflowNames(
  workflow: WorkflowDocument,
  permissions: readonly WorkflowCapability[],
): string[] {
  return [
    ...workflow.nodes
      .filter((node) => node.type === "workflow")
      .map((node) => node.workflow),
    ...permissions
      .filter(({ tool }) => tool.startsWith("workflow/"))
      .map(({ tool }) => tool.slice("workflow/".length)),
  ];
}

function collectRemoteWorkflows(
  rootWorkflow: WorkflowDocument,
  rootPermissions: readonly WorkflowCapability[],
  entries: Map<string, import("../../workflow/catalog").WorkflowCatalogEntry>,
): NonNullable<RemoteExecutionConfiguration["workflows"]> {
  const workflows: NonNullable<RemoteExecutionConfiguration["workflows"]> = [];
  const pending = [{ workflow: rootWorkflow, permissions: rootPermissions }];
  const included = new Set<string>();

  while (pending.length > 0) {
    const current = pending.pop()!;
    const names = referencedWorkflowNames(
      current.workflow,
      current.permissions,
    );
    for (const name of names) {
      if (included.has(name)) continue;
      const entry = entries.get(name);
      if (!entry) continue;
      included.add(name);
      workflows.push({ ...entry });
      pending.push({
        workflow: entry.workflow,
        permissions: entry.permissions,
      });
    }
  }

  return workflows;
}

function collectHttpSecretNames(
  rootWorkflow: WorkflowDocument,
  workflows: NonNullable<RemoteExecutionConfiguration["workflows"]>,
): Set<string> {
  const secretNames = new Set<string>();
  for (const document of [
    rootWorkflow,
    ...workflows.map((entry) => entry.workflow),
  ])
    for (const node of document.nodes)
      if (node.type === "http-request") {
        const auth = node.http.auth;
        if (auth?.type === "bearer" || auth?.type === "header")
          secretNames.add(auth.secret);
        else if (auth?.type === "basic") {
          secretNames.add(auth.usernameSecret);
          secretNames.add(auth.passwordSecret);
        }
      }
  return secretNames;
}

async function resolveSecrets(
  names: Iterable<string>,
  secretResolver: SecretResolver,
): Promise<Record<string, string>> {
  return Object.fromEntries(
    await Promise.all(
      [...names].map(async (name) => [
        name,
        await secretResolver.resolve(name),
      ]),
    ),
  );
}

function remoteHttpPolicy(policy: HttpRequestPolicy) {
  return {
    allowedHosts: policy.allowedHosts,
    allowedCidrs: policy.allowedCidrs,
    allowHttp: policy.allowHttp,
    allowedPorts: policy.allowedPorts,
    maxResponseBytes: policy.maxResponseBytes,
    maxRedirects: policy.maxRedirects,
  };
}

/** Creates execution toolset catalog. */
export async function createExecutionToolsetCatalog(
  baseCatalog: ToolsetCatalog,
  registryStore: ToolsetRegistryStore,
) {
  const catalog = new ToolsetCatalog(baseCatalog.entries());
  const records = await registryStore.list();
  const definitions = toHttpDefinitions(records);
  const policies = toToolPolicies(await registryStore.listPolicies());
  if (definitions.length === 0)
    return { catalog, definitions, policies, close: async () => undefined };
  const remote = await createToolsetCatalogFromHttpMcp(definitions);
  for (const [name, toolset] of remote.catalog.entries())
    catalog.register(name, toolset);
  return { catalog, definitions, policies, close: remote.close };
}

/** Options used to configure workflow execution service. */
export interface WorkflowExecutionServiceOptions {
  modelCatalog?: AiModelCatalog;
  aiModelRegistryStore: AiModelRegistryStore;
  aiProviderRegistry: AiProviderRegistry;
  baseToolsetCatalog: ToolsetCatalog;
  toolsetRegistryStore: ToolsetRegistryStore;
  workflowCatalog: WorkflowCatalog;
  workflowCheckpointStore: WorkflowCheckpointStore;
  memoryCatalog?: MemoryCatalog;
  secretResolver: SecretResolver;
  httpPolicy: HttpRequestPolicy;
  httpTransport?: HttpTransport;
  externalExecutionBroker: ExternalExecutionBroker;
  remoteExecutionEnabled: boolean;
  includeWorkflowDiagnostics?: boolean;
}

/** Coordinates the workflow execution lifecycle and operations. */
export class WorkflowExecutionService {
  constructor(private readonly dependencies: WorkflowExecutionServiceOptions) {}

  // Execution service scope: build one execution attempt's runtime dependencies
  // (models/toolsets/policies/remote config). It does not queue, persist, or
  // retry runs; those lifecycle concerns belong to AsyncRunService.
  private async resolveModelCatalog() {
    const modelCatalog =
      this.dependencies.modelCatalog ??
      (await this.dependencies.aiModelRegistryStore.createCatalog(
        this.dependencies.aiProviderRegistry,
      ));
    const remoteModels = this.dependencies.modelCatalog
      ? []
      : await this.dependencies.aiModelRegistryStore.remoteModels();
    return { modelCatalog, remoteModels };
  }

  /** Performs the base options operation for the workflow execution service. */
  async baseOptions(
    log: RuntimeLogger,
    workflow: WorkflowDocument,
    toolsetCatalog: ToolsetCatalog,
    remoteToolsets: RemoteExecutionConfiguration["toolsets"] = [],
    modelCatalog: AiModelCatalog,
    remoteModels: RemoteAiModelDefinition[] = [],
    permissions: readonly WorkflowCapability[] = [],
    authorization?: LaunchAuthorization,
    consentAvailable = true,
    toolPolicies: ReadonlyMap<string, ToolPolicy> = new Map(),
    onPermissionDecision?: (
      decision: PermissionDecision,
      args: Record<string, unknown>,
    ) => unknown | Promise<unknown>,
    sessionId?: string,
    interactionRequest?: InteractionRequestSettings,
  ) {
    return {
      modelCatalog,
      toolsetCatalog,
      workflowCheckpointStore: this.dependencies.workflowCheckpointStore,
      memoryCatalog: this.dependencies.memoryCatalog,
      sessionId,
      workflowCatalog: this.dependencies.workflowCatalog,
      ...workflowHooks(log, workflow, {
        includeDiagnostics: this.dependencies.includeWorkflowDiagnostics,
      }),
      secretResolver: this.dependencies.secretResolver,
      httpPolicy: this.dependencies.httpPolicy,
      httpTransport: this.dependencies.httpTransport,
      externalExecutionBroker: this.dependencies.externalExecutionBroker,
      remoteConfiguration: this.dependencies.remoteExecutionEnabled
        ? await this.remoteConfiguration(
            workflow,
            remoteToolsets,
            remoteModels,
            permissions,
          )
        : undefined,
      permissions,
      authorization,
      consentAvailable,
      toolPolicies,
      onPermissionDecision,
      interactionRequest,
    };
  }

  private async remoteConfiguration(
    rootWorkflow: WorkflowDocument,
    toolsets: RemoteExecutionConfiguration["toolsets"],
    models: RemoteAiModelDefinition[],
    rootPermissions: readonly WorkflowCapability[],
  ): Promise<RemoteExecutionConfiguration> {
    const policy = this.dependencies.httpPolicy;
    const entries = new Map(this.dependencies.workflowCatalog.entries());
    const workflows = collectRemoteWorkflows(
      rootWorkflow,
      rootPermissions,
      entries,
    );
    const secretNames = collectHttpSecretNames(rootWorkflow, workflows);
    const secrets = await resolveSecrets(
      secretNames,
      this.dependencies.secretResolver,
    );
    return {
      models,
      http: {
        policy: remoteHttpPolicy(policy),
        secrets,
      },
      toolsets,
      workflows,
    };
  }

  /** Performs the with catalog operation for the workflow execution service. */
  async withCatalog<T>(
    execute: (
      catalog: ToolsetCatalog,
      remoteToolsets: NonNullable<RemoteExecutionConfiguration["toolsets"]>,
      modelCatalog: AiModelCatalog,
      remoteModels: RemoteAiModelDefinition[],
      toolPolicies: ReadonlyMap<string, ToolPolicy>,
    ) => Promise<T>,
  ): Promise<T> {
    // Build a per-attempt merged toolset catalog, including dynamic remote MCP
    // toolsets, and close remote clients when the attempt is finished.
    const executionCatalog = await createExecutionToolsetCatalog(
      this.dependencies.baseToolsetCatalog,
      this.dependencies.toolsetRegistryStore,
    );
    try {
      const { modelCatalog, remoteModels } = await this.resolveModelCatalog();
      return await execute(
        executionCatalog.catalog,
        executionCatalog.definitions,
        modelCatalog,
        remoteModels,
        executionCatalog.policies,
      );
    } finally {
      await executionCatalog.close();
    }
  }

  /** Runs one operation through the workflow execution service. */
  async run(
    workflow: WorkflowDocument,
    input: unknown,
    log: RuntimeLogger,
    permissions: readonly WorkflowCapability[] = [],
    authorization?: LaunchAuthorization,
    consentAvailable = true,
    onPermissionDecision?: (
      decision: PermissionDecision,
      args: Record<string, unknown>,
    ) => unknown | Promise<unknown>,
    sessionId?: string,
  ): Promise<WorkflowRunResult> {
    return this.withCatalog(
      async (
        catalog,
        remoteToolsets,
        modelCatalog,
        remoteModels,
        toolPolicies,
      ) =>
        runWorkflow(
          workflow,
          input,
          await this.baseOptions(
            log,
            workflow,
            catalog,
            remoteToolsets,
            modelCatalog,
            remoteModels,
            permissions,
            authorization,
            consentAvailable,
            toolPolicies,
            onPermissionDecision,
            sessionId,
          ),
        ),
    );
  }

  /** Performs the resume operation for the workflow execution service. */
  async resume(
    continuationId: string,
    input: unknown,
    options: Pick<
      RunWorkflowOptions,
      "beforeNode" | "onNodeStart" | "onNodeEnd" | "sequential"
    > = {},
  ) {
    return this.withCatalog(
      (catalog, _remoteToolsets, modelCatalog, _remoteModels, toolPolicies) =>
        resumeWorkflow(continuationId, input, {
          modelCatalog,
          toolsetCatalog: catalog,
          workflowCheckpointStore: this.dependencies.workflowCheckpointStore,
          memoryCatalog: this.dependencies.memoryCatalog,
          workflowCatalog: this.dependencies.workflowCatalog,
          secretResolver: this.dependencies.secretResolver,
          httpPolicy: this.dependencies.httpPolicy,
          httpTransport: this.dependencies.httpTransport,
          toolPolicies,
          ...options,
        }),
    );
  }
}
