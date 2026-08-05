#!/usr/bin/env node

const role = process.argv[2] || "unknown";
const behavior = process.argv[3] || "normal";

let buffer = Buffer.alloc(0);

function writeMessage(message) {
  const payload = JSON.stringify(message);
  const frame = `Content-Length: ${Buffer.byteLength(payload, "utf8")}\r\n\r\n${payload}`;
  process.stdout.write(frame);
}

function writeResponse(id, result) {
  writeMessage({ jsonrpc: "2.0", id, result });
}

function writeError(id, message) {
  writeMessage({
    jsonrpc: "2.0",
    id,
    error: { code: -32000, message },
  });
}

function handleRequest(message) {
  const { id, method, params } = message;
  if (method === "initialize") {
    writeResponse(id, {
      protocolVersion: "2025-06-18",
      capabilities: { tools: {} },
      serverInfo: { name: `fake-${role}`, version: "0.0.1" },
    });
    return;
  }

  if (method === "tools/list") {
    if (behavior === "slow") {
      setTimeout(() => {
        writeResponse(id, { tools: [{ name: `${role}_echo` }] });
      }, 200);
      return;
    }
    if (behavior === "malformed") {
      const payload = "{not-json";
      const frame = `Content-Length: ${Buffer.byteLength(payload, "utf8")}\r\n\r\n${payload}`;
      process.stdout.write(frame);
      return;
    }
    writeResponse(id, {
      tools: [
        {
          name: `${role}_echo`,
          description: `Echo tool for ${role}`,
          inputSchema: {
            type: "object",
            properties: {
              value: { type: "string" },
            },
          },
        },
      ],
    });
    return;
  }

  if (method === "tools/call") {
    if (behavior === "error") {
      writeError(id, "forced tool error");
      return;
    }
    writeResponse(id, {
      role,
      tool: params?.name,
      args: params?.arguments ?? {},
    });
  }
}

process.stdin.on("data", (chunk) => {
  buffer = Buffer.concat([buffer, chunk]);

  while (true) {
    const headerEnd = buffer.indexOf("\r\n\r\n");
    if (headerEnd < 0) {
      return;
    }

    const headerText = buffer.slice(0, headerEnd).toString("utf8");
    const lengthLine = headerText
      .split("\r\n")
      .find((line) => line.toLowerCase().startsWith("content-length:"));
    if (!lengthLine) {
      return;
    }
    const length = Number(lengthLine.slice("content-length:".length).trim());
    const bodyStart = headerEnd + 4;
    const bodyEnd = bodyStart + length;
    if (buffer.length < bodyEnd) {
      return;
    }

    const body = buffer.slice(bodyStart, bodyEnd).toString("utf8");
    buffer = buffer.slice(bodyEnd);

    const message = JSON.parse(body);
    if (typeof message.id === "number") {
      handleRequest(message);
    }
  }
});
