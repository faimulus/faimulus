import type {
  McpStreamableHttpProvider,
  ToolPolicyRecord,
  ToolsetRecord,
  ToolsetRegistryStore,
} from "./contracts";
import type { Environment } from "../../utils/yaml";
import {
  loadWorkspaceCollection,
  workspaceDocument,
  type WorkspaceSource,
} from "../sources";

interface ToolsetConfiguration {
  label: string;
  description?: string;
  provider: McpStreamableHttpProvider;
  enabled: boolean;
  policies: Record<string, ToolPolicyRecord["action"]>;
}

const NAME_PATTERN = /^[a-z][a-z0-9_-]{0,62}$/;
const POLICY_ACTIONS = new Set<ToolPolicyRecord["action"]>([
  "allow",
  "ask",
  "deny",
]);

/** Persists and retrieves workspace toolset registry data. */
export class WorkspaceToolsetRegistryStore implements ToolsetRegistryStore {
  private constructor(
    private readonly records: readonly ToolsetRecord[],
    private readonly policies: readonly ToolPolicyRecord[],
  ) {}

  /** Performs the load operation for the workspace toolset registry store. */
  static async load(
    workspaceSources: readonly WorkspaceSource[],
    environment: Environment = {},
  ): Promise<WorkspaceToolsetRegistryStore> {
    const configFilename = "toolsets.yaml";
    const configurationEntries = await loadWorkspaceCollection(
      workspaceSources,
      configFilename,
      "toolsets",
      environment,
    );
    const document = workspaceDocument("toolsets", configurationEntries);
    const configurations = parseToolsets(document, configFilename);
    const records: ToolsetRecord[] = [];
    const policies: ToolPolicyRecord[] = [];
    for (const [name, toolset] of configurations) {
      records.push({
        name,
        label: toolset.label,
        ...(toolset.description ? { description: toolset.description } : {}),
        provider: structuredClone(toolset.provider),
        enabled: toolset.enabled,
        origin: configurationEntries.get(name)!.origin,
      });
      for (const [toolName, action] of Object.entries(toolset.policies))
        policies.push({ toolsetName: name, toolName, action });
    }
    return new WorkspaceToolsetRegistryStore(records, policies);
  }

  /** Returns all entries currently visible to the workspace toolset registry store. */
  async list(): Promise<ToolsetRecord[]> {
    return this.records.map((record) => structuredClone(record));
  }

  /** Returns the requested entry from the workspace toolset registry store. */
  async get(name: string): Promise<ToolsetRecord | undefined> {
    const record = this.records.find((entry) => entry.name === name);
    return record ? structuredClone(record) : undefined;
  }

  /** Returns policies available to the workspace toolset registry store. */
  async listPolicies(): Promise<ToolPolicyRecord[]> {
    return this.policies.map((policy) => structuredClone(policy));
  }

  /** Releases resources owned by the workspace toolset registry store. */
  close(): void {}
}

function parseToolsets(
  value: unknown,
  filename: string,
): Map<string, ToolsetConfiguration> {
  const root = requireObject(value, filename, "$", "must be an object");
  requireKeys(root, ["version", "toolsets"], filename, "$");
  if (root.version !== 1) invalid(filename, "$.version", "must equal 1");
  const rawToolsets = requireObject(
    root.toolsets,
    filename,
    "$.toolsets",
    "must be an object",
  );
  const result = new Map<string, ToolsetConfiguration>();
  for (const [name, raw] of Object.entries(rawToolsets)) {
    validateToolsetName(name, filename, `$.toolsets.${name}`);
    const entry = requireObject(
      raw,
      filename,
      `$.toolsets.${name}`,
      "must be an object",
    );
    requireAllowedKeys(
      entry,
      ["label", "description", "provider", "enabled", "policies"],
      filename,
      `$.toolsets.${name}`,
    );
    requirePresentKeys(
      entry,
      ["label", "provider", "enabled", "policies"],
      filename,
      `$.toolsets.${name}`,
    );
    if (typeof entry.label !== "string" || !entry.label.trim())
      invalid(
        filename,
        `$.toolsets.${name}.label`,
        "must be a non-empty string",
      );
    if (
      entry.description !== undefined &&
      (typeof entry.description !== "string" || !entry.description.trim())
    )
      invalid(
        filename,
        `$.toolsets.${name}.description`,
        "must be a non-empty string",
      );
    result.set(name, {
      label: entry.label.trim(),
      ...(typeof entry.description === "string"
        ? { description: entry.description.trim() }
        : {}),
      provider: parseProvider(
        entry.provider,
        filename,
        `$.toolsets.${name}.provider`,
      ),
      enabled: parseEnabled(
        entry.enabled,
        filename,
        `$.toolsets.${name}.enabled`,
      ),
      policies: parsePolicies(
        entry.policies,
        filename,
        `$.toolsets.${name}.policies`,
      ),
    });
  }
  return result;
}

function validateToolsetName(
  name: string,
  filename: string,
  configurationPath: string,
): void {
  if (!NAME_PATTERN.test(name))
    invalid(filename, configurationPath, "toolset name is invalid");
  if (name.includes("/"))
    invalid(filename, configurationPath, "toolset name must be slash-free");
  if (name === "workflow")
    invalid(filename, configurationPath, "toolset name 'workflow' is reserved");
}

function parseProvider(
  value: unknown,
  filename: string,
  configurationPath: string,
): McpStreamableHttpProvider {
  const provider = requireObject(
    value,
    filename,
    configurationPath,
    "must be an object",
  );
  requireAllowedKeys(
    provider,
    [
      "type",
      "endpointUrl",
      "authToken",
      "auth",
      "startupTimeoutMs",
      "requestTimeoutMs",
      "allowedTools",
    ],
    filename,
    configurationPath,
  );
  requirePresentKeys(
    provider,
    ["type", "endpointUrl"],
    filename,
    configurationPath,
  );
  if (provider.type !== "mcp-streamable-http")
    invalid(
      filename,
      `${configurationPath}.type`,
      `unsupported toolset provider '${String(provider.type)}'`,
    );
  if (typeof provider.endpointUrl !== "string" || !provider.endpointUrl.trim())
    invalid(
      filename,
      `${configurationPath}.endpointUrl`,
      "must be a non-empty string",
    );
  let parsedUrl: URL;
  try {
    parsedUrl = new URL(provider.endpointUrl.trim());
  } catch (error) {
    invalid(filename, `${configurationPath}.endpointUrl`, errorMessage(error));
  }
  if (!["http:", "https:"].includes(parsedUrl.protocol))
    invalid(
      filename,
      `${configurationPath}.endpointUrl`,
      "must use http or https",
    );
  if (
    provider.authToken !== undefined &&
    typeof provider.authToken !== "string"
  )
    invalid(filename, `${configurationPath}.authToken`, "must be a string");
  const authToken =
    typeof provider.authToken === "string"
      ? provider.authToken.trim() || undefined
      : undefined;
  let auth: McpStreamableHttpProvider["auth"];
  if (provider.auth !== undefined) {
    const configuredAuth = requireObject(
      provider.auth,
      filename,
      `${configurationPath}.auth`,
      "must be an object",
    );
    if (configuredAuth.type === "bearer") {
      requireKeys(
        configuredAuth,
        ["type", "scope"],
        filename,
        `${configurationPath}.auth`,
      );
      if (configuredAuth.scope !== "user")
        invalid(filename, `${configurationPath}.auth.scope`, "must equal user");
      if (provider.authToken !== undefined)
        invalid(
          filename,
          `${configurationPath}.auth`,
          "cannot be combined with authToken",
        );
      auth = { type: "bearer", scope: "user" };
    } else {
      requireAllowedKeys(
        configuredAuth,
        [
          "type",
          "dynamicClientRegistration",
          "clientId",
          "clientSecret",
          "redirectUri",
          "authorizationEndpoint",
          "tokenEndpoint",
          "scopes",
          "authorizationParameters",
        ],
        filename,
        `${configurationPath}.auth`,
      );
      requirePresentKeys(
        configuredAuth,
        ["type", "dynamicClientRegistration"],
        filename,
        `${configurationPath}.auth`,
      );
      if (configuredAuth.type !== "oauth2")
        invalid(
          filename,
          `${configurationPath}.auth.type`,
          "must equal oauth2",
        );
      if (typeof configuredAuth.dynamicClientRegistration !== "boolean")
        invalid(
          filename,
          `${configurationPath}.auth.dynamicClientRegistration`,
          "must be a boolean",
        );
      if (provider.authToken !== undefined)
        invalid(
          filename,
          `${configurationPath}.auth`,
          "cannot be combined with authToken",
        );
      const optionalString = (key: string): string | undefined => {
        const value = configuredAuth[key];
        if (value === undefined) return undefined;
        if (typeof value !== "string")
          invalid(
            filename,
            configurationPath + ".auth." + key,
            "must be a string",
          );
        return value.trim() || undefined;
      };
      const clientId = optionalString("clientId");
      const clientSecret = optionalString("clientSecret");
      const redirectUri = optionalString("redirectUri");
      const authorizationEndpoint = optionalString("authorizationEndpoint");
      const tokenEndpoint = optionalString("tokenEndpoint");
      if (
        (authorizationEndpoint === undefined) !==
        (tokenEndpoint === undefined)
      )
        invalid(
          filename,
          configurationPath + ".auth",
          "authorizationEndpoint and tokenEndpoint must be configured together",
        );
      let scopes: string[] | undefined;
      if (configuredAuth.scopes !== undefined) {
        if (
          !Array.isArray(configuredAuth.scopes) ||
          configuredAuth.scopes.some(
            (scope) => typeof scope !== "string" || !scope.trim(),
          )
        )
          invalid(
            filename,
            configurationPath + ".auth.scopes",
            "must be an array of non-empty strings",
          );
        scopes = (configuredAuth.scopes as string[]).map((scope) =>
          scope.trim(),
        );
      }
      let authorizationParameters: Record<string, string> | undefined;
      if (configuredAuth.authorizationParameters !== undefined) {
        const parameters = requireObject(
          configuredAuth.authorizationParameters,
          filename,
          configurationPath + ".auth.authorizationParameters",
          "must be an object",
        );
        authorizationParameters = {};
        for (const [key, value] of Object.entries(parameters)) {
          if (
            !key ||
            typeof value !== "string" ||
            [
              "response_type",
              "client_id",
              "redirect_uri",
              "code_challenge",
              "code_challenge_method",
              "state",
              "resource",
              "scope",
            ].includes(key)
          )
            invalid(
              filename,
              configurationPath + ".auth.authorizationParameters." + key,
              "must be a string and cannot override a managed OAuth parameter",
            );
          authorizationParameters[key] = value;
        }
      }
      if (
        configuredAuth.dynamicClientRegistration &&
        (clientId || clientSecret || authorizationEndpoint || tokenEndpoint)
      )
        invalid(
          filename,
          configurationPath + ".auth",
          "static OAuth client fields cannot be combined with dynamicClientRegistration",
        );
      auth = {
        type: "oauth2",
        dynamicClientRegistration: configuredAuth.dynamicClientRegistration,
        ...(clientId ? { clientId } : {}),
        ...(clientSecret ? { clientSecret } : {}),
        ...(redirectUri ? { redirectUri } : {}),
        ...(authorizationEndpoint ? { authorizationEndpoint } : {}),
        ...(tokenEndpoint ? { tokenEndpoint } : {}),
        ...(scopes ? { scopes } : {}),
        ...(authorizationParameters ? { authorizationParameters } : {}),
      };
    }
  }
  const timeout = (key: "startupTimeoutMs" | "requestTimeoutMs") => {
    const value = provider[key];
    if (value === undefined) return undefined;
    if (
      !Number.isInteger(value) ||
      (value as number) < 1 ||
      (value as number) > 300_000
    )
      invalid(
        filename,
        `${configurationPath}.${key}`,
        "must be an integer from 1 to 300000",
      );
    return value as number;
  };
  let allowedTools: string[] | undefined;
  if (provider.allowedTools !== undefined) {
    if (
      !Array.isArray(provider.allowedTools) ||
      provider.allowedTools.some(
        (tool) =>
          typeof tool !== "string" || !tool.trim() || tool.includes("/"),
      ) ||
      new Set(provider.allowedTools).size !== provider.allowedTools.length
    )
      invalid(
        filename,
        `${configurationPath}.allowedTools`,
        "must be a unique array of non-empty tool names",
      );
    allowedTools = (provider.allowedTools as string[]).map((tool) =>
      tool.trim(),
    );
  }
  return {
    type: "mcp-streamable-http",
    endpointUrl: provider.endpointUrl.trim(),
    authToken,
    auth,
    ...(timeout("startupTimeoutMs")
      ? { startupTimeoutMs: timeout("startupTimeoutMs") }
      : {}),
    ...(timeout("requestTimeoutMs")
      ? { requestTimeoutMs: timeout("requestTimeoutMs") }
      : {}),
    ...(allowedTools ? { allowedTools } : {}),
  };
}

function parseEnabled(
  value: unknown,
  filename: string,
  configurationPath: string,
): boolean {
  if (typeof value !== "boolean")
    invalid(filename, configurationPath, "must be a boolean");
  return value;
}

function parsePolicies(
  value: unknown,
  filename: string,
  configurationPath: string,
): Record<string, ToolPolicyRecord["action"]> {
  const policies = requireObject(
    value,
    filename,
    configurationPath,
    "must be an object",
  );
  const result: Record<string, ToolPolicyRecord["action"]> = {};
  for (const [toolName, action] of Object.entries(policies)) {
    if (!toolName || toolName.includes("/"))
      invalid(
        filename,
        `${configurationPath}.${toolName}`,
        "tool name must be a non-empty slash-free string",
      );
    if (
      typeof action !== "string" ||
      !POLICY_ACTIONS.has(action as ToolPolicyRecord["action"])
    )
      invalid(
        filename,
        `${configurationPath}.${toolName}`,
        "must be one of allow, ask, or deny",
      );
    result[toolName] = action as ToolPolicyRecord["action"];
  }
  return result;
}

function requireObject(
  value: unknown,
  filename: string,
  configurationPath: string,
  message: string,
): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value))
    invalid(filename, configurationPath, message);
  return value as Record<string, unknown>;
}

function requireKeys(
  value: Record<string, unknown>,
  keys: readonly string[],
  filename: string,
  configurationPath: string,
): void {
  requireAllowedKeys(value, keys, filename, configurationPath);
  requirePresentKeys(value, keys, filename, configurationPath);
}

function requireAllowedKeys(
  value: Record<string, unknown>,
  keys: readonly string[],
  filename: string,
  configurationPath: string,
): void {
  const allowed = new Set(keys);
  for (const key of Object.keys(value))
    if (!allowed.has(key))
      invalid(filename, `${configurationPath}.${key}`, "is not supported");
}

function requirePresentKeys(
  value: Record<string, unknown>,
  keys: readonly string[],
  filename: string,
  configurationPath: string,
): void {
  for (const key of keys)
    if (!(key in value))
      invalid(filename, `${configurationPath}.${key}`, "is required");
}

function invalid(
  filename: string,
  configurationPath: string,
  message: string,
): never {
  throw new Error(
    `Invalid workspace configuration '${filename}' at ${configurationPath}: ${message}`,
  );
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
