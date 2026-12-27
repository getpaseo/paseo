/**
 * A real daemon for app tests. It runs in its own process because the app's TypeScript program
 * cannot compile the daemon's source.
 */
import { once } from "node:events";
import path from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import {
  daemonProcessReadySchema,
  type DaemonProcessOptions,
  type DaemonProcessReady,
} from "../../../server/src/server/test-utils/daemon-process-contract";
import { killProcessTree, spawnTsx } from "../../e2e/support/helpers/spawn-node";

const ENTRYPOINT = path.resolve(
  __dirname,
  "../../../server/src/server/test-utils/daemon-process.ts",
);
/** Under a test's own timeout, so a daemon that hangs is stopped before the test gives up. */
const READY_TIMEOUT_MS = 60_000;

export interface DaemonProcess {
  daemon: DaemonProcessReady & { endpoint: string };
  close: () => Promise<void>;
}

/** Resolves once the daemon is listening. A daemon that never gets there is stopped. */
export async function startDaemonProcess(
  options: DaemonProcessOptions = {},
): Promise<DaemonProcess> {
  const child = spawnTsx(ENTRYPOINT, [JSON.stringify(options)], {
    stdio: ["ignore", "ignore", "pipe", "ipc"],
  });
  let stderr = "";
  child.stderr?.on("data", (chunk: Buffer) => {
    stderr += chunk.toString("utf8");
  });
  const close = () => stop(child);
  let deadline: ReturnType<typeof setTimeout> | undefined;
  try {
    const message = await new Promise<unknown>((resolve, reject) => {
      child.once("message", resolve);
      child.once("error", reject);
      child.once("exit", () =>
        reject(new Error(`Test daemon exited before it was ready:\n${stderr}`)),
      );
      deadline = setTimeout(
        () => reject(new Error(`Test daemon was not ready in time:\n${stderr}`)),
        READY_TIMEOUT_MS,
      );
    });
    const ready = daemonProcessReadySchema.parse(message);
    return { daemon: { ...ready, endpoint: `127.0.0.1:${ready.port}` }, close };
  } catch (error) {
    await close();
    throw error;
  } finally {
    clearTimeout(deadline);
  }
}

async function stop(child: ReturnType<typeof spawnTsx>): Promise<void> {
  if (!child.connected) return killProcessTree(child);
  const grace = new AbortController();
  const exited = once(child, "exit").then(() => grace.abort());
  child.disconnect();
  try {
    await sleep(10_000, undefined, { signal: grace.signal });
  } catch {
    return exited;
  }
  // A failed kill rejects here, so teardown reports it and does not wait for an exit.
  await killProcessTree(child);
  await exited;
}
