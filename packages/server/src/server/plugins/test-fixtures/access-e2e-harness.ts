import { writeFile } from "node:fs/promises";
import { connect } from "node:net";
import path from "node:path";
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
