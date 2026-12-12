const path = require("node:path");
const vm = require("node:vm");
const { createRequire } = require("node:module");
const { parentPort, workerData } = require("node:worker_threads");
const { decode, encode } = require("./wire.js");

async function run() {
  const { compiled, filename, args } = workerData;
  const globals = {
    console,
    fetch,
    FormData,
    Blob,
    File,
    URL,
    TextEncoder,
    TextDecoder,
    setTimeout,
    clearTimeout,
    Buffer,
  };
  const script = new vm.Script(
    `(function (exports, module, require, __dirname, __filename) {${compiled}\n})`,
    { filename },
  );
  const moduleRef = { exports: {} };
  const wrapper = script.runInNewContext(globals);
  wrapper(
    moduleRef.exports,
    moduleRef,
    createRequire(filename),
    path.dirname(filename),
    filename,
  );
  const { main } = moduleRef.exports;
  if (typeof main !== "function")
    throw new Error(`Script ${filename} must export a 'main' function`);
  const output = await main(...decode(args));
  parentPort.postMessage({ ok: true, output: encode(output) });
}

void run().catch((error) => {
  parentPort.postMessage({
    ok: false,
    message: error instanceof Error ? error.message : String(error),
  });
});
