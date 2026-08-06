import { defineConfig } from "vitepress";
import typedocSidebar from "../reference/typescript/typedoc-sidebar.json";

function documentationBase(): string {
  const configured = process.env["DOCS_BASE"] ?? "/";
  if (!configured.startsWith("/"))
    throw new Error("DOCS_BASE must start with '/'.");
  return configured.endsWith("/") ? configured : `${configured}/`;
}

function documentationVersionSelector() {
  const configuredVersions = process.env["DOCS_VERSIONS"];
  const currentVersion = process.env["DOCS_VERSION"];
  const configuredSiteUrl = process.env["DOCS_SITE_URL"];
  if (!configuredVersions || !currentVersion || !configuredSiteUrl)
    return undefined;

  const versions: unknown = JSON.parse(configuredVersions);
  if (
    !Array.isArray(versions) ||
    versions.length === 0 ||
    !versions.every(
      (version) => typeof version === "string" && /^v\d+\.\d+$/.test(version),
    )
  )
    throw new Error("DOCS_VERSIONS must be a JSON array of vX.Y versions.");

  const siteUrl = configuredSiteUrl.replace(/\/+$/, "");
  return {
    text: currentVersion,
    items: [
      {
        text: `Latest (${versions[0]})`,
        link: `${siteUrl}/`,
        target: "_self",
      },
      ...versions.map((version) => ({
        text: version,
        link: `${siteUrl}/${version}/`,
        target: "_self",
      })),
    ],
  };
}

const versionSelector = documentationVersionSelector();

export default defineConfig({
  base: documentationBase(),
  cleanUrls: true,
  lang: "en-US",
  title: "Faimulus",
  titleTemplate: ":title · Faimulus documentation",
  description: "Build, run, extend, and operate Faimulus workflows.",
  head: [
    ["meta", { name: "theme-color", content: "#176b5b" }],
    ["meta", { name: "color-scheme", content: "light dark" }],
  ],
  themeConfig: {
    logo: "/icon-192x192.png",
    siteTitle: "Faimulus docs",
    search: { provider: "local" },
    outline: { level: [2, 3], label: "On this page" },
    nav: [
      { text: "Guide", link: "/guide/quick-start" },
      { text: "Operations", link: "/operations/deployment" },
      { text: "API", link: "/reference/http-api" },
      {
        text: "Ecosystem",
        items: [
          {
            text: "GitHub repository",
            link: "https://github.com/faimulus/faimulus",
          },
          {
            text: "Sample app",
            link: "https://github.com/faimulus/faimulus-sample-app",
          },
          {
            text: "npm package",
            link: "https://www.npmjs.com/package/@faimulus/driver-sdk",
          },
          {
            text: "Docker image",
            link: "https://hub.docker.com/r/faimulus/server",
          },
        ],
      },
      ...(versionSelector ? [versionSelector] : []),
    ],
    sidebar: {
      "/guide/": [
        {
          text: "Start here",
          items: [
            { text: "Overview", link: "/guide/overview" },
            { text: "Quick start", link: "/guide/quick-start" },
            { text: "Core principles", link: "/guide/core-principles" },
            { text: "Architecture", link: "/guide/architecture" },
          ],
        },
        {
          text: "Author workflows",
          items: [
            { text: "Workflow packages", link: "/guide/workflow-packages" },
            {
              text: "Graph and expressions",
              link: "/guide/graph-and-expressions",
            },
            { text: "Built-in nodes", link: "/guide/built-in-nodes" },
            {
              text: "AI, tools, and composition",
              link: "/guide/ai-tools-and-composition",
            },
            {
              text: "State and interaction",
              link: "/guide/state-and-interaction",
            },
            { text: "Workflow example", link: "/guide/workflow-example" },
          ],
        },
        {
          text: "Extend Faimulus",
          items: [
            { text: "Extension points", link: "/guide/extensions" },
            { text: "Provider drivers", link: "/guide/provider-drivers" },
            { text: "Memory drivers", link: "/guide/memory-drivers" },
            { text: "Channel drivers", link: "/guide/channel-drivers" },
            {
              text: "Driver implementation reference",
              link: "/guide/channel-driver-reference",
            },
          ],
        },
      ],
      "/operations/": [
        {
          text: "Operate",
          items: [
            { text: "Deployment", link: "/operations/deployment" },
            {
              text: "Runs and webhooks",
              link: "/operations/runs-and-webhooks",
            },
            { text: "Debug runs", link: "/operations/debugging" },
            {
              text: "Schedules and actions",
              link: "/operations/schedules-and-actions",
            },
            { text: "Channels", link: "/operations/channels" },
            { text: "Configuration", link: "/operations/configuration" },
            {
              text: "Security and recovery",
              link: "/operations/security-and-recovery",
            },
            {
              text: "Tool permissions",
              link: "/operations/tool-permissions",
            },
            { text: "Troubleshooting", link: "/operations/troubleshooting" },
          ],
        },
      ],
      "/reference/typescript/": typedocSidebar,
      "/reference/": [
        {
          text: "Reference",
          items: [
            { text: "HTTP API", link: "/reference/http-api" },
            { text: "WebSocket events", link: "/reference/websocket-events" },
            { text: "Runner protocol", link: "/reference/runner-protocol" },
            { text: "Environment", link: "/operations/configuration" },
            { text: "TypeScript API", link: "/reference/typescript/" },
          ],
        },
      ],
    },
    footer: {
      message: "Documentation for the current repository state.",
      copyright: "Faimulus",
    },
    docFooter: { prev: "Previous", next: "Next" },
  },
});
