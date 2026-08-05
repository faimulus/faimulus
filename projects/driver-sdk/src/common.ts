/** A JSON scalar value accepted by driver contracts. */
export type JsonPrimitive = string | number | boolean | null;

/** A recursively JSON-serializable value. */
export type JsonValue =
  JsonPrimitive | { readonly [key: string]: JsonValue } | readonly JsonValue[];

/** A JSON object with string keys. */
export type JsonObject = { readonly [key: string]: JsonValue };

/** JSON Schema represented as a boolean or JSON object. */
export type JsonSchema = boolean | JsonObject;

/** Runtime API version exposed to dynamically compiled workspace drivers. */
export const DRIVER_SDK_API_VERSION = 1;

/** Driver categories supported by workspace discovery. */
export type DriverKind = "memory" | "provider" | "channel";

/** Validated contents of a workspace `manifest.yaml` file. */
export interface DriverManifest {
  apiVersion: 1;
  kind: DriverKind;
  type: string;
  entrypoint: string;
}
