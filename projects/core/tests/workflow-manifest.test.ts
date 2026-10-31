import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  loadWorkflowManifest,
  WorkflowManifestError,
} from "../src/workflow/manifest";
import { discoverWorkflows } from "../src";

const temporaryDirectories: string[] = [];
const flow = `summary: Echo
start: echo
nodes:
  - id: echo
    type: map
    mapping:
      mode: replace
      template:
        ok: true
connections: []
`;

async function rootWithWorkflow(
  manifest: string | undefined,
  directoryName = "echo",
): Promise<string> {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "faimulus-manifest-"));
  temporaryDirectories.push(root);
  const directory = path.join(root, directoryName);
  await fs.mkdir(directory);
  await fs.writeFile(path.join(directory, "flow.yaml"), flow, "utf8");
  if (manifest !== undefined)
    await fs.writeFile(path.join(directory, "manifest.yaml"), manifest, "utf8");
  return root;
}

const validManifest = `schemaVersion: 1
id: echo
name: Echo
description: Echo a JSON request
flow: flow.yaml
webhook:
  endpoints:
    base: sync
    async: true
  request:
    type: json
`;

const validManifestWithInputSchema = `schemaVersion: 1
id: echo
name: Echo
description: Echo a JSON request
flow: flow.yaml
webhook:
  endpoints:
    base: sync
    async: true
  request:
    type: json
    inputSchema:
      fields:
        - name: directoryPath
          label: Directory path
          description: Absolute directory to scan.
          placeholder: C:\\data\\inbox
          type: text
          required: true
        - name: updateBaseline
          type: boolean
          default: false
        - name: strategy
          type: select
          required: true
          default: latest
          options:
            - value: latest
              label: Latest baseline
            - value: history
              label: Historical baseline
        - name: outputMode
          type: radio
          required: false
          options:
            - value: compact
            - value: verbose
`;

afterEach(async () => {
  await Promise.all(
    temporaryDirectories
      .splice(0)
      .map((directory) => fs.rm(directory, { recursive: true, force: true })),
  );
});

describe("workflow manifests", () => {
  it("loads schedule opt-in metadata using JSON input fields", async () => {
    const root = await rootWithWorkflow(`${validManifest}
schedule:
  inputSchema:
    fields:
      - name: message
        type: text
        required: true
`);
    const manifest = await loadWorkflowManifest(
      path.join(root, "echo", "manifest.yaml"),
    );
    expect(manifest.schedule?.inputSchema?.fields).toEqual([
      { name: "message", type: "text", required: true },
    ]);
  });

  it("accepts an empty schedule opt-in", async () => {
    const root = await rootWithWorkflow(`${validManifest}
schedule: {}
`);
    const manifest = await loadWorkflowManifest(
      path.join(root, "echo", "manifest.yaml"),
    );
    expect(manifest.schedule).toEqual({});
  });

  it("rejects schedule opt-in for multipart workflow input", async () => {
    const root = await rootWithWorkflow(`schemaVersion: 1
id: echo
name: Echo
description: Echo a file
flow: flow.yaml
schedule: {}
webhook:
  endpoints:
    base: async
  request:
    type: multipart-file
    fileField: file
    maxBytes: 1024
    allowedMimeTypes: [text/plain]
`);
    await expect(
      loadWorkflowManifest(path.join(root, "echo", "manifest.yaml")),
    ).rejects.toBeInstanceOf(WorkflowManifestError);
  });

  it("loads a strict, versioned manifest", async () => {
    const root = await rootWithWorkflow(validManifest);
    await expect(
      loadWorkflowManifest(path.join(root, "echo", "manifest.yaml")),
    ).resolves.toMatchObject({
      schemaVersion: 1,
      id: "echo",
      webhook: { request: { type: "json" } },
    });
  });

  it("loads environment-backed webhook input defaults", async () => {
    const root = await rootWithWorkflow(`schemaVersion: 1
id: echo
name: Echo
description: Echo a request
flow: flow.yaml
webhook:
  endpoints:
    base: async
    async: true
  request:
    type: multipart
    inputSchema:
      fields:
        - name: converterUrl
          required: false
          defaultFromEnv: PDF_CONVERTOR_URL
    fileFields:
      - name: document
        minItems: 1
        maxItems: 1
        maxBytes: 1024
        allowedMimeTypes: ["*/*"]
    maxTotalBytes: 1024
`);
    const workflows = await discoverWorkflows(root);

    expect(workflows[0]?.manifest.webhook?.request).toMatchObject({
      type: "multipart",
      inputSchema: {
        fields: [
          {
            name: "converterUrl",
            required: false,
            defaultFromEnv: "PDF_CONVERTOR_URL",
          },
        ],
      },
    });
  });

  it("loads optional JSON webhook input schema", async () => {
    const root = await rootWithWorkflow(validManifestWithInputSchema);
    const manifest = await loadWorkflowManifest(
      path.join(root, "echo", "manifest.yaml"),
    );
    expect(manifest).toMatchObject({
      schemaVersion: 1,
      id: "echo",
      webhook: {
        request: {
          type: "json",
        },
      },
    });
    const request = manifest.webhook?.request;
    expect(request?.type).toBe("json");
    const fields =
      request && request.type === "json"
        ? (request.inputSchema?.fields ?? [])
        : [];
    expect(fields).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          name: "directoryPath",
          type: "text",
          required: true,
        }),
        expect.objectContaining({
          name: "updateBaseline",
          type: "boolean",
          default: false,
        }),
        expect.objectContaining({
          name: "strategy",
          type: "select",
          default: "latest",
          options: expect.arrayContaining([
            expect.objectContaining({ value: "latest" }),
            expect.objectContaining({ value: "history" }),
          ]),
        }),
        expect.objectContaining({
          name: "outputMode",
          type: "radio",
        }),
      ]),
    );
  });

  it("loads mixed multipart text and repeated file fields", async () => {
    const root = await rootWithWorkflow(`schemaVersion: 1
id: echo
name: Echo
description: Echo chat attachments
flow: flow.yaml
schedule:
  inputSchema:
    fields:
      - name: prompt
        type: textarea
        required: true
webhook:
  endpoints:
    base: async
  request:
    type: multipart
    inputSchema:
      fields:
        - name: prompt
          type: textarea
          required: false
    fileFields:
      - name: attachments
        minItems: 0
        maxItems: 10
        maxBytes: 26214400
        allowedMimeTypes: ["*/*"]
    maxTotalBytes: 104857600
`);
    await expect(
      loadWorkflowManifest(path.join(root, "echo", "manifest.yaml")),
    ).resolves.toMatchObject({
      webhook: {
        request: {
          type: "multipart",
          fileFields: [{ name: "attachments", maxItems: 10 }],
        },
      },
    });
  });

  it.each([
    validManifest.replace("schemaVersion: 1\n", ""),
    `${validManifest}unknown: true\n`,
    validManifest.replace("type: json", "type: multipart-file"),
    validManifestWithInputSchema
      .replace("required: true", "required: maybe")
      .replace("type: text", "type: text"),
    validManifestWithInputSchema
      .replace("default: false", "default: nope")
      .replace("type: boolean", "type: boolean"),
    validManifestWithInputSchema.replace(
      "- name: updateBaseline",
      "- name: directoryPath",
    ),
    validManifestWithInputSchema
      .replace("type: select", "type: text")
      .replace("required: true", "required: true"),
    validManifestWithInputSchema.replace(
      "options:\n            - value: compact\n            - value: verbose",
      "",
    ),
    validManifestWithInputSchema.replace("default: latest", "default: missing"),
  ])("rejects invalid manifest content", async (manifest) => {
    const root = await rootWithWorkflow(manifest);
    await expect(
      loadWorkflowManifest(path.join(root, "echo", "manifest.yaml")),
    ).rejects.toBeInstanceOf(WorkflowManifestError);
  });

  it("discovers workflows in deterministic directory order", async () => {
    const root = await rootWithWorkflow(validManifest, "echo");
    const second = path.join(root, "alpha");
    await fs.mkdir(second);
    await fs.writeFile(path.join(second, "flow.yaml"), flow, "utf8");
    await fs.writeFile(
      path.join(second, "manifest.yaml"),
      validManifest
        .replace("id: echo", "id: alpha")
        .replace("name: Echo", "name: Alpha"),
      "utf8",
    );

    await expect(discoverWorkflows(root)).resolves.toEqual([
      expect.objectContaining({
        manifest: expect.objectContaining({ id: "alpha" }),
      }),
      expect.objectContaining({
        manifest: expect.objectContaining({ id: "echo" }),
      }),
    ]);
  });

  it("rejects a missing manifest and a mismatched directory id", async () => {
    const missingRoot = await rootWithWorkflow(undefined);
    await expect(discoverWorkflows(missingRoot)).rejects.toThrow(
      "missing manifest.yaml",
    );

    const mismatchRoot = await rootWithWorkflow(
      validManifest.replace("id: echo", "id: other"),
    );
    await expect(discoverWorkflows(mismatchRoot)).rejects.toThrow(
      "does not match directory",
    );
  });

  it("skips invalid workflow packages in lenient discovery mode", async () => {
    const root = await rootWithWorkflow(
      validManifest.replace("id: echo", "id: valid"),
      "valid",
    );
    const missingManifest = path.join(root, "broken");
    await fs.mkdir(missingManifest);
    await fs.writeFile(path.join(missingManifest, "flow.yaml"), flow, "utf8");

    const issues: string[] = [];
    const discovered = await discoverWorkflows(root, {
      strict: false,
      onIssue: (issue) => issues.push(issue.message),
    });

    expect(discovered.map((entry) => entry.manifest.id)).toEqual(["valid"]);
    expect(issues).toEqual(
      expect.arrayContaining(["Workflow 'broken' is missing manifest.yaml"]),
    );
  });

  it("rejects a flow path outside the workflow directory", async () => {
    const root = await rootWithWorkflow(
      validManifest.replace("flow: flow.yaml", "flow: ../outside.yaml"),
    );
    await expect(discoverWorkflows(root)).rejects.toThrow(
      "outside its workflow directory",
    );
  });

  it("rejects direct and indirect composable workflow cycles", async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), "faimulus-cycle-"));
    temporaryDirectories.push(root);
    for (const [id, target] of [
      ["alpha", "beta"],
      ["beta", "alpha"],
    ] as const) {
      const directory = path.join(root, id);
      await fs.mkdir(directory);
      await fs.writeFile(
        path.join(directory, "manifest.yaml"),
        `schemaVersion: 1
id: ${id}
name: ${id}
description: ${id}
flow: flow.yaml
tool:
  name: ${id}
  description: ${id}
  inputSchema:
    type: object
`,
        "utf8",
      );
      await fs.writeFile(
        path.join(directory, "flow.yaml"),
        `start: child
nodes:
  - id: child
    type: workflow
    workflow: ${target}
connections: []
`,
        "utf8",
      );
    }

    await expect(discoverWorkflows(root)).rejects.toThrow(
      "Workflow dependency cycle detected: alpha -> beta -> alpha",
    );
  });

  it("skips workflows with dependency cycles in lenient discovery mode", async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), "faimulus-cycle-"));
    temporaryDirectories.push(root);
    for (const [id, target] of [
      ["alpha", "beta"],
      ["beta", "alpha"],
    ] as const) {
      const directory = path.join(root, id);
      await fs.mkdir(directory);
      await fs.writeFile(
        path.join(directory, "manifest.yaml"),
        `schemaVersion: 1
id: ${id}
name: ${id}
description: ${id}
flow: flow.yaml
tool:
  name: ${id}
  description: ${id}
  inputSchema:
    type: object
`,
        "utf8",
      );
      await fs.writeFile(
        path.join(directory, "flow.yaml"),
        `start: child
nodes:
  - id: child
    type: workflow
    workflow: ${target}
connections: []
`,
        "utf8",
      );
    }
    const validDirectory = path.join(root, "valid");
    await fs.mkdir(validDirectory);
    await fs.writeFile(path.join(validDirectory, "flow.yaml"), flow, "utf8");
    await fs.writeFile(
      path.join(validDirectory, "manifest.yaml"),
      validManifest
        .replace("id: echo", "id: valid")
        .replace("name: Echo", "name: Valid"),
      "utf8",
    );

    const issues: string[] = [];
    const discovered = await discoverWorkflows(root, {
      strict: false,
      onIssue: (issue) => issues.push(issue.message),
    });

    expect(discovered.map((entry) => entry.manifest.id)).toEqual(["valid"]);
    expect(issues).toEqual(
      expect.arrayContaining([
        "Workflow dependency cycle detected: alpha -> beta -> alpha",
      ]),
    );
  });
});
