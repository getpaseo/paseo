import { promisify } from "node:util";
import { once } from "node:events";
import {
  spawn,
  execFile,
  execFileSync,
  type ChildProcess,
  type SpawnOptions,
} from "node:child_process";
import { existsSync } from "node:fs";
import {
  ownerRequest,
  readOwnerEndpointFromHome,
} from "../../../../server/src/server/test-utils/owner-request";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import net from "node:net";
import { homedir, tmpdir } from "node:os";
import path from "node:path";
import { test } from "@playwright/test";
import { WebSocket } from "ws";
import { createIsolatedTestDaemonEnv } from "../../../../server/src/test-utils/isolated-daemon-env.mjs";
import { withDisabledE2ESpeechEnv } from "./speech-env";
import { killProcessTree, spawnTsx } from "./spawn-node";

const execFileAsync = promisify(execFile);

/** Runs the built CLI. Its ESM graph stays out of Playwright's transforming loader. */
export async function runBuiltCli(args: string[]): Promise<string> {
  const { stdout } = await execFileAsync(
    process.execPath,
    [path.resolve(__dirname, "../../../../cli/dist/index.js"), ...args],
    { timeout: 30_000 },
  );
  return stdout;
}

export interface IsolatedHostDaemon {
  serverId: string;
  port: number;
  paseoHome: string;
  home: string;
  getPid(): number | undefined;
  restart(): Promise<void>;
  close(): Promise<void>;
}

/** Who can get into this host, as `paseo access ls` reports it. */
export async function readAccessList(daemon: IsolatedHostDaemon): Promise<{
  accounts: { label: string; devices: { id: string }[] }[];
  invitations: { id: string; target: string }[];
}> {
  return JSON.parse(await runBuiltCli(["access", "ls", "--home", daemon.paseoHome, "--json"]));
}

export interface IsolatedHostDaemonOptions {
  /** Written to the daemon's config.json; `mutableRelay` adds `daemon.relay` to it. */
  config?: { daemon?: Record<string, unknown>; [key: string]: unknown };
  environment?: Record<string, string | undefined>;
  /** Give the daemon a throwaway HOME and blank provider logins (default true). */
  isolateHome?: boolean;
  mutableRelay?: {
    enabled: boolean;
    /** Null leaves the relay Paseo hosts, for a test that keeps Relay off until it picks another. */
    endpoint?: string | null;
  };
  paseoHome?: string;
  preserveHome?: boolean;
  publishedVersion?: string;
}

async function getAvailablePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const server = net.createServer();
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const address = server.address();
      if (!address || typeof address === "string") {
        server.close(() => reject(new Error("Failed to acquire an isolated daemon port")));
        return;
      }
      server.close(() => resolve(address.port));
    });
  });
}

export async function getAvailableHostDaemonPort(): Promise<number> {
  const primaryPort = Number(process.env.E2E_DAEMON_PORT ?? 0);
  let port = await getAvailablePort();
  while (port === 6767 || port === 6768 || port === primaryPort) port = await getAvailablePort();
  return port;
}

/**
 * Resolves once this daemon answers on its port. An open TCP port is not
 * enough: the port is released before the daemon binds it, and whatever takes
 * it in between also accepts connections while the daemon exits with
 * EADDRINUSE. Only the daemon's own status reports its server id. Published
 * daemons can serve status before they accept WebSocket upgrades.
 */
async function waitForServer(
  port: number,
  child: ChildProcess,
  identity: { serverId: string; paseoHome: string },
  published: boolean,
): Promise<void> {
  const deadline = Date.now() + 90_000;
  let lastError: unknown = null;

  while (Date.now() < deadline) {
    if (child.exitCode !== null || child.signalCode !== null) {
      throw new Error(
        `Isolated host daemon exited before listening (code ${String(child.exitCode)}, signal ${String(child.signalCode)})`,
      );
    }
    try {
      // Published fixtures predate owner IPC and expose passwordless TCP.
      let request: RequestInit = {};
      if (!published) {
        const endpoint = readOwnerEndpointFromHome(identity.paseoHome);
        if (!endpoint) {
          throw new Error("Waiting for ownerEndpoint in paseo.pid");
        }
        request = ownerRequest(endpoint);
      }
      const serverId = await readServerId(port, request);
      if (serverId === identity.serverId) {
        if (published) await checkWebSocketUpgrade(port);
        return;
      }
      lastError = new Error(`Port ${port} is served by ${serverId}, not ${identity.serverId}`);
    } catch (error) {
      lastError = error;
    }
    await new Promise((resolve) => setTimeout(resolve, 100));
  }

  throw new Error(
    `Isolated host daemon did not listen on ${port}: ${
      lastError instanceof Error ? lastError.message : String(lastError)
    }`,
  );
}

async function checkWebSocketUpgrade(port: number): Promise<void> {
  const socket = new WebSocket(`ws://127.0.0.1:${port}/ws`, { handshakeTimeout: 1_000 });
  await once(socket, "open");
  socket.close();
}

async function readServerId(port: number, request: RequestInit): Promise<string> {
  const response = await fetch(`http://127.0.0.1:${port}/api/status`, {
    ...request,
    signal: AbortSignal.timeout(1_000),
  });
  if (!response.ok) throw new Error(`Status request to port ${port} returned ${response.status}`);
  const status = (await response.json()) as { serverId?: unknown };
  return String(status.serverId);
}

function withMutableRelay(
  config: NonNullable<IsolatedHostDaemonOptions["config"]>,
  relay: NonNullable<IsolatedHostDaemonOptions["mutableRelay"]>,
): NonNullable<IsolatedHostDaemonOptions["config"]> {
  if (relay.endpoint === null) {
    return { ...config, daemon: { ...config.daemon, relay: { enabled: relay.enabled } } };
  }
  const endpoint =
    relay.endpoint ??
    (process.env.E2E_RELAY_PORT ? `127.0.0.1:${process.env.E2E_RELAY_PORT}` : "127.0.0.1:9");
  return {
    ...config,
    daemon: {
      ...config.daemon,
      relay: {
        enabled: relay.enabled,
        endpoint,
        publicEndpoint: endpoint,
        useTls: false,
        publicUseTls: false,
      },
    },
  };
}

export async function startIsolatedHostDaemon(
  serverId: string,
  options: IsolatedHostDaemonOptions = {},
): Promise<IsolatedHostDaemon> {
  let port = await getAvailableHostDaemonPort();

  const metroPort = process.env.E2E_METRO_PORT;
  if (!metroPort) throw new Error("E2E_METRO_PORT is required to start an isolated host daemon");

  const paseoHome =
    options.paseoHome ?? (await mkdtemp(path.join(tmpdir(), "paseo-e2e-secondary-host-")));
  const isolateHome = options.isolateHome !== false;
  const callerSuppliedHome = options.environment?.HOME?.trim() || undefined;
  const ownedHome =
    isolateHome && !callerSuppliedHome
      ? await mkdtemp(path.join(tmpdir(), "paseo-e2e-daemon-home-"))
      : null;
  const home = ownedHome ?? callerSuppliedHome ?? homedir();
  let publishedPackageRoot: string | null = null;
  const cleanupOwnedDirectories = async (): Promise<void> => {
    if (!options.preserveHome) {
      await rm(paseoHome, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    }
    if (ownedHome && !options.preserveHome) {
      await rm(ownedHome, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    }
    if (publishedPackageRoot) {
      await rm(publishedPackageRoot, { recursive: true, force: true });
    }
  };
  if (options.publishedVersion) {
    publishedPackageRoot = await mkdtemp(path.join(tmpdir(), "paseo-e2e-published-server-"));
    await writeFile(
      path.join(publishedPackageRoot, "package.json"),
      `${JSON.stringify({ private: true })}\n`,
    );
    try {
      const npmCli = process.env.npm_execpath;
      if (!npmCli || path.basename(npmCli).toLowerCase() !== "npm-cli.js") {
        throw new Error(
          "Published-version E2E requires npm_execpath from npm. Start it through `npm run test:e2e`.",
        );
      }
      const installStartedAt = Date.now();
      execFileSync(
        process.execPath,
        [
          npmCli,
          "install",
          "--no-audit",
          "--no-fund",
          "--no-package-lock",
          `@getpaseo/server@${options.publishedVersion}`,
        ],
        { cwd: publishedPackageRoot, stdio: "ignore" },
      );
      // The registry download is setup, not behaviour under test: on a loaded runner it can take
      // most of a 60 s test budget. Give the test back the time the install took.
      const testInfo = test.info();
      testInfo.setTimeout(testInfo.timeout + (Date.now() - installStartedAt));
    } catch (error) {
      await cleanupOwnedDirectories();
      throw error;
    }
  }
  const config = options.mutableRelay
    ? withMutableRelay(options.config ?? {}, options.mutableRelay)
    : options.config;
  if (config) {
    await writeFile(
      path.join(paseoHome, "config.json"),
      `${JSON.stringify({ version: 1, ...config })}\n`,
    );
  }
  const serverDir = publishedPackageRoot
    ? path.join(publishedPackageRoot, "node_modules", "@getpaseo", "server")
    : path.resolve(__dirname, "../../../../server");
  let child: ChildProcess | null = null;
  const stopDaemon = async (): Promise<void> => {
    // The CLI owns graceful shutdown, forced cleanup and detached terminal reaping.
    await runBuiltCli(["daemon", "stop", "--home", paseoHome, "--force"]);
    await killProcessTree(child);
  };
  const spawnDaemon = async (): Promise<ChildProcess> => {
    const baseEnv = withDisabledE2ESpeechEnv(process.env);
    const daemonBaseEnv = isolateHome ? createIsolatedTestDaemonEnv(baseEnv, home) : baseEnv;
    const spawnOptions: SpawnOptions = {
      cwd: serverDir,
      env: {
        ...daemonBaseEnv,
        ...options.environment,
        PASEO_HOME: paseoHome,
        PASEO_SERVER_ID: serverId,
        PASEO_LISTEN: `127.0.0.1:${port}`,
        PASEO_CORS_ORIGINS: options.environment?.PASEO_CORS_ORIGINS
          ? `http://localhost:${metroPort},${options.environment.PASEO_CORS_ORIGINS}`
          : `http://localhost:${metroPort}`,
        PASEO_RELAY_ENABLED: options.mutableRelay ? undefined : "0",
        PASEO_NODE_ENV: "development",
        NODE_ENV: "development",
      },
      stdio: ["ignore", "ignore", "pipe"],
      detached: false,
    };
    const builtSupervisor = path.join(serverDir, "dist/scripts/supervisor-entrypoint.js");
    const useBuiltSupervisor = Boolean(
      publishedPackageRoot || (process.env.CI && existsSync(builtSupervisor)),
    );
    const spawned = useBuiltSupervisor
      ? spawn(process.execPath, ["dist/scripts/supervisor-entrypoint.js"], spawnOptions)
      : spawnTsx("scripts/supervisor-entrypoint.ts", ["--dev"], spawnOptions);

    child = spawned;
    let stderr = "";
    spawned.stderr?.on("data", (chunk: Buffer) => {
      stderr += chunk.toString("utf8");
      stderr = stderr.split("\n").slice(-40).join("\n");
    });

    try {
      await waitForServer(port, spawned, { serverId, paseoHome }, Boolean(publishedPackageRoot));
      return spawned;
    } catch (error) {
      throw new Error(
        `${error instanceof Error ? error.message : String(error)}\nDaemon stderr:\n${stderr}`,
        { cause: error },
      );
    }
  };

  // The reserved port is released before the daemon binds it, so another
  // process can take it in between. Only the first start picks a new port:
  // restart() keeps the endpoint the app already knows.
  const startOnFreePort = async (): Promise<void> => {
    for (let attempt = 1; ; attempt += 1) {
      try {
        await spawnDaemon();
        return;
      } catch (error) {
        const lostPort = error instanceof Error && error.message.includes("EADDRINUSE");
        if (!lostPort || attempt === 3) throw error;
        await stopDaemon();
        port = await getAvailableHostDaemonPort();
      }
    }
  };

  try {
    await startOnFreePort();
  } catch (error) {
    await stopDaemon();
    await cleanupOwnedDirectories();
    throw error;
  }
  let closed = false;

  return {
    serverId,
    port,
    paseoHome,
    home,
    getPid: () => child?.pid,
    restart: async () => {
      if (closed) throw new Error(`Cannot restart closed isolated daemon ${serverId}`);
      await stopDaemon();
      await spawnDaemon();
    },
    close: async () => {
      if (closed) return;
      await stopDaemon();
      await cleanupOwnedDirectories();
      closed = true;
    },
  };
}
