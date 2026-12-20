import { randomUUID } from "node:crypto";
import { readFile, rename } from "node:fs/promises";
import { z } from "zod";
import {
  OrderRecordSchema,
  OrderTargetsSetRequestSchema,
  OrderSetRequestSchema,
  OrderSetResponseSchema,
  orderScopeKey,
  ordersEqual,
  type OrderRecord,
  type OrderScope,
} from "@getpaseo/protocol/ordering";
import { writeJsonFileAtomic } from "../atomic-file.js";

const MAX_FORGOTTEN_DEVICES = 32;
const MAX_DEVICE_WORKSPACES = 4096;
const MAX_WORKSPACE_TARGETS = 4096;
const MAX_CLIENT_ID_LENGTH = 4096;
const DEFAULT_SOURCE_DETACH_GRACE_MS = 30_000;

export class InactiveOrderScopeError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "InactiveOrderScopeError";
  }
}

export interface OrderChange {
  scope: OrderScope;
  record: OrderRecord | null;
}
export type OrderSetInput = Omit<z.infer<typeof OrderSetRequestSchema>, "type" | "requestId">;
export type OrderSetResult = Omit<z.infer<typeof OrderSetResponseSchema>["payload"], "requestId">;
export interface OrderingServiceInput {
  filePath: string;
  validate: (input: OrderSetInput) => Promise<void>;
  write?: typeof writeJsonFileAtomic;
  logger?: { error(obj: unknown, msg?: string): void };
  sourceDetachGraceMs?: number;
}
export interface OrderDevice {
  principalId: string;
  clientId: string;
}
export interface OrderDeviceLease extends OrderDevice {
  epoch: number;
  sourceId?: string;
}
export interface OrderPruneSnapshot {
  projectIds: ReadonlySet<string>;
  workspaceIds: ReadonlySet<string>;
  pinnedWorkspaceIds: ReadonlySet<string>;
}
export interface OrderPruneInput {
  load: () => Promise<OrderPruneSnapshot>;
}
export interface OrderSubscriptionInput {
  principalId: string;
  listener: (change: OrderChange) => void;
}
export interface AuthorizedOrderSetInput extends OrderSetInput {
  principalId: string;
  device?: OrderDeviceLease;
}
export interface OrderTargetsInput extends Omit<
  z.infer<typeof OrderTargetsSetRequestSchema>,
  "type" | "requestId"
> {
  device: OrderDeviceLease;
}
const DeviceWorkspaceSchema = z.object({
  workspaceId: z.string().min(1).max(4096),
  targets: z.array(z.string().min(1).max(4096)),
});
const DeviceSchema = z.object({
  principalId: z.string(),
  clientId: z.string(),
  epoch: z.number().int().nonnegative(),
  revision: z.number().int().nonnegative(),
  workspaces: z.array(DeviceWorkspaceSchema),
  forgottenAt: z.number().int().nonnegative().optional(),
});
const PrincipalSchema = z.object({
  principalId: z.string(),
  records: z.array(OrderRecordSchema),
  evictedEpochFloor: z.number().int().nonnegative().optional(),
});
const StateSchema = z.object({
  principals: z.array(PrincipalSchema),
  devices: z.array(DeviceSchema),
});
type State = z.infer<typeof StateSchema>;
type Device = z.infer<typeof DeviceSchema>;
type Principal = z.infer<typeof PrincipalSchema>;

function assertInventoryBounds(workspaces: readonly Device["workspaces"][number][]): void {
  if (workspaces.length > MAX_DEVICE_WORKSPACES) {
    throw new Error(`Ordering target inventory exceeds ${MAX_DEVICE_WORKSPACES} workspaces`);
  }
  for (const workspace of workspaces) {
    if (workspace.targets.length > MAX_WORKSPACE_TARGETS) {
      throw new Error(
        `Ordering target inventory for workspace ${workspace.workspaceId} exceeds ${MAX_WORKSPACE_TARGETS} targets`,
      );
    }
  }
}

function assertValidClientId(clientId: string): void {
  if (clientId.length === 0 || clientId.length > MAX_CLIENT_ID_LENGTH) {
    throw new Error("Invalid ordering clientId");
  }
}

function mergeDeviceWorkspaces(
  workspaces: readonly Device["workspaces"][number][],
): Device["workspaces"] {
  const merged = new Map<string, Set<string>>();
  for (const workspace of workspaces) {
    let targets = merged.get(workspace.workspaceId);
    if (!targets) {
      targets = new Set<string>();
      merged.set(workspace.workspaceId, targets);
    }
    for (const target of workspace.targets) targets.add(target);
  }
  return [...merged].map(([workspaceId, targets]) => ({
    workspaceId,
    targets: [...targets],
  }));
}

export class OrderDeviceForgottenError extends Error {
  constructor() {
    super("Device ordering preferences were forgotten; reconnect to register again");
    this.name = "OrderDeviceForgottenError";
  }
}
export class OrderingService {
  private state: State = { principals: [], devices: [] };
  private readonly listeners = new Set<OrderSubscriptionInput>();
  private readonly liveSources = new Map<string, Map<string, Device["workspaces"]>>();
  private readonly activeSources = new Map<string, Set<string>>();
  private readonly inFlightTargetSources = new Map<string, Set<string>>();
  private readonly inFlightWriteSources = new Map<string, Set<string>>();
  private readonly detachGraceTimers = new Map<
    string,
    Map<string, ReturnType<typeof setTimeout>>
  >();
  private readonly frozenSources = new Map<string, Set<string>>();
  private readonly memoryEpochs = new Map<string, number>();
  private shuttingDown = false;
  private queue: Promise<void> = Promise.resolve();
  private readonly write: typeof writeJsonFileAtomic;
  private readonly sourceDetachGraceMs: number;
  constructor(private readonly input: OrderingServiceInput) {
    this.write = input.write ?? writeJsonFileAtomic;
    this.sourceDetachGraceMs = input.sourceDetachGraceMs ?? DEFAULT_SOURCE_DETACH_GRACE_MS;
  }
  async initialize(): Promise<void> {
    let raw: string;
    try {
      raw = await readFile(this.input.filePath, "utf8");
    } catch (error) {
      if (error instanceof Error && "code" in error && error.code === "ENOENT") return;
      throw error;
    }
    try {
      const value: unknown = JSON.parse(raw);
      // COMPAT(sharedOrderingStorage): added in v0.11.x, remove after 2027-04-17 once persisted arrays have upgraded.
      this.state = Array.isArray(value)
        ? {
            principals: [
              { principalId: "owner", records: z.array(OrderRecordSchema).parse(value) },
            ],
            devices: [],
          }
        : StateSchema.parse(value);
    } catch (error) {
      const backupPath = `${this.input.filePath}.corrupt-${Date.now()}`;
      try {
        await rename(this.input.filePath, backupPath);
      } catch (renameError) {
        if (
          !(renameError instanceof Error && "code" in renameError && renameError.code === "ENOENT")
        ) {
          throw renameError;
        }
      }
      this.input.logger?.error(
        { err: error, filePath: this.input.filePath, backupPath },
        "Corrupt ordering state file; moving aside and starting empty",
      );
      this.state = { principals: [], devices: [] };
    }
  }
  prepareForShutdown(): void {
    this.shuttingDown = true;
    for (const [key, timers] of this.detachGraceTimers) {
      for (const [sourceId, timer] of timers) {
        clearTimeout(timer);
        this.addToMapSet(this.frozenSources, key, sourceId);
      }
      timers.clear();
    }
    this.detachGraceTimers.clear();
    for (const [key, sources] of this.activeSources) {
      for (const sourceId of sources) this.addToMapSet(this.frozenSources, key, sourceId);
    }
    for (const [key, sources] of this.inFlightTargetSources) {
      for (const sourceId of sources) this.addToMapSet(this.frozenSources, key, sourceId);
    }
  }
  async drain(): Promise<void> {
    await this.queue;
  }
  list(principalId: string): OrderRecord[] {
    return structuredClone(this.records(principalId));
  }
  lease(device: OrderDevice): OrderDeviceLease {
    const sourceId = randomUUID();
    const key = this.deviceKey(device);
    this.addToMapSet(this.activeSources, key, sourceId);
    return {
      principalId: device.principalId,
      clientId: device.clientId,
      epoch: this.effectiveEpoch(device),
      sourceId,
    };
  }
  releaseSource(device: OrderDeviceLease): void {
    if (!device.sourceId) return;
    const key = this.deviceKey(device);
    const sourceId = device.sourceId;
    this.deleteFromMapSet(this.activeSources, key, sourceId);
    if (this.shuttingDown) {
      this.addToMapSet(this.frozenSources, key, sourceId);
      return;
    }
    const hasLive = this.liveSources.get(key)?.has(sourceId) === true;
    const hasInFlight = this.inFlightTargetSources.get(key)?.has(sourceId) === true;
    if (!hasLive && !hasInFlight) return;
    this.scheduleSourceDetach(device, key, sourceId);
  }
  deviceRevision(device: OrderDevice): number {
    return this.device(device)?.revision ?? 0;
  }
  subscribe(input: OrderSubscriptionInput) {
    this.listeners.add(input);
    return {
      records: this.list(input.principalId),
      unsubscribe: () => {
        this.listeners.delete(input);
      },
    };
  }
  set(input: AuthorizedOrderSetInput): Promise<OrderSetResult> {
    const sourceKey = input.device?.sourceId ? this.deviceKey(input.device) : null;
    const sourceId = input.device?.sourceId;
    const trackInFlight =
      sourceKey !== null &&
      sourceId !== undefined &&
      this.activeSources.get(sourceKey)?.has(sourceId) === true;
    if (trackInFlight) this.addToMapSet(this.inFlightWriteSources, sourceKey, sourceId);
    return this.serialize(async () => {
      try {
        if (input.device) this.assertLease(input.device);
        await this.input.validate(input);
        const current = this.records(input.principalId).find(
          (r) => orderScopeKey(r.scope) === orderScopeKey(input.scope),
        ) ?? { scope: input.scope, revision: 0, order: [] };
        if (current.revision !== input.expectedRevision)
          return { accepted: false, record: structuredClone(current) };
        let order = [...new Set(input.order)];
        if (input.scope.kind === "tabs") {
          const held = this.targets(this.state, input.principalId, input.scope.workspaceId);
          order = order.filter((key) => held.has(key));
        }
        if (ordersEqual(current.order, order))
          return { accepted: true, record: structuredClone(current) };
        const record = OrderRecordSchema.parse({
          scope: input.scope,
          revision: current.revision + 1,
          order,
        });
        const next = structuredClone(this.state);
        const records = this.ensureRecords(next, input.principalId);
        const index = records.findIndex(
          (r) => orderScopeKey(r.scope) === orderScopeKey(input.scope),
        );
        if (index < 0) records.push(record);
        else records[index] = record;
        await this.commit(next);
        return { accepted: true, record: structuredClone(record) };
      } finally {
        if (trackInFlight) {
          this.deleteFromMapSet(this.inFlightWriteSources, sourceKey, sourceId);
        }
      }
    });
  }
  setTargets(input: OrderTargetsInput) {
    const key = this.deviceKey(input.device);
    const sourceId = input.device.sourceId;
    const trackInFlight =
      sourceId !== undefined && this.activeSources.get(key)?.has(sourceId) === true;
    if (trackInFlight) {
      this.addToMapSet(this.inFlightTargetSources, key, sourceId);
      this.addToMapSet(this.inFlightWriteSources, key, sourceId);
    }
    return this.serialize(async () => {
      try {
        assertValidClientId(input.device.clientId);
        assertInventoryBounds(input.workspaces);
        this.assertLease(input.device);
        const current = this.device(input.device);
        const revision = current?.revision ?? 0;
        if (revision !== input.expectedRevision) return { accepted: false, revision };
        const activeWorkspaces: typeof input.workspaces = [];
        for (const workspace of input.workspaces) {
          try {
            await this.input.validate({
              scope: { kind: "tabs", workspaceId: workspace.workspaceId },
              expectedRevision: 0,
              order: workspace.targets,
            });
            activeWorkspaces.push(workspace);
          } catch (error) {
            if (error instanceof InactiveOrderScopeError) continue;
            throw error;
          }
        }
        const sourceWorkspaces = mergeDeviceWorkspaces(activeWorkspaces);
        assertInventoryBounds(sourceWorkspaces);
        const retained = this.retainedSourcesMap(key, sourceId, sourceWorkspaces);
        const mergedWorkspaces = sourceId
          ? mergeDeviceWorkspaces([...retained.values()].flat())
          : sourceWorkspaces;
        assertInventoryBounds(mergedWorkspaces);
        const next = structuredClone(this.state);
        const device: Device = {
          principalId: input.device.principalId,
          clientId: input.device.clientId,
          epoch: current?.epoch ?? this.effectiveEpoch(input.device),
          revision: revision + 1,
          workspaces: mergedWorkspaces,
        };
        this.replaceDevice(next, device);
        this.pruneTargets(next, input.device.principalId);
        await this.commit(next);
        if (sourceId) {
          const stillHeld =
            this.isSourceRetained(key, sourceId) ||
            this.shuttingDown ||
            this.frozenSources.get(key)?.has(sourceId) === true;
          if (stillHeld) {
            let live = this.liveSources.get(key);
            if (!live) {
              live = new Map();
              this.liveSources.set(key, live);
            }
            live.set(sourceId, sourceWorkspaces);
          }
        }
        return { accepted: true, revision: device.revision };
      } finally {
        if (trackInFlight) {
          this.deleteFromMapSet(this.inFlightTargetSources, key, sourceId);
          this.deleteFromMapSet(this.inFlightWriteSources, key, sourceId);
        }
      }
    });
  }
  forgetDevice(device: OrderDevice): Promise<void> {
    return this.serialize(async () => {
      assertValidClientId(device.clientId);
      const key = this.deviceKey(device);
      const current = this.device(device);
      this.clearDeviceRuntimeSources(key);
      if (!current) {
        this.memoryEpochs.set(key, Math.max(this.effectiveEpoch(device), 0) + 1);
        return;
      }
      const next = structuredClone(this.state);
      // A durable epoch fences every source that observed the previous registration.
      this.replaceDevice(next, {
        ...device,
        epoch: current.epoch + 1,
        revision: current.revision + 1,
        workspaces: [],
        forgottenAt: Date.now(),
      });
      this.evictForgottenDevices(next, device.principalId);
      this.pruneTargets(next, device.principalId);
      await this.commit(next);
    });
  }
  prune(input: OrderPruneInput): Promise<void> {
    return this.serialize(async () => {
      const snapshot = await input.load();
      const next = structuredClone(this.state);
      for (const principal of next.principals) {
        principal.records = principal.records.flatMap((record) => {
          const scope = record.scope;
          if (scope.kind === "tabs")
            return snapshot.workspaceIds.has(scope.workspaceId) ? [record] : [];
          if (scope.kind === "workspaces" && !snapshot.projectIds.has(scope.projectId)) return [];
          const available =
            scope.kind === "pinned" ? snapshot.pinnedWorkspaceIds : snapshot.workspaceIds;
          const order = record.order.filter((id) => available.has(id));
          return [
            ordersEqual(order, record.order)
              ? record
              : { ...record, order, revision: record.revision + 1 },
          ];
        });
      }
      for (const device of next.devices)
        device.workspaces = device.workspaces.filter((workspace) =>
          snapshot.workspaceIds.has(workspace.workspaceId),
        );
      if (JSON.stringify(next) !== JSON.stringify(this.state)) await this.commit(next);
      for (const sources of this.liveSources.values()) {
        for (const [sourceId, workspaces] of sources) {
          const filtered = workspaces.filter((workspace) =>
            snapshot.workspaceIds.has(workspace.workspaceId),
          );
          if (filtered.length !== workspaces.length) sources.set(sourceId, filtered);
        }
      }
    });
  }
  private scheduleSourceDetach(device: OrderDeviceLease, key: string, sourceId: string): void {
    let timers = this.detachGraceTimers.get(key);
    if (!timers) {
      timers = new Map();
      this.detachGraceTimers.set(key, timers);
    }
    clearTimeout(timers.get(sourceId));
    const finalize = () => {
      const currentTimers = this.detachGraceTimers.get(key);
      if (currentTimers?.get(sourceId) === timer) {
        currentTimers.delete(sourceId);
        if (currentTimers.size === 0) this.detachGraceTimers.delete(key);
      }
      if (this.shuttingDown || this.frozenSources.get(key)?.has(sourceId)) return;
      void this.recomputeAfterSourceDetach(device, key, sourceId).catch((error) => {
        this.input.logger?.error(
          { err: error, principalId: device.principalId, clientId: device.clientId },
          "Failed to recompute ordering targets after source detach",
        );
      });
    };
    const timer = setTimeout(finalize, this.sourceDetachGraceMs);
    timer.unref?.();
    timers.set(sourceId, timer);
  }
  private recomputeAfterSourceDetach(
    device: OrderDeviceLease,
    key: string,
    sourceId: string,
  ): Promise<void> {
    return this.serialize(async () => {
      if (this.shuttingDown || this.frozenSources.get(key)?.has(sourceId)) return;
      if (this.activeSources.get(key)?.has(sourceId)) return;
      const live = this.liveSources.get(key);
      if (!live?.has(sourceId)) return;
      live.delete(sourceId);
      if (live.size === 0) {
        // Last live source disconnected: keep its persisted offline inventory intact.
        this.liveSources.delete(key);
        return;
      }
      if (!this.hasActivePublishedSource(key)) {
        // No other active published source remains connected; preserve offline inventory.
        return;
      }
      const current = this.device(device);
      if (!current || current.forgottenAt !== undefined) return;
      const mergedWorkspaces = mergeDeviceWorkspaces([...live.values()].flat());
      if (JSON.stringify(mergedWorkspaces) === JSON.stringify(current.workspaces)) return;
      const next = structuredClone(this.state);
      this.replaceDevice(next, {
        ...current,
        revision: current.revision + 1,
        workspaces: mergedWorkspaces,
      });
      this.pruneTargets(next, device.principalId);
      await this.commit(next);
    });
  }
  private hasActivePublishedSource(key: string): boolean {
    const live = this.liveSources.get(key);
    const active = this.activeSources.get(key);
    if (!live || !active) return false;
    for (const sourceId of live.keys()) {
      if (active.has(sourceId)) return true;
    }
    return false;
  }
  private isSourceRetained(key: string, sourceId: string): boolean {
    return (
      this.activeSources.get(key)?.has(sourceId) === true ||
      this.detachGraceTimers.get(key)?.has(sourceId) === true ||
      this.frozenSources.get(key)?.has(sourceId) === true
    );
  }
  private retainedSourcesMap(
    key: string,
    currentSourceId: string | undefined,
    currentWorkspaces: Device["workspaces"],
  ): Map<string, Device["workspaces"]> {
    const retained = new Map<string, Device["workspaces"]>();
    const existing = this.liveSources.get(key);
    if (existing) {
      for (const [id, workspaces] of existing) {
        if (this.isSourceRetained(key, id)) retained.set(id, workspaces);
      }
    }
    if (currentSourceId) retained.set(currentSourceId, currentWorkspaces);
    return retained;
  }
  private clearDeviceRuntimeSources(key: string): void {
    this.liveSources.delete(key);
    this.activeSources.delete(key);
    this.inFlightTargetSources.delete(key);
    this.inFlightWriteSources.delete(key);
    this.frozenSources.delete(key);
    const timers = this.detachGraceTimers.get(key);
    if (timers) {
      for (const timer of timers.values()) clearTimeout(timer);
      this.detachGraceTimers.delete(key);
    }
  }
  private addToMapSet(map: Map<string, Set<string>>, key: string, value: string): void {
    let set = map.get(key);
    if (!set) {
      set = new Set();
      map.set(key, set);
    }
    set.add(value);
  }
  private deleteFromMapSet(map: Map<string, Set<string>>, key: string, value: string): void {
    const set = map.get(key);
    if (!set) return;
    set.delete(value);
    if (set.size === 0) map.delete(key);
  }
  private principal(principalId: string): Principal | undefined {
    return this.state.principals.find((p) => p.principalId === principalId);
  }
  private ensurePrincipal(state: State, principalId: string): Principal {
    let principal = state.principals.find((p) => p.principalId === principalId);
    if (!principal) {
      principal = { principalId, records: [] };
      state.principals.push(principal);
    }
    return principal;
  }
  private records(principalId: string): OrderRecord[] {
    return this.principal(principalId)?.records ?? [];
  }
  private ensureRecords(state: State, principalId: string): OrderRecord[] {
    return this.ensurePrincipal(state, principalId).records;
  }
  private deviceKey(device: OrderDevice): string {
    return JSON.stringify([device.principalId, device.clientId]);
  }
  private effectiveEpoch(device: OrderDevice): number {
    const floor = this.principal(device.principalId)?.evictedEpochFloor ?? 0;
    return Math.max(
      this.device(device)?.epoch ?? floor,
      this.memoryEpochs.get(this.deviceKey(device)) ?? 0,
    );
  }
  private device(device: OrderDevice): Device | undefined {
    return this.state.devices.find(
      (d) => d.principalId === device.principalId && d.clientId === device.clientId,
    );
  }
  private assertLease(device: OrderDeviceLease): void {
    const row = this.device(device);
    const key = this.deviceKey(device);
    const memEpoch = this.memoryEpochs.get(key) ?? 0;
    if (row) {
      if (Math.max(row.epoch, memEpoch) !== device.epoch) throw new OrderDeviceForgottenError();
      return;
    }
    if (memEpoch > device.epoch) throw new OrderDeviceForgottenError();
    const floor = this.principal(device.principalId)?.evictedEpochFloor ?? 0;
    if (device.epoch < floor) {
      // A live unforgotten lease or queued write from before another device's eviction stays valid,
      // while a pre-eviction forgotten device's stale lease (not tracked in active/live/queued sets)
      // is fenced across restarts.
      const sourceId = device.sourceId;
      const isLiveOrQueued =
        sourceId !== undefined &&
        (this.activeSources.get(key)?.has(sourceId) === true ||
          this.inFlightWriteSources.get(key)?.has(sourceId) === true);
      if (!isLiveOrQueued) throw new OrderDeviceForgottenError();
    }
  }
  private evictForgottenDevices(state: State, principalId: string): void {
    const forgotten = state.devices
      .map((entry, index) => ({ entry, index }))
      .filter(
        ({ entry }) =>
          entry.principalId === principalId &&
          entry.forgottenAt !== undefined &&
          entry.workspaces.length === 0,
      );
    if (forgotten.length <= MAX_FORGOTTEN_DEVICES) return;
    forgotten.sort(
      (left, right) =>
        (left.entry.forgottenAt ?? 0) - (right.entry.forgottenAt ?? 0) || left.index - right.index,
    );
    const evicted = forgotten.slice(0, forgotten.length - MAX_FORGOTTEN_DEVICES);
    const principal = this.ensurePrincipal(state, principalId);
    let maxEvictedEpoch = principal.evictedEpochFloor ?? 0;
    for (const { entry } of evicted) {
      if (entry.epoch > maxEvictedEpoch) maxEvictedEpoch = entry.epoch;
    }
    if (maxEvictedEpoch > 0) principal.evictedEpochFloor = maxEvictedEpoch;
    const drop = new Set(evicted.map(({ index }) => index));
    state.devices = state.devices.filter((_entry, index) => !drop.has(index));
  }
  private replaceDevice(state: State, device: Device): void {
    const index = state.devices.findIndex(
      (d) => d.principalId === device.principalId && d.clientId === device.clientId,
    );
    if (index < 0) state.devices.push(device);
    else state.devices[index] = device;
  }
  private targets(state: State, principalId: string, workspaceId: string): Set<string> {
    return new Set(
      state.devices
        .filter((d) => d.principalId === principalId)
        .flatMap((d) =>
          d.workspaces.filter((w) => w.workspaceId === workspaceId).flatMap((w) => w.targets),
        ),
    );
  }
  private pruneTargets(state: State, principalId: string): void {
    const records = this.ensureRecords(state, principalId);
    for (const record of records) {
      if (record.scope.kind !== "tabs") continue;
      const held = this.targets(state, principalId, record.scope.workspaceId);
      const order = record.order.filter((key) => held.has(key));
      if (!ordersEqual(order, record.order)) {
        record.order = order;
        record.revision++;
      }
    }
  }
  private async commit(next: State): Promise<void> {
    await this.write(this.input.filePath, next);
    const previous = this.state;
    this.state = next;
    for (const subscription of this.listeners) {
      const before =
        previous.principals.find((p) => p.principalId === subscription.principalId)?.records ?? [];
      const after = this.records(subscription.principalId);
      for (const record of after) {
        const old = before.find((r) => orderScopeKey(r.scope) === orderScopeKey(record.scope));
        if (old?.revision !== record.revision)
          subscription.listener({ scope: record.scope, record: structuredClone(record) });
      }
      for (const record of before)
        if (!after.some((r) => orderScopeKey(r.scope) === orderScopeKey(record.scope)))
          subscription.listener({ scope: record.scope, record: null });
    }
  }
  private serialize<T>(operation: () => Promise<T>): Promise<T> {
    const result = this.queue.then(operation);
    this.queue = result.then(
      () => undefined,
      () => undefined,
    );
    return result;
  }
}
