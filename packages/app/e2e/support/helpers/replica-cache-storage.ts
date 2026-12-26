import {
  AgentQueueCollection,
  formatSyncPartitionKey,
  LiveHeartbeatCollection,
} from "@getpaseo/client";
import { expect, type Page } from "@playwright/test";

const DATABASE_NAME = "paseo-replica-row-store";
const STORE_NAME = "rows";
const SINGLETON_ID = "singleton";

type ReplicaRowKind = "agent" | "workspace" | "project" | "timeline" | "checkpoint" | "sync";

interface ReplicaRowRecord {
  serverId: string;
  kind: ReplicaRowKind;
  id: string;
  payload: string;
}

interface ReplicaCacheHostRecord {
  serverId: string;
  agents: Array<Record<string, unknown>>;
  workspaces: Array<Record<string, unknown>>;
  projects: Array<Record<string, unknown>>;
  timelines: Array<{
    agentId?: string;
    items?: Array<Record<string, unknown>>;
    hasOlder?: boolean;
    range?: {
      endSeq?: number;
      epoch?: string;
      startSeq?: number;
    } | null;
  }>;
  directorySync?: unknown;
}

export interface ReplicaCacheRecord {
  version?: number;
  hosts?: ReplicaCacheHostRecord[];
}

interface ReplicaCacheWriteObserverState {
  lastValues: Record<string, string>;
  redundantWrites: number;
  serializedChars: number;
  storageDurationMs: number;
  writes: number;
}

interface ReplicaCacheWriteObserverReport {
  redundantWrites: number;
  serializedChars: number;
  storageDurationMs: number;
  writes: number;
}

declare global {
  interface Window {
    __replicaCacheWriteObserver?: ReplicaCacheWriteObserverState;
  }
}

async function readRows(input: {
  databaseName: string;
  storeName: string;
}): Promise<ReplicaRowRecord[]> {
  const database = await new Promise<IDBDatabase>((resolve, reject) => {
    // The app owns the database version; open whatever version it created.
    const request = indexedDB.open(input.databaseName);
    request.addEventListener("success", () => resolve(request.result));
    request.addEventListener("error", () => reject(request.error));
  });
  try {
    return await new Promise((resolve, reject) => {
      const request = database
        .transaction(input.storeName, "readonly")
        .objectStore(input.storeName)
        .getAll();
      request.addEventListener("success", () => resolve(request.result));
      request.addEventListener("error", () => reject(request.error));
    });
  } finally {
    // An open connection would block the app from upgrading the database.
    database.close();
  }
}

function assembleCache(rows: ReplicaRowRecord[]): ReplicaCacheRecord {
  const hosts = new Map<string, ReplicaCacheHostRecord>();
  for (const row of rows) {
    const host = hosts.get(row.serverId) ?? {
      serverId: row.serverId,
      agents: [],
      workspaces: [],
      projects: [],
      timelines: [],
    };
    const payload = JSON.parse(row.payload) as Record<string, unknown>;
    switch (row.kind) {
      case "agent":
        host.agents.push(payload);
        break;
      case "workspace":
        host.workspaces.push(payload);
        break;
      case "project":
        host.projects.push(payload);
        break;
      case "timeline":
        host.timelines.push(payload);
        break;
      case "checkpoint":
        host.directorySync = payload;
        break;
    }
    hosts.set(row.serverId, host);
  }
  return { version: 6, hosts: [...hosts.values()] };
}

export async function readReplicaCache(page: Page): Promise<ReplicaCacheRecord | null> {
  const rows = await page.evaluate(readRows, {
    databaseName: DATABASE_NAME,
    storeName: STORE_NAME,
  });
  return rows.length > 0 ? assembleCache(rows) : null;
}

/**
 * Waits until a chat's stored copy is display-only: its newest rows without coverage, with older
 * history known.
 */
export async function waitForDisplayOnlyTimelineCache(
  page: Page,
  chat: { agentId: string; newestText: string },
): Promise<void> {
  await expect
    .poll(
      async () => {
        const cache = await readReplicaCache(page);
        const timeline = cache?.hosts
          ?.flatMap((host) => host.timelines)
          .find((entry) => entry.agentId === chat.agentId);
        return timeline
          ? {
              range: timeline.range,
              hasOlder: timeline.hasOlder,
              hasNewestRow: timeline.items?.some((item) => item.text === chat.newestText),
            }
          : null;
      },
      { timeout: 15_000 },
    )
    .toEqual({ range: null, hasOlder: true, hasNewestRow: true });
}

export async function waitForWorkspaceInReplicaCache(
  page: Page,
  workspaceId: string,
): Promise<void> {
  await expect
    .poll(
      async () => {
        const cache = await readReplicaCache(page);
        return cache?.hosts?.some((host) =>
          host.workspaces.some((workspace) => workspace.id === workspaceId),
        );
      },
      { timeout: 15_000 },
    )
    .toBe(true);
}

async function waitForSyncRowInReplicaCache(
  page: Page,
  partitionKey: string,
  matches: (items: Array<{ value?: Record<string, unknown> }>) => boolean,
): Promise<void> {
  await expect
    .poll(
      async () => {
        const rows = await page.evaluate(readRows, {
          databaseName: DATABASE_NAME,
          storeName: STORE_NAME,
        });
        const row = rows.find((entry) => entry.kind === "sync" && entry.id === partitionKey);
        if (!row) return false;
        try {
          const parsed = JSON.parse(row.payload) as {
            items?: Array<{ value?: Record<string, unknown> }>;
          };
          return Array.isArray(parsed.items) && matches(parsed.items);
        } catch {
          return false;
        }
      },
      { timeout: 15_000 },
    )
    .toBe(true);
}

export async function waitForAgentQueueInReplicaCache(
  page: Page,
  agentId: string,
  expectedText: string,
): Promise<void> {
  const partitionKey = formatSyncPartitionKey(AgentQueueCollection, { agentId });
  await waitForSyncRowInReplicaCache(page, partitionKey, (items) =>
    items.some((item) => item.value?.text === expectedText),
  );
}

export async function waitForLiveHeartbeatInReplicaCache(
  page: Page,
  heartbeatId: string,
): Promise<void> {
  const partitionKey = formatSyncPartitionKey(LiveHeartbeatCollection, {});
  await waitForSyncRowInReplicaCache(page, partitionKey, (items) =>
    items.some((item) => item.value?.id === heartbeatId),
  );
}

export async function writeReplicaCache(page: Page, value: ReplicaCacheRecord): Promise<void> {
  const rows: ReplicaRowRecord[] = [];
  for (const host of value.hosts ?? []) {
    for (const agent of host.agents) {
      const snapshot = agent.snapshot;
      if (!snapshot || typeof snapshot !== "object") continue;
      const id = Reflect.get(snapshot, "id");
      if (typeof id === "string") {
        rows.push({ serverId: host.serverId, kind: "agent", id, payload: JSON.stringify(agent) });
      }
    }
    for (const workspace of host.workspaces) {
      if (typeof workspace.id === "string") {
        rows.push({
          serverId: host.serverId,
          kind: "workspace",
          id: workspace.id,
          payload: JSON.stringify(workspace),
        });
      }
    }
    for (const project of host.projects) {
      if (typeof project.projectId === "string") {
        rows.push({
          serverId: host.serverId,
          kind: "project",
          id: project.projectId,
          payload: JSON.stringify(project),
        });
      }
    }
    for (const timeline of host.timelines) {
      if (typeof timeline.agentId !== "string") continue;
      rows.push({
        serverId: host.serverId,
        kind: "timeline",
        id: timeline.agentId,
        payload: JSON.stringify(timeline),
      });
    }
    if (host.directorySync !== undefined) {
      rows.push({
        serverId: host.serverId,
        kind: "checkpoint",
        id: SINGLETON_ID,
        payload: JSON.stringify(host.directorySync),
      });
    }
  }
  await page.evaluate(
    async ({ databaseName, storeName, nextRows }) => {
      const database = await new Promise<IDBDatabase>((resolve, reject) => {
        const request = indexedDB.open(databaseName);
        request.addEventListener("success", () => resolve(request.result));
        request.addEventListener("error", () => reject(request.error));
      });
      try {
        await new Promise<void>((resolve, reject) => {
          const transaction = database.transaction(storeName, "readwrite");
          const store = transaction.objectStore(storeName);
          store.clear();
          // The app budgets the cache on each row's recorded UTF-8 payload size.
          const encoder = new TextEncoder();
          for (const row of nextRows) {
            store.put({ ...row, payloadBytes: encoder.encode(row.payload).length });
          }
          transaction.addEventListener("complete", () => resolve());
          transaction.addEventListener("error", () => reject(transaction.error));
          transaction.addEventListener("abort", () => reject(transaction.error));
        });
      } finally {
        database.close();
      }
    },
    { databaseName: DATABASE_NAME, storeName: STORE_NAME, nextRows: rows },
  );
}

export async function observeReplicaCacheStorageWrites(page: Page): Promise<void> {
  await page.addInitScript(
    ({ databaseName, storeName }) => {
      window.__replicaCacheWriteObserver = {
        lastValues: {},
        redundantWrites: 0,
        serializedChars: 0,
        storageDurationMs: 0,
        writes: 0,
      };
      const originalPut = IDBObjectStore.prototype.put;
      IDBObjectStore.prototype.put = function measuredPut(value: unknown, key?: IDBValidKey) {
        const request =
          key === undefined ? originalPut.call(this, value) : originalPut.call(this, value, key);
        if (
          this.transaction.db.name !== databaseName ||
          this.name !== storeName ||
          !value ||
          typeof value !== "object"
        ) {
          return request;
        }
        const serverId = Reflect.get(value, "serverId");
        const kind = Reflect.get(value, "kind");
        const id = Reflect.get(value, "id");
        const payload = Reflect.get(value, "payload");
        if (
          typeof serverId !== "string" ||
          typeof kind !== "string" ||
          typeof id !== "string" ||
          typeof payload !== "string"
        ) {
          return request;
        }
        const rowKey = `${serverId}:${kind}:${id}`;
        const startedAt = performance.now();
        request.addEventListener("success", () => {
          const state = window.__replicaCacheWriteObserver;
          if (!state) return;
          if (state.lastValues[rowKey] === payload) state.redundantWrites += 1;
          state.lastValues[rowKey] = payload;
          state.writes += 1;
          state.serializedChars += payload.length;
          state.storageDurationMs += performance.now() - startedAt;
        });
        return request;
      };
    },
    { databaseName: DATABASE_NAME, storeName: STORE_NAME },
  );
}

export async function resetReplicaCacheStorageWriteObserver(page: Page): Promise<void> {
  const rows = await page.evaluate(readRows, {
    databaseName: DATABASE_NAME,
    storeName: STORE_NAME,
  });
  const lastValues = Object.fromEntries(
    rows.map((row) => [`${row.serverId}:${row.kind}:${row.id}`, row.payload]),
  );
  await page.evaluate((values) => {
    window.__replicaCacheWriteObserver = {
      lastValues: values,
      redundantWrites: 0,
      serializedChars: 0,
      storageDurationMs: 0,
      writes: 0,
    };
  }, lastValues);
}

export async function readReplicaCacheStorageWriteObserver(
  page: Page,
): Promise<ReplicaCacheWriteObserverReport> {
  return page.evaluate(() => {
    const state = window.__replicaCacheWriteObserver;
    if (!state) throw new Error("Replica cache write observer is not installed");
    return {
      redundantWrites: state.redundantWrites,
      serializedChars: state.serializedChars,
      storageDurationMs: state.storageDurationMs,
      writes: state.writes,
    };
  });
}
