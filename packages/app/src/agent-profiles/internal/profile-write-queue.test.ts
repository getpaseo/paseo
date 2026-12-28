import type { AgentProfile } from "@getpaseo/protocol/messages";
import { describe, expect, it } from "vitest";
import {
  createAgentProfileWriteQueue,
  duplicateAgentProfile,
  moveAgentProfile,
  orderAgentProfiles,
  removeAgentProfileById,
  replaceAgentProfile,
  type AgentProfileListUpdater,
} from "./profile-write-queue";

function profile(id: string, name = id): AgentProfile {
  return { id, name, provider: "claude", model: "claude-opus-5" };
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

describe("createAgentProfileWriteQueue", () => {
  it("serializes overlapping appends on the same host so both profiles persist", async () => {
    const queue = createAgentProfileWriteQueue();
    let stored: AgentProfile[] = [profile("p0")];
    const firstGate = deferred<void>();
    const writes: string[][] = [];

    const write = async (next: AgentProfile[]) => {
      writes.push(next.map((entry) => entry.id));
      if (writes.length === 1) {
        await firstGate.promise;
      }
      stored = next;
      return stored;
    };

    const first = queue.enqueue("host-a", {
      readCurrent: () => stored,
      write,
      updater: (current) => [...current, profile("p1")],
    });
    const second = queue.enqueue("host-a", {
      readCurrent: () => stored,
      write,
      updater: (current) => [...current, profile("p2")],
    });

    // Wait a microtask so the first write is in flight before releasing it.
    await Promise.resolve();
    expect(writes).toEqual([["p0", "p1"]]);

    firstGate.resolve();
    await expect(first).resolves.toEqual([profile("p0"), profile("p1")]);
    await expect(second).resolves.toEqual([profile("p0"), profile("p1"), profile("p2")]);
    expect(writes).toEqual([
      ["p0", "p1"],
      ["p0", "p1", "p2"],
    ]);
    expect(stored.map((entry) => entry.id)).toEqual(["p0", "p1", "p2"]);
  });

  it("removes only the undone profile when Undo overlaps another in-flight save", async () => {
    const queue = createAgentProfileWriteQueue();
    let stored: AgentProfile[] = [profile("p0"), profile("p1")];
    const saveGate = deferred<void>();

    const appendSecond = queue.enqueue("host-a", {
      readCurrent: () => stored,
      write: async (next) => {
        await saveGate.promise;
        stored = next;
        return stored;
      },
      updater: (current) => [...current, profile("p2")],
    });

    const undoFirst = queue.enqueue("host-a", {
      readCurrent: () => stored,
      write: async (next) => {
        stored = next;
        return stored;
      },
      updater: (current) => current.filter((entry) => entry.id !== "p1"),
    });

    saveGate.resolve();
    await appendSecond;
    await undoFirst;

    expect(stored.map((entry) => entry.id)).toEqual(["p0", "p2"]);
  });

  it("recovers after a rejected write so subsequent mutations still run", async () => {
    const queue = createAgentProfileWriteQueue();
    let stored: AgentProfile[] = [profile("p0")];

    const failing = queue.enqueue("host-a", {
      readCurrent: () => stored,
      write: async () => {
        throw new Error("network blip");
      },
      updater: (current) => [...current, profile("p1")],
    });

    const succeeding = queue.enqueue("host-a", {
      readCurrent: () => stored,
      write: async (next) => {
        stored = next;
        return stored;
      },
      updater: (current) => [...current, profile("p2")],
    });

    await expect(failing).rejects.toThrow("network blip");
    await expect(succeeding).resolves.toEqual([profile("p0"), profile("p2")]);
  });

  async function writeOnce(input: {
    serverId?: string | null;
    current: AgentProfile[] | null;
    updater: AgentProfileListUpdater;
  }) {
    const writes: AgentProfile[][] = [];
    const written = createAgentProfileWriteQueue().enqueue(
      input.serverId === undefined ? "host-a" : input.serverId,
      {
        readCurrent: () => input.current,
        write: async (next) => {
          writes.push(next);
          return next;
        },
        updater: input.updater,
      },
    );
    return { written, writes };
  }

  const append: AgentProfileListUpdater = (current) => [...current, profile("p1")];

  it.each([
    { when: "there is no host", serverId: null, current: [profile("p0")] },
    { when: "the host's profiles have not arrived", serverId: "host-a", current: null },
  ])("rejects when $when", async ({ serverId, current }) => {
    const { written, writes } = await writeOnce({ serverId, current, updater: append });

    await expect(written).rejects.toMatchObject({ reason: "host_unavailable" });
    expect(writes).toEqual([]);
  });

  it.each([
    {
      edit: "Save",
      updater: (current: readonly AgentProfile[]) =>
        replaceAgentProfile(current, "gone", profile("gone", "Renamed")),
    },
    {
      edit: "Duplicate",
      updater: (current: readonly AgentProfile[]) =>
        duplicateAgentProfile(current, "gone", (source) => ({ ...source, id: "copy" })),
    },
  ])("rejects $edit of a profile that is gone", async ({ updater }) => {
    const { written, writes } = await writeOnce({ current: [profile("p0")], updater });

    await expect(written).rejects.toMatchObject({ reason: "profile_missing" });
    expect(writes).toEqual([]);
  });

  it("resolves with the list, writing nothing, when the profile to remove is already gone", async () => {
    const { written, writes } = await writeOnce({
      current: [profile("p0")],
      updater: (current) => removeAgentProfileById(current, "gone"),
    });

    await expect(written).resolves.toEqual([profile("p0")]);
    expect(writes).toEqual([]);
  });

  it("does not block writes to a different host", async () => {
    const queue = createAgentProfileWriteQueue();
    const hostAGate = deferred<void>();
    let hostA: AgentProfile[] = [];
    let hostB: AgentProfile[] = [];

    const writeA = queue.enqueue("host-a", {
      readCurrent: () => hostA,
      write: async (next) => {
        await hostAGate.promise;
        hostA = next;
        return hostA;
      },
      updater: (current) => [...current, profile("a1")],
    });

    const writeB = await queue.enqueue("host-b", {
      readCurrent: () => hostB,
      write: async (next) => {
        hostB = next;
        return hostB;
      },
      updater: (current) => [...current, profile("b1")],
    });

    expect(writeB).toEqual([profile("b1")]);
    hostAGate.resolve();
    await expect(writeA).resolves.toEqual([profile("a1")]);
  });
});

describe("orderAgentProfiles", () => {
  it("keeps an edit and an addition that arrived while the rows were being dragged", () => {
    const latest = [profile("a", "Renamed"), profile("b"), profile("added")];

    expect(orderAgentProfiles(latest, ["b", "removed", "a"])).toEqual([
      profile("b"),
      profile("a", "Renamed"),
      profile("added"),
    ]);
  });
});

describe("moveAgentProfile", () => {
  const list = [profile("a"), profile("b"), profile("c")];
  const ids = (profiles: readonly AgentProfile[]) => profiles.map((entry) => entry.id);

  it("moves one profile up, down or to the top", () => {
    expect(ids(moveAgentProfile(list, "c", "up"))).toEqual(["a", "c", "b"]);
    expect(ids(moveAgentProfile(list, "a", "down"))).toEqual(["b", "a", "c"]);
    expect(ids(moveAgentProfile(list, "c", "top"))).toEqual(["c", "a", "b"]);
  });

  it("leaves the list as it is for a profile that cannot move", () => {
    expect(moveAgentProfile(list, "a", "up")).toBe(list);
    expect(moveAgentProfile(list, "a", "top")).toBe(list);
    expect(moveAgentProfile(list, "c", "down")).toBe(list);
    expect(moveAgentProfile(list, "removed", "down")).toBe(list);
  });
});
