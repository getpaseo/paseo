import net from "node:net";
import { execCommand } from "../utils/spawn.js";
import { applyLaunchWrap } from "../utils/launch-wrap.js";
import {
  prepareLifecycleCommand,
  type PrepareWorktreeLifecycleCommand,
} from "../utils/worktree.js";
import type { PaseoServicePortAllocation } from "@getpaseo/protocol/paseo-config-schema";

const PORT_SCRIPT_TIMEOUT_MS = 10_000;
const PORT_SCRIPT_MAX_OUTPUT_BYTES = 1024;
const TCP_PORT_MIN = 1;
const TCP_PORT_MAX = 65_535;
const MAX_DEFAULT_PORT_ALLOCATION_ATTEMPTS = 10;

interface PortRange {
  start: number;
  end: number;
}

export interface AllocateWorkspaceServicePortOptions {
  allocation: PaseoServicePortAllocation | undefined;
  cwd: string;
  scriptName: string;
  workspaceId: string;
  branchName: string | null;
  reservedPorts?: ReadonlySet<number>;
  /** Lets plugins wrap or refuse the port script before it runs; see `command.run.before`. */
  prepareCommand?: PrepareWorktreeLifecycleCommand;
  /** Number of contiguous ports requested by a workspace-level caller. */
  portCount?: number;
  /** Injectable only to make ephemeral allocation deterministic in tests. */
  findFreePort?: () => Promise<number>;
}

export async function allocateWorkspaceServicePort(
  options: AllocateWorkspaceServicePortOptions,
): Promise<number> {
  if (options.allocation?.portScript) {
    return await allocatePortFromScript({
      cwd: options.cwd,
      command: options.allocation.portScript,
      scriptName: options.scriptName,
      workspaceId: options.workspaceId,
      branchName: options.branchName,
      reservedPorts: options.reservedPorts,
      prepareCommand: options.prepareCommand,
      portCount: options.portCount,
    });
  }
  if (options.allocation?.range) {
    return await allocatePortFromRange(
      parsePortRange(options.allocation.range),
      options.reservedPorts ?? new Set(),
    );
  }
  return await allocateDefaultPort(
    options.reservedPorts ?? new Set(),
    options.findFreePort ?? findFreePort,
  );
}

async function allocateDefaultPort(
  reservedPorts: ReadonlySet<number>,
  findPort: () => Promise<number>,
): Promise<number> {
  for (let attempt = 0; attempt < MAX_DEFAULT_PORT_ALLOCATION_ATTEMPTS; attempt += 1) {
    const port = await findPort();
    if (!reservedPorts.has(port)) return port;
  }
  throw new Error(
    `Could not allocate an unreserved service port after ${MAX_DEFAULT_PORT_ALLOCATION_ATTEMPTS} attempts`,
  );
}

async function allocatePortFromScript(options: {
  cwd: string;
  command: string;
  scriptName: string;
  workspaceId: string;
  branchName: string | null;
  reservedPorts: ReadonlySet<number> | undefined;
  prepareCommand: PrepareWorktreeLifecycleCommand | undefined;
  portCount: number | undefined;
}): Promise<number> {
  const prepared = await prepareLifecycleCommand({
    prepare: options.prepareCommand,
    command: {
      command: options.command,
      env: {
        PASEO_SCRIPTNAME: options.scriptName,
        PASEO_WORKSPACE_ID: options.workspaceId,
        PASEO_BRANCH_NAME: options.branchName ?? "",
        PASEO_WORKTREE_PATH: options.cwd,
        ...(options.portCount ? { PASEO_PORT_COUNT: String(options.portCount) } : {}),
      },
    },
    fail: (message) => new Error(`Service port script '${options.command}' refused: ${message}`),
  });
  const launch = applyLaunchWrap(
    {
      command: options.command,
      args: [options.scriptName, options.workspaceId, options.branchName ?? "", options.cwd],
    },
    prepared.wrap,
  );
  let result: { stdout: string; stderr: string };
  try {
    result = await execCommand(launch.command, launch.args, {
      cwd: options.cwd,
      envOverlay: prepared.env,
      timeout: PORT_SCRIPT_TIMEOUT_MS,
      maxBuffer: PORT_SCRIPT_MAX_OUTPUT_BYTES,
      shell: false,
    });
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error);
    throw new Error(`Service port script '${options.command}' failed: ${detail}`, { cause: error });
  }

  const output = result.stdout.trim();
  if (!/^\d+$/.test(output)) {
    throw new Error(`Service port script '${options.command}' must print exactly one TCP port`);
  }
  const port = Number(output);
  if (!isValidTcpPort(port)) {
    throw new Error(
      `Service port script '${options.command}' returned invalid TCP port '${output}'`,
    );
  }
  if (options.reservedPorts?.has(port)) {
    throw new Error(`Service port script '${options.command}' returned reserved port ${port}`);
  }
  return port;
}

async function allocatePortFromRange(
  range: PortRange,
  reservedPorts: ReadonlySet<number>,
): Promise<number> {
  const count = range.end - range.start + 1;
  const startOffset = Math.floor(Math.random() * count);
  for (let offset = 0; offset < count; offset += 1) {
    const port = range.start + ((startOffset + offset) % count);
    if (reservedPorts.has(port)) continue;
    if (await isPortAvailable(port)) return port;
  }
  throw new Error(`No available service port in configured range ${range.start}-${range.end}`);
}

function parsePortRange(value: string): PortRange {
  const [start, end] = value.split("-").map(Number);
  if (!isValidTcpPort(start) || !isValidTcpPort(end) || start > end) {
    throw new Error(`Invalid service port range '${value}'`);
  }
  return { start, end };
}

function isValidTcpPort(port: number): boolean {
  return Number.isInteger(port) && port >= TCP_PORT_MIN && port <= TCP_PORT_MAX;
}

async function isPortAvailable(port: number): Promise<boolean> {
  return await new Promise((resolve) => {
    const server = net.createServer();
    server.unref();
    server.once("error", () => resolve(false));
    server.listen(port, "127.0.0.1", () => {
      server.close((error) => resolve(!error));
    });
  });
}

export function findFreePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const server = net.createServer();
    server.unref();
    server.listen(0, "127.0.0.1", () => {
      const address = server.address();
      if (!address || typeof address === "string") {
        server.close();
        reject(new Error("Failed to get assigned port"));
        return;
      }
      const { port } = address;
      server.close((err) => {
        if (err) reject(err);
        else resolve(port);
      });
    });
    server.on("error", reject);
  });
}
