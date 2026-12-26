import { fork, type ChildProcess } from "node:child_process";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { createIsolatedTestDaemonEnv } from "../../../../server/src/test-utils/isolated-daemon-env.mjs";
import { killProcessTree } from "./spawn-node";

export interface OutdatedDaemon {
  endpoint: string;
  label: string;
  serverId: string;
  close(): Promise<void>;
}

interface OutdatedDaemonReadyMessage {
  type: "ready";
  endpoint: string;
  serverId: string;
}

interface OutdatedDaemonErrorMessage {
  type: "error";
  error: string;
}

type OutdatedDaemonMessage = OutdatedDaemonReadyMessage | OutdatedDaemonErrorMessage;

export async function startOutdatedDaemon(options?: {
  desktopManaged?: boolean;
  daemonStatusRpcCapability?: boolean;
  relayConfigCapability?: boolean;
}): Promise<OutdatedDaemon> {
  const metroPort = process.env.E2E_METRO_PORT;
  if (!metroPort) {
    throw new Error("E2E_METRO_PORT is not set - globalSetup must run first");
  }

  const home = await mkdtemp(path.join(tmpdir(), "paseo-e2e-outdated-home-"));
  const cleanup = async () => {
    await killProcessTree(child);
    await rm(home, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  };
  const child = fork(
    path.resolve(__dirname, "../../../../server/src/server/test-utils/outdated-daemon-process.ts"),
    {
      env: {
        ...createIsolatedTestDaemonEnv(process.env, home),
        E2E_METRO_PORT: metroPort,
        E2E_DESKTOP_MANAGED: options?.desktopManaged === true ? "1" : "0",
        E2E_DAEMON_STATUS_RPC_CAPABILITY: options?.daemonStatusRpcCapability === false ? "0" : "1",
        E2E_RELAY_CONFIG_CAPABILITY: options?.relayConfigCapability === false ? "0" : "1",
      },
      execArgv: ["--import", "tsx"],
      stdio: ["ignore", "pipe", "pipe", "ipc"],
    },
  );
  const stderr: string[] = [];
  child.stderr?.on("data", (data: Buffer) => stderr.push(data.toString("utf8")));

  try {
    const ready = await waitForDaemon(child, stderr);
    return {
      endpoint: ready.endpoint,
      label: options?.desktopManaged === true ? "outdated Desktop host" : "outdated host",
      serverId: ready.serverId,
      close: cleanup,
    };
  } catch (error) {
    await cleanup();
    throw error;
  }
}

async function waitForDaemon(
  child: ChildProcess,
  stderr: string[],
): Promise<OutdatedDaemonReadyMessage> {
  return new Promise((resolve, reject) => {
    const timeout = setTimeout(() => {
      reject(new Error(`Timed out starting outdated daemon. ${stderr.join("")}`));
    }, 20_000);

    child.once("exit", (code, signal) => {
      clearTimeout(timeout);
      reject(
        new Error(
          `Outdated daemon exited before startup (code ${String(code)}, signal ${String(signal)}). ${stderr.join("")}`,
        ),
      );
    });
    child.once("message", (message: OutdatedDaemonMessage) => {
      if (message.type === "error") {
        clearTimeout(timeout);
        reject(new Error(message.error));
        return;
      }
      clearTimeout(timeout);
      resolve(message);
    });
  });
}
