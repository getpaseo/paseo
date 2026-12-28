import { beforeEach, describe, expect, it } from "vitest";
import type { ReplicaRow, ReplicaRowStore } from "./row-store";

export interface ReplicaRowStoreHarness {
  store: ReplicaRowStore;
  openWithSchemaVersion(schemaVersion: number): Promise<ReplicaRowStore>;
}

export type CreateReplicaRowStoreHarness = () => Promise<ReplicaRowStoreHarness>;

const ALL_KINDS: ReplicaRow["kind"][] = [
  "accounts",
  "agent",
  "checkpoint",
  "project",
  "sync",
  "timeline",
  "workspace",
];

interface ReplicaHostRows {
  serverId: string;
  rows: ReplicaRow[];
}

async function readEveryRow(store: ReplicaRowStore): Promise<ReplicaHostRows[]> {
  const hosts = await store.readIndex();
  return Promise.all(
    hosts.map(async (host) => ({
      serverId: host.serverId,
      rows: await store.read(host.serverId, ALL_KINDS),
    })),
  );
}

function row(serverId: string, kind: ReplicaRow["kind"], id: string, payload: string): ReplicaRow {
  return { serverId, kind, id, payload };
}

export function runReplicaRowStoreContract(
  engineName: string,
  createHarness: CreateReplicaRowStoreHarness,
): void {
  describe(`${engineName} replica row store`, () => {
    let harness: ReplicaRowStoreHarness;
    let store: ReplicaRowStore;

    beforeEach(async () => {
      harness = await createHarness();
      store = harness.store;
      await store.open();
    });

    it("reads an empty store", async () => {
      expect(await readEveryRow(store)).toEqual([]);
    });

    it("round-trips opaque payloads grouped by server", async () => {
      await store.apply({
        upserts: [
          row("server-b", "checkpoint", "singleton", '{"cursor":2}'),
          row("server-a", "agent", "agent-1", '{"status":"running"}'),
          row("server-a", "sync", '["agent.queue","agent-1"]', '{"items":[]}'),
          row("server-a", "timeline", "singleton", "not parsed by the row store"),
          row("server-a", "accounts", "singleton", '{"accounts":[]}'),
        ],
        deletes: [],
      });

      expect(await readEveryRow(store)).toEqual([
        {
          serverId: "server-a",
          rows: [
            row("server-a", "accounts", "singleton", '{"accounts":[]}'),
            row("server-a", "agent", "agent-1", '{"status":"running"}'),
            row("server-a", "sync", '["agent.queue","agent-1"]', '{"items":[]}'),
            row("server-a", "timeline", "singleton", "not parsed by the row store"),
          ],
        },
        {
          serverId: "server-b",
          rows: [row("server-b", "checkpoint", "singleton", '{"cursor":2}')],
        },
      ]);
    });

    it("ignores sync rows when an older reader queries only directory, timeline, or accounts kinds", async () => {
      await store.apply({
        upserts: [
          row("server-a", "agent", "agent-1", "agent"),
          row("server-a", "timeline", "agent-1", "timeline"),
          row("server-a", "accounts", "singleton", "accounts"),
          row("server-a", "sync", '["workspace.archive","head"]', '{"build":"0.23.0"}'),
        ],
        deletes: [],
      });

      expect(await store.read("server-a", ["agent", "checkpoint", "project", "workspace"])).toEqual(
        [row("server-a", "agent", "agent-1", "agent")],
      );
      expect(await store.read("server-a", ["timeline"], ["agent-1"])).toEqual([
        row("server-a", "timeline", "agent-1", "timeline"),
      ]);
      expect(await store.read("server-a", ["accounts"], ["singleton"])).toEqual([
        row("server-a", "accounts", "singleton", "accounts"),
      ]);
    });

    it("reads only requested kinds for one host", async () => {
      await store.apply({
        upserts: [
          row("server-a", "agent", "agent-1", "agent"),
          row("server-a", "timeline", "singleton", "timeline"),
          row("server-b", "agent", "agent-2", "other host"),
        ],
        deletes: [],
      });

      expect(await store.read("server-a", ["timeline"])).toEqual([
        row("server-a", "timeline", "singleton", "timeline"),
      ]);
      expect(await store.read("server-a", ["agent"], ["missing"])).toEqual([]);
    });

    it("overwrites an existing row on upsert", async () => {
      await store.apply({
        upserts: [row("server-a", "agent", "agent-1", "old")],
        deletes: [],
      });
      await store.apply({
        upserts: [row("server-a", "agent", "agent-1", "new")],
        deletes: [],
      });

      expect(await readEveryRow(store)).toEqual([
        {
          serverId: "server-a",
          rows: [row("server-a", "agent", "agent-1", "new")],
        },
      ]);
    });

    it("deletes one row by its compound identity", async () => {
      await store.apply({
        upserts: [
          row("server-a", "agent", "same-id", "agent"),
          row("server-a", "workspace", "same-id", "workspace"),
        ],
        deletes: [],
      });
      await store.apply({
        upserts: [],
        deletes: [{ serverId: "server-a", kind: "agent", id: "same-id" }],
      });

      expect(await readEveryRow(store)).toEqual([
        {
          serverId: "server-a",
          rows: [row("server-a", "workspace", "same-id", "workspace")],
        },
      ]);
    });

    it("rolls back the entire apply when one write fails", async () => {
      const invalidRow = {
        ...row("server-a", "agent", "invalid", "invalid"),
        serverId: undefined,
      } as unknown as ReplicaRow;

      await expect(
        store.apply({
          upserts: [row("server-a", "agent", "would-have-been-written", "payload"), invalidRow],
          deletes: [],
        }),
      ).rejects.toBeInstanceOf(Error);
      expect(await readEveryRow(store)).toEqual([]);
    });

    it("deletes every row belonging to one host", async () => {
      await store.apply({
        upserts: [
          row("server-a", "agent", "agent-1", "a"),
          row("server-a", "project", "project-1", "p"),
          row("server-b", "agent", "agent-2", "b"),
        ],
        deletes: [],
      });

      await store.deleteHost("server-a");

      expect(await readEveryRow(store)).toEqual([
        { serverId: "server-b", rows: [row("server-b", "agent", "agent-2", "b")] },
      ]);
    });

    it("renames a host and lets moved rows replace target collisions", async () => {
      await store.apply({
        upserts: [
          row("temporary", "agent", "agent-1", "temporary-agent"),
          row("temporary", "project", "project-1", "temporary-project"),
          row("canonical", "agent", "agent-1", "canonical-agent"),
          row("canonical", "workspace", "workspace-1", "canonical-workspace"),
        ],
        deletes: [],
      });

      await store.renameHost("temporary", "canonical");

      expect(await readEveryRow(store)).toEqual([
        {
          serverId: "canonical",
          rows: [
            row("canonical", "agent", "agent-1", "temporary-agent"),
            row("canonical", "project", "project-1", "temporary-project"),
            row("canonical", "workspace", "workspace-1", "canonical-workspace"),
          ],
        },
      ]);
    });

    it("clears all cached rows", async () => {
      await store.apply({
        upserts: [
          row("server-a", "agent", "agent-1", "a"),
          row("server-b", "agent", "agent-2", "b"),
        ],
        deletes: [],
      });

      await store.clear();

      expect(await readEveryRow(store)).toEqual([]);
    });

    it("indexes every row by key and UTF-8 payload size, without payloads", async () => {
      await store.apply({
        upserts: [
          row("server-b", "checkpoint", "singleton", '{"cursor":2}'),
          row("server-a", "timeline", "agent-1", "é😀中a"),
          row("server-a", "agent", "agent-1", "ascii"),
        ],
        deletes: [],
      });

      expect(await store.readIndex()).toEqual([
        {
          serverId: "server-a",
          rows: [
            { serverId: "server-a", kind: "agent", id: "agent-1", bytes: 5 },
            { serverId: "server-a", kind: "timeline", id: "agent-1", bytes: 10 },
          ],
        },
        {
          serverId: "server-b",
          rows: [{ serverId: "server-b", kind: "checkpoint", id: "singleton", bytes: 12 }],
        },
      ]);
    });

    it("keeps indexed sizes in step with overwrites, deletes, directory writes, and renames", async () => {
      await store.apply({
        upserts: [
          row("temporary", "agent", "agent-1", "x".repeat(40)),
          row("temporary", "timeline", "agent-1", "short"),
        ],
        deletes: [],
      });
      await store.apply(
        {
          upserts: [
            row("temporary", "agent", "agent-1", "ü".repeat(3)),
            row("temporary", "checkpoint", "singleton", '{"a":1}'),
          ],
          deletes: [{ serverId: "temporary", kind: "timeline", id: "agent-1" }],
        },
        { directoryBaselines: new Set(["temporary"]) },
      );
      await store.renameHost("temporary", "canonical");

      expect(await store.readIndex()).toEqual([
        {
          serverId: "canonical",
          rows: [
            { serverId: "canonical", kind: "agent", id: "agent-1", bytes: 6 },
            { serverId: "canonical", kind: "checkpoint", id: "singleton", bytes: 7 },
          ],
        },
      ]);
      expect(await store.read("canonical", ["agent", "checkpoint"])).toEqual([
        row("canonical", "agent", "agent-1", "ü".repeat(3)),
        row("canonical", "checkpoint", "singleton", '{"a":1}'),
      ]);
    });

    it("wipes cached rows when the schema version changes on open", async () => {
      await store.apply({
        upserts: [row("server-a", "agent", "agent-1", "stale")],
        deletes: [],
      });

      const upgradedStore = await harness.openWithSchemaVersion(2);

      expect(await readEveryRow(upgradedStore)).toEqual([]);
    });
  });
}
