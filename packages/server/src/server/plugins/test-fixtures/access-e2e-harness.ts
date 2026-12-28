import { copyFile, mkdir, writeFile } from "node:fs/promises";
import { connect } from "node:net";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { WebSocket } from "ws";
import { DaemonClient } from "@getpaseo/client/internal/daemon-client";
import { createTempDir } from "../../../test-utils/temp-dir.js";

let nextClientSeq = 1;

export async function writeTestPlugin(
  id: string,
  version: string,
  source: string,
): Promise<string> {
  const dir = await createTempDir(`paseo-${id}-`);
  await writeFile(
    path.join(dir, "paseo-plugin.json"),
    JSON.stringify({ id, requirements: { paseo: `>=${version}` } }),
  );
  await writeFile(path.join(dir, "index.server.ts"), source);
  return dir;
}

/**
 * Writes a server plugin that runs one probe as `ctx.paseo` (RPC `probe-caller`, which needs
 * `workspace.read`) and as `server.paseo` (RPC `probe-service`, which needs `daemon.manage`).
 */
export async function writeProbePlugin(options: {
  id: string;
  version: string;
  /** Module in this directory that the plugin gets a copy of. */
  probeFile: string;
  /** Its export, called as `probe(paseo, input)`. */
  probeName: string;
  /** Zod source for that `input`. */
  inputSchema: string;
}): Promise<string> {
  const { id, version, probeFile, probeName, inputSchema } = options;
  const dir = await writeTestPlugin(
    id,
    version,
    `import { defineRpc } from "@getpaseo/plugin";
import type { PluginServerContext } from "@getpaseo/plugin/server";
import { z } from "zod";
import { ${probeName} } from "./server/probe";

const input = ${inputSchema};
const outcomes = z.record(z.string(), z.string());
const probeCaller = defineRpc({
  name: "probe-caller",
  permissions: ["workspace.read"],
  input,
  output: outcomes,
});
const probeService = defineRpc({
  name: "probe-service",
  permissions: ["daemon.manage"],
  input,
  output: outcomes,
});

export default function contribute(server: PluginServerContext) {
  server.handle(probeCaller, (target, ctx) => ${probeName}(ctx.paseo, target));
  server.handle(probeService, (target) => ${probeName}(server.paseo, target));
  return () => undefined;
}
`,
  );
  await mkdir(path.join(dir, "server"));
  await copyFile(
    fileURLToPath(new URL(`./${probeFile}`, import.meta.url)),
    path.join(dir, "server", "probe.ts"),
  );
  return dir;
}

export async function waitForCondition<T>(
  fn: () => Promise<T> | T,
  predicate: (value: T) => boolean,
  timeoutMs = 8_000,
): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const value = await fn();
    if (predicate(value)) return value;
    await new Promise((resolve) => setTimeout(resolve, 40));
  }
  throw new Error("Timed out waiting for condition");
}

export function makeTestDaemonClient(
  url: string,
  version: string,
  clientPrefix: string,
  extra?: Partial<ConstructorParameters<typeof DaemonClient>[0]>,
): DaemonClient {
  return new DaemonClient({
    url,
    clientId: `${clientPrefix}_${nextClientSeq++}`,
    appVersion: version,
    reconnect: { enabled: false },
    ...extra,
  });
}

export function makeOwnerIpcClient(
  ownerEndpoint: string,
  version: string,
  clientPrefix: string,
): DaemonClient {
  return makeTestDaemonClient("ws://localhost/ws", version, clientPrefix, {
    webSocketFactory: (() =>
      new WebSocket("ws://localhost/ws", {
        createConnection: () => connect(ownerEndpoint),
      })) as unknown as ConstructorParameters<typeof DaemonClient>[0]["webSocketFactory"],
  });
}
