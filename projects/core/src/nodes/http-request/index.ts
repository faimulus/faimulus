import { z } from "zod";
import type { WorkflowNodeBase } from "../../workflow/contracts";
import type { NodeTypeDefinition } from "../registry";
import { executeHttpRequest } from "./executor";
import type {
  HttpRequestPolicy,
  HttpTransport,
  SecretResolver,
} from "./executor";
import { commonNodeSchema } from "../common";

/**
 * Performs a policy-controlled HTTP request. Request data such as `url`,
 * `query`, `headers`, and `body` comes from the evaluated node input, while
 * method, authentication, response parsing, redirects, and retries are
 * configured by the node definition.
 */
export type { HttpRequestPolicy, HttpTransport, SecretResolver };
/** Type describing HTTP method. */
export type HttpMethod =
  "GET" | "HEAD" | "POST" | "PUT" | "PATCH" | "DELETE" | "OPTIONS";
/** Supported HTTP body variants. */
export type HttpBodyType = "json" | "text" | "multipart";
/** Supported HTTP response variants. */
export type HttpResponseType = "json" | "text";
/** Type describing HTTP auth. */
export type HttpAuth =
  | { type: "bearer"; secret: string }
  | { type: "basic"; usernameSecret: string; passwordSecret: string }
  | { type: "header"; name: string; secret: string };
/** Data contract describing HTTP request node def. */
export interface HttpRequestNodeDef extends WorkflowNodeBase {
  type: "http-request";
  http: {
    method: HttpMethod;
    bodyType?: HttpBodyType;
    responseType?: HttpResponseType;
    auth?: HttpAuth;
    includeHeaders?: boolean;
    allowNon2xx?: boolean;
    followRedirects?: boolean;
    maxRedirects?: number;
    retryNonIdempotent?: boolean;
  };
}

/** Runtime definition for HTTP request node. */
export const httpRequestNodeDefinition: NodeTypeDefinition<HttpRequestNodeDef> =
  {
    type: "http-request",
    schema: commonNodeSchema.extend({
      type: z.literal("http-request"),
      http: z
        .object({
          method: z.enum([
            "GET",
            "HEAD",
            "POST",
            "PUT",
            "PATCH",
            "DELETE",
            "OPTIONS",
          ]),
          bodyType: z.enum(["json", "text", "multipart"]).optional(),
          responseType: z.enum(["json", "text"]).optional(),
          auth: z
            .discriminatedUnion("type", [
              z
                .object({
                  type: z.literal("bearer"),
                  secret: z.string().trim().min(1),
                })
                .strict(),
              z
                .object({
                  type: z.literal("basic"),
                  usernameSecret: z.string().trim().min(1),
                  passwordSecret: z.string().trim().min(1),
                })
                .strict(),
              z
                .object({
                  type: z.literal("header"),
                  name: z.string().trim().min(1),
                  secret: z.string().trim().min(1),
                })
                .strict(),
            ])
            .optional(),
          includeHeaders: z.boolean().optional(),
          allowNon2xx: z.boolean().optional(),
          followRedirects: z.boolean().optional(),
          maxRedirects: z.number().int().min(0).optional(),
          retryNonIdempotent: z.boolean().optional(),
        })
        .strict(),
    }),
    validate: (node) =>
      !node.input || !("url" in node.input)
        ? [`Node '${node.id}' must declare input.url`]
        : [],
    execute: (node, { input, runtime }) =>
      executeHttpRequest(node, input, {
        secretResolver: runtime?.options.secretResolver as
          SecretResolver | undefined,
        httpPolicy: runtime?.options.httpPolicy as
          HttpRequestPolicy | undefined,
        httpTransport: runtime?.options.httpTransport as
          HttpTransport | undefined,
      }),
  };
