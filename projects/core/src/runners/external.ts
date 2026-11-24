import type { RunWorkflowOptions } from "./built-in";
import type {
  WorkflowDocument,
  WorkflowRunResult,
} from "../workflow/contracts";
import type { WorkflowCapability } from "../permissions/contracts";

/** Serializable runtime services that may be delegated to an external runner. */
export interface RemoteExecutionConfiguration {
  models?: Array<{
    role: string;
    provider: string;
    config: Record<string, unknown>;
  }>;
  http?: {
    policy: {
      allowedHosts?: string[];
      allowedCidrs?: string[];
      allowHttp?: boolean;
      allowedPorts?: number[];
      maxResponseBytes?: number;
      maxRedirects?: number;
    };
    secrets?: Record<string, string>;
  };
  toolsets?: Array<{
    name: string;
    url: string;
    headers?: Record<string, string>;
    startupTimeoutMs?: number;
    requestTimeoutMs?: number;
    allowedTools?: string[];
  }>;
  workflows?: Array<{
    name: string;
    description?: string;
    inputSchema: unknown;
    outputSchema?: unknown;
    workflow: WorkflowDocument;
    permissions?: WorkflowCapability[];
    authorization?: { grants: string[] };
  }>;
}

/** A workflow execution offered to an injected external runner broker. */
export interface ExternalExecutionRequest {
  workflow: WorkflowDocument;
  input: unknown;
  options: RunWorkflowOptions;
}

/**
 * Optional external execution boundary.
 *
 * Returning `undefined` means no external runner accepted the request and the
 * caller must use the built-in runner. Once accepted, failures must be thrown.
 */
export interface ExternalExecutionBroker {
  tryRun(
    request: ExternalExecutionRequest,
  ): Promise<WorkflowRunResult | undefined>;
}
