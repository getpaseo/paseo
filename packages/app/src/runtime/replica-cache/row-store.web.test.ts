import {
  IDBKeyRange as FakeIDBKeyRange,
  IDBObjectStore as FakeIDBObjectStore,
  indexedDB as fakeIndexedDb,
} from "fake-indexeddb";
import { describe, expect, it, vi } from "vitest";
import { runReplicaRowStoreContract } from "./row-store.contract";
import {
  createIndexedDbReplicaRowStore,
  groupAndSortRowSizes,
  sortReplicaRows,
  type ReplicaHostIndex,
  type ReplicaRow,
  type ReplicaRowKind,
  type ReplicaRowSize,
} from "./row-store.web";

globalThis.indexedDB = fakeIndexedDb;
globalThis.IDBKeyRange = FakeIDBKeyRange;

let databaseSequence = 0;

runReplicaRowStoreContract("IndexedDB", async () => {
  const databaseName = `replica-row-store-test-${databaseSequence++}`;
  return {
    store: createIndexedDbReplicaRowStore({ databaseName, schemaVersion: 1 }),
    async openWithSchemaVersion(schemaVersion) {
      const store = createIndexedDbReplicaRowStore({ databaseName, schemaVersion });
      await store.open();
      return store;
    },
  };
});

it("uses exact IndexedDB keys for targeted rows instead of scanning the host", async () => {
  const store = createIndexedDbReplicaRowStore({
    databaseName: `replica-row-store-targeted-${databaseSequence++}`,
    schemaVersion: 1,
  });
  await store.open();
  await store.apply({
    upserts: [
      { serverId: "server-a", kind: "agent", id: "agent-1", payload: "agent" },
      { serverId: "server-a", kind: "workspace", id: "workspace-1", payload: "workspace" },
    ],
    deletes: [],
  });
  const get = vi.spyOn(FakeIDBObjectStore.prototype, "get");
  const getAll = vi.spyOn(FakeIDBObjectStore.prototype, "getAll");

  expect(await store.read("server-a", ["agent"], ["agent-1"])).toEqual([
    { serverId: "server-a", kind: "agent", id: "agent-1", payload: "agent" },
  ]);
  expect(get).toHaveBeenCalledWith(["server-a", "agent", "agent-1"]);
  expect(getAll).not.toHaveBeenCalled();

  get.mockRestore();
  getAll.mockRestore();
});

it("drops rows stored before payload sizes were indexed, so none escape the budget", async () => {
  const databaseName = `replica-row-store-unsized-${databaseSequence++}`;
  await new Promise<void>((resolve, reject) => {
    // The store's first on-disk shape: rows without a recorded payload size.
    const request = fakeIndexedDb.open(databaseName, 1);
    request.addEventListener("upgradeneeded", () => {
      const rows = request.result.createObjectStore("rows", {
        keyPath: ["serverId", "kind", "id"],
      });
      request.result.createObjectStore("meta").put(1, "schema_version");
      rows.put({ serverId: "server-a", kind: "timeline", id: "agent-1", payload: "unsized" });
    });
    request.addEventListener("success", () => {
      request.result.close();
      resolve();
    });
    request.addEventListener("error", () => reject(request.error));
  });

  const store = createIndexedDbReplicaRowStore({ databaseName, schemaVersion: 1 });
  await store.open();

  expect(await store.readIndex()).toEqual([]);
  expect(await store.read("server-a", ["timeline"])).toEqual([]);
});

function baselineCompareRowKeys(left: ReplicaRowSize, right: ReplicaRowSize): number {
  if (left.serverId !== right.serverId) return left.serverId < right.serverId ? -1 : 1;
  if (left.kind !== right.kind) return left.kind < right.kind ? -1 : 1;
  if (left.id !== right.id) return left.id < right.id ? -1 : 1;
  return 0;
}

function baselineGroupAndSortRowSizes(rows: readonly ReplicaRowSize[]): ReplicaHostIndex[] {
  const hosts = new Map<string, ReplicaRowSize[]>();
  for (const row of rows.slice().sort(baselineCompareRowKeys)) {
    const hostRows = hosts.get(row.serverId) ?? [];
    hostRows.push(row);
    hosts.set(row.serverId, hostRows);
  }
  return Array.from(hosts, ([serverId, hostRows]) => ({ serverId, rows: hostRows }));
}

function baselineSortReplicaRows(rows: readonly ReplicaRow[]): ReplicaRow[] {
  return rows
    .slice()
    .sort((left, right) =>
      left.kind === right.kind
        ? left.id.localeCompare(right.id)
        : left.kind.localeCompare(right.kind),
    );
}

describe("groupAndSortRowSizes", () => {
  it("handles empty and single-row inputs without mutating the input array", () => {
    expect(groupAndSortRowSizes([])).toEqual([]);
    const single: ReplicaRowSize[] = [{ serverId: "host-1", kind: "agent", id: "a-1", bytes: 42 }];
    const snapshot = single.slice();
    expect(groupAndSortRowSizes(single)).toEqual([{ serverId: "host-1", rows: single }]);
    expect(single).toEqual(snapshot);
  });

  it("groups by serverId and sorts hosts and per-host (kind, id) in code-unit order", () => {
    const input: ReplicaRowSize[] = [
      { serverId: "host-b", kind: "workspace", id: "w-2", bytes: 10 },
      { serverId: "Host-Z", kind: "checkpoint", id: "singleton", bytes: 5 },
      { serverId: "host-a", kind: "timeline", id: "b", bytes: 20 },
      { serverId: "host-a", kind: "agent", id: "B", bytes: 15 },
      { serverId: "host-a", kind: "agent", id: "a", bytes: 12 },
      { serverId: "host-a", kind: "timeline", id: "a", bytes: 8 },
    ];
    const snapshot = input.slice();

    const actual = groupAndSortRowSizes(input);
    expect(actual).toEqual(baselineGroupAndSortRowSizes(input));
    expect(actual.map((host) => host.serverId)).toEqual(["Host-Z", "host-a", "host-b"]);
    expect(actual[1]!.rows.map((row) => `${row.kind}:${row.id}`)).toEqual([
      "agent:B",
      "agent:a",
      "timeline:a",
      "timeline:b",
    ]);
    expect(input).toEqual(snapshot);
  });

  it("matches baseline across large multi-host, multi-kind, and single-kind hosts", () => {
    const kinds: ReplicaRowKind[] = ["agent", "checkpoint", "project", "timeline", "workspace"];
    const rows: ReplicaRowSize[] = [];
    let state = 0x12345678;
    const next = () => {
      state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
      return state;
    };

    // Single-kind host exceeding KIND_BUCKET_THRESHOLD
    for (let i = 0; i < 64; i += 1) {
      rows.push({
        serverId: "single-kind-host",
        kind: "agent",
        id: `agent-${String(next() % 1000).padStart(4, "0")}`,
        bytes: (next() % 4096) + 1,
      });
    }
    // Multi-kind hosts with mix of 1-row, small (<32), and large (>32) groups
    for (let i = 0; i < 600; i += 1) {
      const hostIdx = i === 0 ? 99 : next() % 8;
      rows.push({
        serverId: `server-${String(hostIdx).padStart(2, "0")}`,
        kind: kinds[next() % kinds.length]!,
        id: `id-${String(next() % 200).padStart(3, "0")}-${i % 7}`,
        bytes: (next() % 8192) + 1,
      });
    }

    expect(groupAndSortRowSizes(rows)).toEqual(baselineGroupAndSortRowSizes(rows));
  });
});

describe("sortReplicaRows", () => {
  it("handles empty and single-row inputs without mutating or aliasing input", () => {
    expect(sortReplicaRows([])).toEqual([]);
    const single: ReplicaRow[] = [{ serverId: "s1", kind: "agent", id: "a-1", payload: "{}" }];
    const result = sortReplicaRows(single);
    expect(result).toEqual(single);
    expect(result).not.toBe(single);
  });

  it("matches baseline localeCompare ordering for Unicode, case, diacritics, and tie-breaking", () => {
    const ids = [
      "beta",
      "Beta",
      "alpha",
      "Alpha",
      "éclair",
      "eclair",
      "Eclair",
      "äpfel",
      "apfel",
      "zürich",
      "zurich",
      "中-2",
      "中-1",
      "agent-10",
      "agent-2",
      "agent-1",
      "duplicate",
      "duplicate",
    ];
    const kinds: ReplicaRowKind[] = ["workspace", "agent", "timeline", "checkpoint", "project"];
    const rows: ReplicaRow[] = [];
    for (let i = 0; i < ids.length; i += 1) {
      const kind = kinds[i % kinds.length]!;
      rows.push({
        serverId: "server-1",
        kind,
        id: ids[i]!,
        payload: `payload-${i}`,
      });
    }
    // Also add same-kind duplicates with distinct payloads to verify stability on equal ids
    rows.push(
      { serverId: "server-1", kind: "agent", id: "same", payload: "first" },
      { serverId: "server-1", kind: "agent", id: "same", payload: "second" },
    );
    const snapshot = rows.slice();

    const actual = sortReplicaRows(rows);
    expect(actual).toEqual(baselineSortReplicaRows(rows));
    expect(rows).toEqual(snapshot);
  });

  it("matches baseline on single-kind and large multi-kind datasets", () => {
    const kinds: ReplicaRowKind[] = ["agent", "checkpoint", "project", "timeline", "workspace"];
    const tokens = ["a", "A", "b", "B", "é", "e", "ö", "o", "z", "Z", "1", "2", "10"];
    let state = 0x9e3779b9;
    const next = () => {
      state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
      return state;
    };

    const singleKindRows: ReplicaRow[] = [];
    for (let i = 0; i < 200; i += 1) {
      singleKindRows.push({
        serverId: "host-a",
        kind: "timeline",
        id: `${tokens[next() % tokens.length]}-${tokens[next() % tokens.length]}-${i % 40}`,
        payload: `p-${i}`,
      });
    }
    expect(sortReplicaRows(singleKindRows)).toEqual(baselineSortReplicaRows(singleKindRows));

    const multiKindRows: ReplicaRow[] = [];
    for (let i = 0; i < 500; i += 1) {
      multiKindRows.push({
        serverId: "host-a",
        kind: kinds[next() % kinds.length]!,
        id: `${tokens[next() % tokens.length]}-${tokens[next() % tokens.length]}-${next() % 100}`,
        payload: `p-${i}`,
      });
    }
    expect(sortReplicaRows(multiKindRows)).toEqual(baselineSortReplicaRows(multiKindRows));
  });
});

it("saves accounts from a tab whose directory another tab has replaced", async () => {
  const databaseName = `replica-row-store-tabs-${databaseSequence++}`;
  const openTab = async () => {
    const tab = createIndexedDbReplicaRowStore({ databaseName, schemaVersion: 1 });
    await tab.open();
    return tab;
  };
  const row = (kind: ReplicaRow["kind"], id: string, payload: string): ReplicaRow => ({
    serverId: "server-a",
    kind,
    id,
    payload,
  });
  const [staleTab, otherTab] = [await openTab(), await openTab()];
  await otherTab.apply(
    { upserts: [row("checkpoint", "singleton", "new")], deletes: [] },
    { directoryBaselines: new Set(["server-a"]) },
  );

  await staleTab.apply(
    {
      upserts: [row("agent", "agent-1", "stale"), row("accounts", "singleton", "current")],
      deletes: [],
    },
    { directoryBaselines: new Set() },
  );

  expect(await staleTab.read("server-a", ["accounts", "agent"])).toEqual([
    row("accounts", "singleton", "current"),
  ]);
});
