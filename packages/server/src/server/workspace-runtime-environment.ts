import { createHash } from "node:crypto";
import net from "node:net";
import type { PrepareWorktreeLifecycleCommand } from "../utils/worktree.js";
import type { PaseoServicePortAllocation } from "@getpaseo/protocol/paseo-config-schema";
import { findFreePort } from "./workspace-service-port-allocator.js";
import { runWithWorkspacePortAllocationLock } from "./workspace-port-allocation-lock.js";
import { allocateWorkspaceServicePort } from "./workspace-service-port-allocator.js";

const DEFAULT_WORKSPACE_PORT_BLOCK_SIZE = 100;
const MAX_WORKSPACE_PORT_BLOCK_ALLOCATION_ATTEMPTS = 50;
const MIN_TCP_PORT = 1;
const MAX_TCP_PORT = 65_535;

export interface WorkspaceRuntimeEnvironment {
  portBase: number;
  portEnd: number;
  portCount: number;
  composeProjectName: string;
  env: Record<string, string>;
  reservedPorts: ReadonlySet<number>;
}

export interface EnsureWorkspaceRuntimeEnvironmentInput {
  workspaceId: string;
  cwd: string;
  branchName: string | null;
  allocation: PaseoServicePortAllocation | undefined;
  prepareCommand?: PrepareWorktreeLifecycleCommand;
  /** Service ports must remain available outside the block. */
  excludedPorts?: ReadonlySet<number> | (() => ReadonlySet<number>);
}

export interface AdoptWorkspaceRuntimeEnvironmentInput {
  workspaceId: string;
  portBase: number;
  portCount: number;
}

export interface WorkspaceRuntimeEnvironmentServiceOptions {
  /** Injectable only to make allocation ordering deterministic in tests. */
  random?: () => number;
  /** Injectable only to make availability checks deterministic in tests. */
  checkPortAvailable?: (port: number) => Promise<boolean>;
  /** Injectable only to make ephemeral allocation deterministic in tests. */
  findFreePort?: () => Promise<number>;
}

interface StoredWorkspaceRuntimeEnvironment extends WorkspaceRuntimeEnvironment {
  reservedPorts: Set<number>;
}

/**
 * A daemon-lifetime lease shared by a workspace launch and commands that opt
 * into a workspace port block. The lease is deliberately independent from
 * service definitions, so Compose and host processes use the same values.
 */
export class WorkspaceRuntimeEnvironmentService {
  private readonly environments = new Map<string, StoredWorkspaceRuntimeEnvironment>();
  private readonly pending = new Map<string, Promise<StoredWorkspaceRuntimeEnvironment>>();
  private readonly random: () => number;
  private readonly checkPortAvailable: (port: number) => Promise<boolean>;
  private readonly findFreePort: () => Promise<number>;

  constructor(options: WorkspaceRuntimeEnvironmentServiceOptions = {}) {
    this.random = options.random ?? Math.random;
    this.checkPortAvailable = options.checkPortAvailable ?? checkPortAvailable;
    this.findFreePort = options.findFreePort ?? findFreePort;
  }

  async ensure(
    input: EnsureWorkspaceRuntimeEnvironmentInput,
  ): Promise<WorkspaceRuntimeEnvironment> {
    const existing = this.environments.get(input.workspaceId);
    if (existing) {
      return cloneEnvironment(existing);
    }

    let pending = this.pending.get(input.workspaceId);
    if (!pending) {
      let created!: Promise<StoredWorkspaceRuntimeEnvironment>;
      created = this.create(input, () => this.pending.get(input.workspaceId) === created);
      pending = created;
      this.pending.set(input.workspaceId, pending);
    }

    try {
      const environment = await pending;
      if (this.environments.get(input.workspaceId) !== environment) {
        throw new Error("Workspace runtime environment was released during allocation");
      }
      return cloneEnvironment(environment);
    } finally {
      if (this.pending.get(input.workspaceId) === pending) {
        this.pending.delete(input.workspaceId);
      }
    }
  }

  get(workspaceId: string): WorkspaceRuntimeEnvironment | null {
    const environment = this.environments.get(workspaceId);
    return environment ? cloneEnvironment(environment) : null;
  }

  /** Restores a lease already owned by a launch that survived a daemon restart. */
  async adopt(input: AdoptWorkspaceRuntimeEnvironmentInput): Promise<WorkspaceRuntimeEnvironment> {
    // A surviving process owns this block. Cancel a newer allocation that may
    // have started before launch recovery observed the terminal.
    this.pending.delete(input.workspaceId);
    return await runWithWorkspacePortAllocationLock(async () => {
      const existing = this.environments.get(input.workspaceId);
      if (existing) {
        if (existing.portBase !== input.portBase || existing.portCount !== input.portCount) {
          throw new Error(`Workspace '${input.workspaceId}' already owns a different port block`);
        }
        return cloneEnvironment(existing);
      }
      if (!isValidTcpBlock(input.portBase, input.portCount)) {
        throw new Error(
          `Workspace port block ${input.portBase}-${input.portBase + input.portCount - 1} is outside the TCP port range`,
        );
      }
      if (this.findReservedPort(input.portBase, input.portCount) !== null) {
        throw new Error(
          `Workspace port block ${input.portBase}-${input.portBase + input.portCount - 1} overlaps another workspace lease`,
        );
      }

      const environment = buildEnvironment(input.workspaceId, input.portBase, input.portCount);
      this.environments.set(input.workspaceId, environment);
      return cloneEnvironment(environment);
    });
  }

  getReservedPorts(): ReadonlySet<number> {
    const ports = new Set<number>();
    for (const environment of this.environments.values()) {
      for (const port of environment.reservedPorts) {
        ports.add(port);
      }
    }
    return ports;
  }

  release(workspaceId: string): void {
    this.environments.delete(workspaceId);
    // A released workspace must not let an in-flight allocation commit after
    // teardown. Deleting the pending promise also lets a later workspace with
    // the same ID allocate a fresh environment.
    this.pending.delete(workspaceId);
  }

  private async create(
    input: EnsureWorkspaceRuntimeEnvironmentInput,
    isCurrent: () => boolean,
  ): Promise<StoredWorkspaceRuntimeEnvironment> {
    return await runWithWorkspacePortAllocationLock(async () => {
      if (!isCurrent()) {
        throw new Error("Workspace runtime environment was released during allocation");
      }
      const portCount = input.allocation?.blockSize ?? DEFAULT_WORKSPACE_PORT_BLOCK_SIZE;
      const excludedPorts = resolveExcludedPorts(input.excludedPorts);
      const base = await this.allocatePortBlock({ ...input, excludedPorts, portCount });
      const environment = buildEnvironment(input.workspaceId, base, portCount);
      if (!isCurrent()) {
        throw new Error("Workspace runtime environment was released during allocation");
      }
      this.environments.set(input.workspaceId, environment);
      return environment;
    });
  }

  private async allocatePortBlock(
    input: Omit<EnsureWorkspaceRuntimeEnvironmentInput, "excludedPorts"> & {
      excludedPorts?: ReadonlySet<number>;
      portCount: number;
    },
  ): Promise<number> {
    const { allocation, portCount } = input;
    if (allocation?.portScript) {
      const base = await allocateWorkspaceServicePort({
        allocation,
        cwd: input.cwd,
        scriptName: "@workspace",
        prepareCommand: input.prepareCommand,
        workspaceId: input.workspaceId,
        branchName: input.branchName,
        reservedPorts: new Set([...this.getReservedPorts(), ...(input.excludedPorts ?? [])]),
        portCount,
      });
      this.assertValidBlock(base, portCount, input.excludedPorts);
      if (this.findReservedPort(base, portCount) !== null) {
        throw new Error(
          `Workspace port script returned an already leased block starting at ${base}`,
        );
      }
      return base;
    }

    if (allocation?.range) {
      const range = parseRange(allocation.range);
      if (range.end - range.start + 1 < portCount) {
        throw new Error(
          `Workspace port block size ${portCount} does not fit in configured range ${allocation.range}`,
        );
      }
      const candidateCount = range.end - range.start - portCount + 2;
      const startOffset = Math.floor(this.random() * candidateCount);
      for (let offset = 0; offset < candidateCount; ) {
        const candidateOffset = (startOffset + offset) % candidateCount;
        const base = range.start + candidateOffset;
        const conflict = await this.findUnavailablePort(base, portCount, input.excludedPorts);
        if (conflict === null) {
          return base;
        }
        // Every intervening candidate still contains this conflicting port.
        // Stop at the wrap boundary so lower candidates are not skipped.
        offset += Math.min(conflict - base + 1, candidateCount - candidateOffset);
      }
      throw new Error(`No available workspace port block in configured range ${allocation.range}`);
    }

    for (let attempt = 0; attempt < MAX_WORKSPACE_PORT_BLOCK_ALLOCATION_ATTEMPTS; attempt += 1) {
      const base = await this.findFreePort();
      if (!isValidTcpBlock(base, portCount)) {
        continue;
      }
      if ((await this.findUnavailablePort(base, portCount, input.excludedPorts)) === null) {
        return base;
      }
    }
    throw new Error(
      `Could not allocate a contiguous workspace port block after ${MAX_WORKSPACE_PORT_BLOCK_ALLOCATION_ATTEMPTS} attempts`,
    );
  }

  private assertValidBlock(
    base: number,
    portCount: number,
    excludedPorts: ReadonlySet<number> | undefined,
  ): void {
    const end = base + portCount - 1;
    if (!isValidTcpBlock(base, portCount)) {
      throw new Error(`Workspace port block ${base}-${end} is outside the TCP port range`);
    }
    if (findIntersectingPort(base, portCount, excludedPorts) !== null) {
      throw new Error(`Workspace port block ${base}-${end} overlaps an explicit service port`);
    }
  }

  private findReservedPort(base: number, portCount: number): number | null {
    const end = base + portCount - 1;
    for (const environment of this.environments.values()) {
      if (base <= environment.portEnd && end >= environment.portBase) {
        return Math.max(base, environment.portBase);
      }
    }
    return null;
  }

  private async findUnavailablePort(
    base: number,
    portCount: number,
    excludedPorts: ReadonlySet<number> | undefined,
  ): Promise<number | null> {
    const reserved = this.findReservedPort(base, portCount);
    if (reserved !== null) return reserved;
    const excluded = findIntersectingPort(base, portCount, excludedPorts);
    if (excluded !== null) return excluded;
    this.assertValidBlock(base, portCount, excludedPorts);
    for (let port = base; port < base + portCount; port += 1) {
      if (!(await this.checkPortAvailable(port))) {
        return port;
      }
    }
    return null;
  }
}

function isValidTcpBlock(base: number, portCount: number): boolean {
  const end = base + portCount - 1;
  return (
    Number.isInteger(base) &&
    Number.isInteger(portCount) &&
    portCount > 0 &&
    base >= MIN_TCP_PORT &&
    end <= MAX_TCP_PORT
  );
}

function buildEnvironment(
  workspaceId: string,
  portBase: number,
  portCount: number,
): StoredWorkspaceRuntimeEnvironment {
  const portEnd = portBase + portCount - 1;
  const reservedPorts = new Set<number>();
  for (let port = portBase; port <= portEnd; port += 1) {
    reservedPorts.add(port);
  }
  const composeProjectName = `paseo_${createHash("sha256")
    .update(workspaceId)
    .digest("hex")
    .slice(0, 12)}`;
  return {
    portBase,
    portEnd,
    portCount,
    composeProjectName,
    env: {
      PASEO_WORKSPACE_ID: workspaceId,
      PASEO_PORT_BASE: String(portBase),
      PASEO_PORT_END: String(portEnd),
      PASEO_PORT_COUNT: String(portCount),
      PASEO_COMPOSE_PROJECT_NAME: composeProjectName,
      // Overlay instead of inheriting an ambient value: every unit in this
      // workspace must address the same Compose project.
      COMPOSE_PROJECT_NAME: composeProjectName,
    },
    reservedPorts,
  };
}

function cloneEnvironment(
  environment: StoredWorkspaceRuntimeEnvironment,
): WorkspaceRuntimeEnvironment {
  return {
    portBase: environment.portBase,
    portEnd: environment.portEnd,
    portCount: environment.portCount,
    composeProjectName: environment.composeProjectName,
    env: { ...environment.env },
    reservedPorts: new Set(environment.reservedPorts),
  };
}

function parseRange(value: string): { start: number; end: number } {
  const [start, end] = value.split("-").map(Number);
  if (
    !Number.isInteger(start) ||
    !Number.isInteger(end) ||
    start < MIN_TCP_PORT ||
    end > MAX_TCP_PORT ||
    start > end
  ) {
    throw new Error(`Invalid workspace port range '${value}'`);
  }
  return { start, end };
}

function findIntersectingPort(
  base: number,
  portCount: number,
  ports: ReadonlySet<number> | undefined,
): number | null {
  if (!ports) return null;
  const end = base + portCount - 1;
  for (const port of ports) {
    if (port >= base && port <= end) return port;
  }
  return null;
}

function resolveExcludedPorts(
  source: ReadonlySet<number> | (() => ReadonlySet<number>) | undefined,
): ReadonlySet<number> | undefined {
  return typeof source === "function" ? source() : source;
}

async function checkPortAvailable(port: number): Promise<boolean> {
  if (!(await checkPortAvailableOnHost(port, "127.0.0.1"))) {
    return false;
  }
  return await checkPortAvailableOnHost(port, "::1");
}

async function checkPortAvailableOnHost(port: number, host: "127.0.0.1" | "::1"): Promise<boolean> {
  return await new Promise((resolve) => {
    const server = net.createServer();
    server.unref();
    server.once("error", (error: NodeJS.ErrnoException) => {
      if (host === "::1" && (error.code === "EAFNOSUPPORT" || error.code === "EADDRNOTAVAIL")) {
        resolve(true);
        return;
      }
      resolve(false);
    });
    server.listen({ port, host, ipv6Only: host === "::1" }, () => {
      server.close((error) => resolve(!error));
    });
  });
}
