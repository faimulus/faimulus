import fs from "node:fs/promises";
import YAML from "yaml";

/** Type describing environment. */
export type Environment = Readonly<Record<string, string | undefined>>;

/**
 * Loads and parses workspace YAML, then interpolates environment placeholders.
 *
 * Supports `${NAME}` to inject values from the provided environment object,
 * allowing users to keep machine-specific values (tokens, paths, hosts, etc.)
 * outside YAML files. Use `$${NAME}` to keep a literal `${NAME}` in output.
 *
 * Throws when a referenced variable is missing, with the configuration path
 * included in the error to make misconfiguration easy to diagnose.
 */
export async function loadYaml(
  filename: string,
  environment: Environment = {},
): Promise<unknown> {
  let source: string;
  try {
    source = await fs.readFile(filename, "utf8");
  } catch (error) {
    throw new Error(
      `Unable to read workspace configuration '${filename}': ${errorMessage(error)}`,
    );
  }

  const document = YAML.parseDocument(source, { uniqueKeys: true });
  if (document.errors.length) {
    throw new Error(
      `Invalid workspace configuration '${filename}': ${document.errors
        .map((error) => error.message.split("\n", 1)[0])
        .join("; ")}`,
    );
  }
  return interpolateValue(document.toJS(), environment, filename, "$");
}

function interpolateValue(
  value: unknown,
  environment: Environment,
  filename: string,
  configurationPath: string,
): unknown {
  // Interpolation applies to every scalar string, even when nested in arrays/objects,
  // so workflows can use ${VAR} anywhere in the YAML tree.
  if (typeof value === "string")
    return interpolateString(value, environment, filename, configurationPath);
  if (Array.isArray(value))
    return value.map((item, index) =>
      interpolateValue(
        item,
        environment,
        filename,
        `${configurationPath}[${index}]`,
      ),
    );
  if (isObject(value))
    return Object.fromEntries(
      Object.entries(value).map(([key, item]) => [
        key,
        interpolateValue(
          item,
          environment,
          filename,
          `${configurationPath}.${key}`,
        ),
      ]),
    );
  return value;
}

function interpolateString(
  value: string,
  environment: Environment,
  filename: string,
  configurationPath: string,
): string {
  // Supported placeholders:
  // - ${NAME}  -> value of environment variable NAME
  // - $${NAME} -> literal "${NAME}" (escaped; useful when the downstream tool
  //               should receive the placeholder instead of resolving it here)
  return value.replace(
    /(\$?)\$\{([A-Za-z_][A-Za-z0-9_]*)\}/g,
    (_match, escaped: string, name: string) => {
      if (escaped) return `\${${name}}`;
      // Fail fast on missing variables so configuration problems are explicit.
      // Example: "token: ${API_TOKEN}" throws with a path when API_TOKEN is unset.
      if (!Object.prototype.hasOwnProperty.call(environment, name))
        throw new Error(
          `Workspace configuration '${filename}' references undefined environment variable '${name}' at ${configurationPath}`,
        );
      return environment[name] ?? "";
    },
  );
}

function isObject(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === "object" && !Array.isArray(value);
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
