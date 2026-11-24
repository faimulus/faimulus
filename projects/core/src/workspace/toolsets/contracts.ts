import type { WorkspaceOrigin } from "../sources";

export interface McpOAuthProvider {
  type: "oauth2";
  dynamicClientRegistration: boolean;
  clientId?: string;
  clientSecret?: string;
  redirectUri?: string;
  authorizationEndpoint?: string;
  tokenEndpoint?: string;
  scopes?: string[];
  authorizationParameters?: Record<string, string>;
}

export interface McpBearerProvider {
  type: "bearer";
  scope: "user";
}

/** Data contract describing MCP streamable HTTP provider. */
export interface McpStreamableHttpProvider {
  type: "mcp-streamable-http";
  endpointUrl: string;
  authToken?: string;
  auth?: McpOAuthProvider | McpBearerProvider;
  startupTimeoutMs?: number;
  requestTimeoutMs?: number;
  allowedTools?: string[];
}

/** Persisted representation of toolset. */
export interface ToolsetRecord {
  name: string;
  label: string;
  description?: string;
  provider: McpStreamableHttpProvider;
  enabled: boolean;
  origin: WorkspaceOrigin;
}

/** Persisted representation of tool policy. */
export interface ToolPolicyRecord {
  toolsetName: string;
  toolName: string;
  action: "allow" | "ask" | "deny";
}

/** Persistence contract for toolset registry. */
export interface ToolsetRegistryStore {
  list(): Promise<ToolsetRecord[]>;
  get(name: string): Promise<ToolsetRecord | undefined>;
  listPolicies(): Promise<ToolPolicyRecord[]>;
  close(): void;
}
