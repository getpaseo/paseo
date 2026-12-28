import { runWithWorkspacePortAllocationLock } from "./workspace-port-allocation-lock.js";

interface WorkspaceServicePortDeclaration {
  scriptName: string;
  port?: number;
}

export interface WorkspaceServicePortAllocationRequest {
  scriptName: string;
  reservedPorts: ReadonlySet<number>;
}

interface EnsureWorkspaceServicePortPlanOptions {
  workspaceId: string;
  services: readonly WorkspaceServicePortDeclaration[];
  allocatePort: (request: WorkspaceServicePortAllocationRequest) => Promise<number>;
  /** Daemon-wide runtime leases, read while the shared allocation lock is held. */
  getReservedPorts?: () => ReadonlySet<number>;
}

interface RefreshWorkspaceServicePortOptions {
  workspaceId: string;
  service: WorkspaceServicePortDeclaration;
  allocatePort: (request: WorkspaceServicePortAllocationRequest) => Promise<number>;
  /** Daemon-wide runtime leases, read while the shared allocation lock is held. */
  getReservedPorts?: () => ReadonlySet<number>;
}

interface PendingWorkspaceServicePortPlanToken {
  isReleased: boolean;
}

class WorkspaceServicePortPlanReleasedError extends Error {
  constructor(workspaceId: string) {
    super(`Workspace service port plan was released while being created for '${workspaceId}'`);
  }
}

async function waitForWorkspaceServicePortPlanUpdate(
  pendingPlan: Promise<Map<string, number>>,
): Promise<void> {
  try {
    await pendingPlan;
  } catch (error) {
    // Allocation failure belongs to the original request. A waiting request
    // retries against the rolled-back plan; workspace archival cancels both.
    if (error instanceof WorkspaceServicePortPlanReleasedError) throw error;
  }
}

const workspaceServicePortPlans = new Map<string, Map<string, number>>();
const pendingWorkspaceServicePortPlans = new Map<string, Promise<Map<string, number>>>();
const pendingWorkspaceServicePortPlanTokens = new Map<
  string,
  PendingWorkspaceServicePortPlanToken
>();
const servicePortOwners = new Map<number, Set<string>>();
const reservedPortsByWorkspace = new Map<string, Map<string, number>>();
const MAX_DYNAMIC_PORT_ALLOCATION_ATTEMPTS = 10;
const EMPTY_RESERVED_PORTS: ReadonlySet<number> = new Set();

export async function ensureWorkspaceServicePortPlan(
  options: EnsureWorkspaceServicePortPlanOptions,
): Promise<ReadonlyMap<string, number>> {
  const pendingPlan = pendingWorkspaceServicePortPlans.get(options.workspaceId);
  if (pendingPlan) {
    await waitForWorkspaceServicePortPlanUpdate(pendingPlan);
    return ensureWorkspaceServicePortPlan(options);
  }

  const existingPlan =
    workspaceServicePortPlans.get(options.workspaceId) ?? new Map<string, number>();
  if (options.services.every((service) => existingPlan.has(service.scriptName))) {
    return new Map(existingPlan);
  }

  return new Map(await startWorkspaceServicePortPlanUpdate(options));
}

export function requirePlannedWorkspaceServicePort(
  plan: ReadonlyMap<string, number>,
  scriptName: string,
): number {
  const port = plan.get(scriptName);
  if (port === undefined) {
    throw new Error(`Service '${scriptName}' is missing from workspace service port plan`);
  }
  return port;
}

/** Returns every dynamic or configured service port already leased by the daemon. */
export function getAllReservedWorkspaceServicePorts(): ReadonlySet<number> {
  const ports = new Set<number>();
  for (const plan of workspaceServicePortPlans.values()) {
    for (const port of plan.values()) {
      ports.add(port);
    }
  }
  for (const port of servicePortOwners.keys()) {
    ports.add(port);
  }
  return ports;
}

/** Restore the selected port of a service whose worker survived daemon restart. */
export async function adoptWorkspaceServicePort(options: {
  workspaceId: string;
  scriptName: string;
  port: number;
}): Promise<void> {
  if (!Number.isSafeInteger(options.port) || options.port < 1 || options.port > 65_535) {
    throw new Error(`Invalid recovered service port ${options.port}`);
  }
  await runWithWorkspacePortAllocationLock(async () => {
    const plan = workspaceServicePortPlans.get(options.workspaceId) ?? new Map<string, number>();
    const previous = plan.get(options.scriptName);
    if (previous !== undefined && previous !== options.port) {
      throw new Error(`Service '${options.scriptName}' already owns a different port`);
    }
    // Workspaces may explicitly share a port. Keep each surviving owner's claim.
    reserveServicePort(options);
    plan.set(options.scriptName, options.port);
    workspaceServicePortPlans.set(options.workspaceId, plan);
  });
}

export function releaseWorkspaceServicePortPlan(workspaceId: string): void {
  const pendingToken = pendingWorkspaceServicePortPlanTokens.get(workspaceId);
  if (pendingToken) pendingToken.isReleased = true;
  workspaceServicePortPlans.delete(workspaceId);
  const reservedPorts = reservedPortsByWorkspace.get(workspaceId);
  if (!reservedPorts) return;

  for (const [scriptName, port] of reservedPorts) {
    releaseServicePortReservation({ workspaceId, scriptName, port });
  }
  reservedPortsByWorkspace.delete(workspaceId);
}

/** Releases one service lease when another runtime takes over its name. */
export async function releaseWorkspaceServicePort(
  workspaceId: string,
  scriptName: string,
): Promise<void> {
  await releaseWorkspaceServicePorts(workspaceId, [scriptName]);
}

/** Releases a set of service leases atomically when project launches suppress idle services. */
export async function releaseWorkspaceServicePorts(
  workspaceId: string,
  scriptNames: readonly string[],
): Promise<void> {
  if (scriptNames.length === 0) return;
  await runWithWorkspacePortAllocationLock(async () => {
    const plan = workspaceServicePortPlans.get(workspaceId);
    if (!plan) return;
    for (const scriptName of new Set(scriptNames)) {
      const port = plan.get(scriptName);
      if (port === undefined) continue;
      plan.delete(scriptName);
      releaseServicePortReservation({ workspaceId, scriptName, port });
    }
    if (plan?.size === 0) workspaceServicePortPlans.delete(workspaceId);
  });
}

interface WorkspaceServicePortPlanUpdateOptions extends EnsureWorkspaceServicePortPlanOptions {
  refreshScriptName?: string;
}

function startWorkspaceServicePortPlanUpdate(
  options: WorkspaceServicePortPlanUpdateOptions,
): Promise<Map<string, number>> {
  const token: PendingWorkspaceServicePortPlanToken = { isReleased: false };
  const plan = runWithWorkspacePortAllocationLock(() =>
    createPendingWorkspaceServicePortPlan({ ...options, token }),
  );
  pendingWorkspaceServicePortPlans.set(options.workspaceId, plan);
  pendingWorkspaceServicePortPlanTokens.set(options.workspaceId, token);
  return plan;
}

async function createPendingWorkspaceServicePortPlan(
  options: WorkspaceServicePortPlanUpdateOptions & { token: PendingWorkspaceServicePortPlanToken },
): Promise<Map<string, number>> {
  // Read under the allocation lock: a queued release may have removed an entry
  // since this update was requested.
  const existingPlan =
    workspaceServicePortPlans.get(options.workspaceId) ?? new Map<string, number>();
  const previousReservedPorts = new Map(reservedPortsByWorkspace.get(options.workspaceId));
  const retainedPlan = new Map(existingPlan);
  if (options.refreshScriptName !== undefined) retainedPlan.delete(options.refreshScriptName);
  try {
    const updatedPlan = await buildWorkspaceServicePortPlan({
      workspaceId: options.workspaceId,
      services: options.services,
      allocatePort: options.allocatePort,
      getReservedPorts: options.getReservedPorts,
      existingPlan: retainedPlan,
    });
    const plan = new Map(existingPlan);
    for (const [scriptName, port] of updatedPlan) plan.set(scriptName, port);
    if (options.token.isReleased) {
      throw new WorkspaceServicePortPlanReleasedError(options.workspaceId);
    }
    for (const [scriptName, port] of previousReservedPorts) {
      if (plan.get(scriptName) !== port) {
        releaseServicePortReservation({ workspaceId: options.workspaceId, scriptName, port });
      }
    }
    workspaceServicePortPlans.set(options.workspaceId, plan);
    return plan;
  } catch (error) {
    const reservedPorts = reservedPortsByWorkspace.get(options.workspaceId);
    if (reservedPorts) {
      for (const [scriptName, port] of reservedPorts) {
        if (options.token.isReleased || previousReservedPorts.get(scriptName) !== port) {
          releaseServicePortReservation({ workspaceId: options.workspaceId, scriptName, port });
        }
      }
    }
    if (!options.token.isReleased) {
      for (const [scriptName, port] of previousReservedPorts) {
        reserveServicePort({ workspaceId: options.workspaceId, scriptName, port });
      }
    }
    if (options.token.isReleased)
      throw new WorkspaceServicePortPlanReleasedError(options.workspaceId);
    throw error;
  } finally {
    pendingWorkspaceServicePortPlans.delete(options.workspaceId);
    pendingWorkspaceServicePortPlanTokens.delete(options.workspaceId);
  }
}

async function buildWorkspaceServicePortPlan(options: {
  existingPlan: ReadonlyMap<string, number>;
  workspaceId: string;
  services: readonly WorkspaceServicePortDeclaration[];
  allocatePort: (request: WorkspaceServicePortAllocationRequest) => Promise<number>;
  getReservedPorts: (() => ReadonlySet<number>) | undefined;
}): Promise<Map<string, number>> {
  const runtimeReservedPorts = options.getReservedPorts?.() ?? EMPTY_RESERVED_PORTS;
  const explicitPortOwners = new Map<number, string>(
    Array.from(options.existingPlan, ([scriptName, port]) => [port, scriptName]),
  );
  for (const service of options.services) {
    if (options.existingPlan.has(service.scriptName)) continue;
    if (service.port === undefined) continue;
    assertPortIsNotReservedByRuntimeBlock(service, runtimeReservedPorts);
    if (explicitPortOwners.has(service.port)) {
      throw new Error(`Service '${service.scriptName}' has a duplicate port ${service.port}`);
    }
    explicitPortOwners.set(service.port, service.scriptName);
  }

  const plan = new Map(options.existingPlan);
  for (const service of options.services) {
    if (plan.has(service.scriptName)) continue;
    if (service.port !== undefined) {
      plan.set(service.scriptName, service.port);
      continue;
    }
    const reservedPorts = new Set([
      ...runtimeReservedPorts,
      ...explicitPortOwners.keys(),
      ...plan.values(),
    ]);
    plan.set(
      service.scriptName,
      await resolveServicePort({
        service,
        workspaceId: options.workspaceId,
        allocatePort: options.allocatePort,
        reservedPorts,
      }),
    );
  }

  return plan;
}

export async function refreshWorkspaceServicePort(
  options: RefreshWorkspaceServicePortOptions,
): Promise<number> {
  const pendingPlan = pendingWorkspaceServicePortPlans.get(options.workspaceId);
  if (pendingPlan) {
    await waitForWorkspaceServicePortPlanUpdate(pendingPlan);
    return refreshWorkspaceServicePort(options);
  }

  const plan = await startWorkspaceServicePortPlanUpdate({
    workspaceId: options.workspaceId,
    services: [options.service],
    allocatePort: options.allocatePort,
    getReservedPorts: options.getReservedPorts,
    refreshScriptName: options.service.scriptName,
  });
  return requirePlannedWorkspaceServicePort(plan, options.service.scriptName);
}

async function resolveServicePort(options: {
  service: WorkspaceServicePortDeclaration;
  workspaceId: string;
  allocatePort: (request: WorkspaceServicePortAllocationRequest) => Promise<number>;
  reservedPorts: ReadonlySet<number>;
}): Promise<number> {
  const { service, workspaceId, allocatePort, reservedPorts } = options;
  if (service.port !== undefined) {
    if (reservedPorts.has(service.port)) {
      throw new Error(`Service '${service.scriptName}' has a duplicate port ${service.port}`);
    }
    return service.port;
  }

  const serviceOwner = toServiceOwner(workspaceId, service.scriptName);
  for (let attempt = 0; attempt < MAX_DYNAMIC_PORT_ALLOCATION_ATTEMPTS; attempt += 1) {
    const unavailablePorts = new Set(reservedPorts);
    for (const [port, owners] of servicePortOwners) {
      if (owners.size > 1 || !owners.has(serviceOwner)) unavailablePorts.add(port);
    }
    const port = await allocatePort({
      scriptName: service.scriptName,
      reservedPorts: unavailablePorts,
    });
    if (reservedPorts.has(port)) continue;
    const owners = servicePortOwners.get(port);
    if (owners && (owners.size > 1 || !owners.has(serviceOwner))) continue;
    reserveServicePort({ workspaceId, scriptName: service.scriptName, port });
    return port;
  }
  throw new Error(
    `Could not allocate a unique port for service '${service.scriptName}' after ${MAX_DYNAMIC_PORT_ALLOCATION_ATTEMPTS} attempts`,
  );
}

function reserveServicePort(options: {
  workspaceId: string;
  scriptName: string;
  port: number;
}): void {
  const owners = servicePortOwners.get(options.port) ?? new Set<string>();
  owners.add(toServiceOwner(options.workspaceId, options.scriptName));
  servicePortOwners.set(options.port, owners);
  const workspacePorts = reservedPortsByWorkspace.get(options.workspaceId) ?? new Map();
  workspacePorts.set(options.scriptName, options.port);
  reservedPortsByWorkspace.set(options.workspaceId, workspacePorts);
}

function releaseServicePortReservation(options: {
  workspaceId: string;
  scriptName: string;
  port: number;
}): void {
  const owners = servicePortOwners.get(options.port);
  owners?.delete(toServiceOwner(options.workspaceId, options.scriptName));
  if (owners?.size === 0) servicePortOwners.delete(options.port);
  const workspacePorts = reservedPortsByWorkspace.get(options.workspaceId);
  if (workspacePorts?.get(options.scriptName) === options.port) {
    workspacePorts.delete(options.scriptName);
    if (workspacePorts.size === 0) {
      reservedPortsByWorkspace.delete(options.workspaceId);
    }
  }
}

function toServiceOwner(workspaceId: string, scriptName: string): string {
  return `${workspaceId}\0${scriptName}`;
}

function assertPortIsNotReservedByRuntimeBlock(
  service: WorkspaceServicePortDeclaration,
  runtimeReservedPorts: ReadonlySet<number>,
): void {
  if (service.port === undefined || !runtimeReservedPorts.has(service.port)) return;
  throw new Error(
    `Service '${service.scriptName}' has a port reserved by a workspace runtime block: ${service.port}`,
  );
}
