import { existsSync, readFileSync } from "node:fs";
import { createConnection } from "node:net";
import { setTimeout as delay } from "node:timers/promises";
import { probeTcpEndpoint, waitForProcessExit } from "./process-probe.js";

export type TcpPortState = "alive" | "stopped" | "unknown";

/**
 * Generates an inline Node snippet that writes `contentExpr` atomically to `targetFileExpr`
 * with retries for transient Windows `EPERM`/`EACCES`/`EBUSY` rename locks.
 */
export function buildAtomicPublishSnippet(targetFileExpr: string, contentExpr: string): string {
  return `(() => {
  const __target = ${targetFileExpr};
  const __pending = __target + ".tmp";
  fs.writeFileSync(__pending, ${contentExpr});
  for (let __attempt = 0; ; __attempt += 1) {
    try {
      fs.renameSync(__pending, __target);
      break;
    } catch (err) {
      const code = err && typeof err === "object" ? err.code : undefined;
      if ((code === "EPERM" || code === "EACCES" || code === "EBUSY") && __attempt < 15) {
        Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 25);
        continue;
      }
      throw err;
    }
  }
})()`;
}

/**
 * Builds an inline Node script that binds an ephemeral loopback TCP server,
 * publishes its port via atomic temp-file rename, and exits cleanly on `STOP`.
 */
export function buildTcpTestProgramScript(
  portFile: string,
  options: { ignoreSighup?: boolean; body?: string } = {},
): string {
  const sighupGuard = options.ignoreSighup ? 'process.on("SIGHUP", () => {});\n' : "";
  const extraBody = options.body ?? "";
  return `${sighupGuard}const net = require("node:net");
const fs = require("node:fs");
const server = net.createServer((socket) => {
  socket.on("error", () => {});
  socket.on("data", (chunk) => {
    if (String(chunk).includes("STOP")) process.exit(0);
  });
});
server.listen(0, "127.0.0.1", () => {
  ${buildAtomicPublishSnippet(JSON.stringify(portFile), "String(server.address().port)")};
});
${extraBody}`;
}

/**
 * Probes `127.0.0.1:port` and distinguishes an actively listening program (`"alive"`)
 * from an explicit connection refusal (`"stopped"`) and inconclusive timeouts/errors (`"unknown"`).
 */
export async function probeTcpPort(port: number, timeoutMs = 2_500): Promise<TcpPortState> {
  const result = await probeTcpEndpoint(port, { timeoutMs });
  switch (result.status) {
    case "accepting":
      return "alive";
    case "refused":
      return "stopped";
    case "unknown":
      return "unknown";
  }
}

/**
 * Waits for a TCP test program to publish its port file and returns the parsed port.
 */
export async function waitForTcpPortFile(portFile: string, timeoutMs = 10_000): Promise<number> {
  const deadline = Date.now() + timeoutMs;
  while (!existsSync(portFile)) {
    if (Date.now() >= deadline) {
      throw new Error(`Timed out after ${timeoutMs}ms waiting for port file ${portFile}`);
    }
    await delay(25);
  }
  const port = Number(readFileSync(portFile, "utf8"));
  if (!Number.isInteger(port) || port <= 0) {
    throw new Error(`Invalid port in ${portFile}: ${String(port)}`);
  }
  return port;
}

/**
 * Sends `STOP` to a TCP test program and awaits confirmed exit (propagating exit timeouts).
 */
export async function stopTcpTestProgram(port: number, timeoutMs = 5_000): Promise<void> {
  await new Promise<void>((resolve) => {
    const socket = createConnection({ host: "127.0.0.1", port });
    const done = () => {
      socket.destroy();
      resolve();
    };
    socket.setTimeout(1_000, done);
    socket.once("connect", () => {
      socket.end("STOP\n", done);
    });
    socket.once("error", done);
  });
  await waitForProcessExit({ kind: "tcp", port }, { timeoutMs });
}

/**
 * Stops a TCP test program identified by `portFile` if the file exists.
 */
export async function stopTcpTestProgramByPortFile(
  portFile: string,
  timeoutMs = 5_000,
): Promise<void> {
  if (!existsSync(portFile)) {
    return;
  }
  const port = Number(readFileSync(portFile, "utf8"));
  if (Number.isInteger(port) && port > 0) {
    await stopTcpTestProgram(port, timeoutMs);
  }
}
