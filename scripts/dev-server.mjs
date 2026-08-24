import { spawn } from "node:child_process";
import path from "node:path";

const command = process.platform === "win32" ? "npm.cmd" : "npm";
const child = spawn(command, ["run", "dev", "-w", "@faimulus/server"], {
  stdio: "inherit",
  env: {
    ...process.env,
    WORKSPACE_SOURCES:
      process.env.WORKSPACE_SOURCES ??
      JSON.stringify([
        {
          id: "application",
          path: path.resolve("workspace"),
          priority: 0,
          readonly: false,
          writeTarget: true,
        },
      ]),
  },
});

child.on("error", (error) => {
  console.error("Unable to start the development server", error);
  process.exitCode = 1;
});

child.on("exit", (code, signal) => {
  if (signal) process.kill(process.pid, signal);
  else process.exitCode = code ?? 1;
});
