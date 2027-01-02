import { describe, expect, it } from "vitest";
import { createArchiveFinishedSubagents, type ManagedSubagentSnapshot } from "./archive-finished";
import type { PaseoSubagentRow, ProviderSubagentRow } from "./select";

interface ProviderResult {
  archivedIds: string[];
  skippedIds: string[];
  dismissedIds: string[];
  failures: Array<{ id: string; error: unknown }>;
}

function paseo(id: string, status: PaseoSubagentRow["status"] = "idle"): PaseoSubagentRow {
  return {
    kind: "paseo",
    hasBusyDescendant: false,
    address: { serverId: "server-1", agentId: id },
    id,
    provider: "codex",
    title: id,
    description: null,
    subtitle: null,
    status,
    turn:
      status === "running"
        ? { phase: "open", turnId: null, startedAt: null, cancellationRequestId: null }
        : { phase: "idle", cancellationRequestId: null },
    requiresAttention: false,
    createdAt: new Date(),
  };
}

function provider(
  id: string,
  status: ProviderSubagentRow["status"] = "completed",
): ProviderSubagentRow {
  return {
    kind: "provider",
    id,
    parentAgentId: "parent",
    provider: "codex",
    title: id,
    description: null,
    subtitle: null,
    status,
    requiresAttention: false,
    createdAt: new Date(),
  };
}

function managed(
  id: string,
  status: ManagedSubagentSnapshot["status"] = "idle",
  overrides: Partial<ManagedSubagentSnapshot> = {},
): ManagedSubagentSnapshot {
  return {
    id,
    status,
    parentAgentId: "parent",
    archivedAt: null,
    hasBusyDescendant: false,
    ...overrides,
  };
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason: unknown) => void;
  const promise = new Promise<T>((resolvePromise, rejectPromise) => {
    resolve = resolvePromise;
    reject = rejectPromise;
  });
  return { promise, resolve, reject };
}

describe("createArchiveFinishedSubagents", () => {
  it("dispatches provider and Paseo finished rows in parallel in one synchronous turn without a progress ticker", async () => {
    const settledFirst = deferred<void>();
    const settledSecond = deferred<void>();
    const providerBatch = deferred<{
      archivedIds: string[];
      skippedIds: string[];
      dismissedIds: string[];
      failures: Array<{ id: string; error: unknown }>;
    }>();
    const current = new Map([
      ["first", managed("first")],
      ["second", managed("second")],
      ["resumed", managed("resumed", "running")],
    ]);
    const events: string[] = [];
    const statusSnapshots: string[] = [];
    const archive = createArchiveFinishedSubagents(
      [provider("native"), paseo("first"), paseo("second", "error"), paseo("resumed")],
      {
        parentAgentId: "parent",
        getManagedSubagent: ({ agentId: id }) => current.get(id),
        archiveManagedSubagentsBatch: (items) => {
          events.push(`paseo-batch:${items.map((item) => item.address.agentId).join(",")}`);
        },
        whenManagedSubagentSettled: ({ agentId: id }) =>
          id === "first" ? settledFirst.promise : settledSecond.promise,
        archiveProviderSubagents: (ids) => {
          events.push(`provider-batch:${ids.join(",")}`);
          return providerBatch.promise;
        },
      },
    );
    archive.subscribe(() => {
      statusSnapshots.push(archive.getState().status.kind);
    });

    const operation = archive.archiveFinished();
    // Both batches are dispatched synchronously in the same turn with zero 1/N archiving state.
    expect(events).toEqual(["paseo-batch:first,second", "provider-batch:native"]);
    expect(archive.getState()).toEqual({ eligibleCount: 4, status: { kind: "idle" } });

    settledFirst.resolve();
    settledSecond.resolve();
    providerBatch.resolve({
      archivedIds: ["native"],
      skippedIds: [],
      dismissedIds: [],
      failures: [],
    });

    await expect(operation).resolves.toEqual({
      archivedPaseoIds: ["first", "second"],
      archivedProviderIds: ["native"],
      dismissedProviderIds: [],
      skippedPaseoIds: ["resumed"],
      skippedProviderIds: [],
      failures: [],
    });
    expect(statusSnapshots.includes("archiving")).toBe(false);
    expect(archive.getState()).toEqual({ eligibleCount: 4, status: { kind: "idle" } });
  });

  it("rolls back only failed rows, retains retry state for retryable failures, and resets on eligible-set change", async () => {
    const firstSettled = deferred<void>();
    const secondSettled = deferred<void>();
    const retrySettled = deferred<void>();
    const current = new Map([
      ["first", managed("first")],
      ["second", managed("second")],
    ]);
    const calls: string[][] = [];
    const errors: unknown[] = [];
    const firstError = new Error("first failed");
    let attempt = 0;

    const archive = createArchiveFinishedSubagents([paseo("first"), paseo("second")], {
      parentAgentId: "parent",
      getManagedSubagent: ({ agentId: id }) => current.get(id),
      archiveManagedSubagentsBatch: (items) => {
        attempt += 1;
        calls.push(items.map((item) => item.address.agentId));
        if (attempt === 1) {
          queueMicrotask(() => {
            items[0]?.onError(firstError);
            firstSettled.resolve();
            secondSettled.resolve();
          });
          return;
        }
        const retryError = new Error("retry failed");
        queueMicrotask(() => {
          items[0]?.onError(retryError);
          retrySettled.resolve();
        });
      },
      whenManagedSubagentSettled: ({ agentId: id }) => {
        if (attempt !== 1) return retrySettled.promise;
        return id === "first" ? firstSettled.promise : secondSettled.promise;
      },
      archiveProviderSubagents: async () => ({
        archivedIds: [],
        skippedIds: [],
        dismissedIds: [],
        failures: [],
      }),
      reportError: (error) => errors.push(error),
    });

    const firstAttempt = archive.archiveFinished();
    archive.setRows([paseo("second")]);
    await expect(firstAttempt).resolves.toEqual({
      archivedPaseoIds: ["second"],
      archivedProviderIds: [],
      dismissedProviderIds: [],
      skippedPaseoIds: [],
      skippedProviderIds: [],
      failures: [{ id: "first", error: firstError }],
    });
    expect(errors).toEqual([firstError]);

    expect(archive.getState()).toEqual({
      eligibleCount: 1,
      status: { kind: "failed", failedCount: 1, totalCount: 1 },
    });

    archive.setRows([paseo("first")]);
    expect(archive.getState()).toEqual({
      eligibleCount: 1,
      status: { kind: "failed", failedCount: 1, totalCount: 1 },
    });

    archive.setRows([paseo("first", "error")]);
    expect(archive.getState()).toEqual({
      eligibleCount: 1,
      status: { kind: "failed", failedCount: 1, totalCount: 1 },
    });

    const retryAttempt = archive.archiveFinished();
    expect(calls).toEqual([["first", "second"], ["first"]]);
    const retryResult = await retryAttempt;
    expect(retryResult.failures).toHaveLength(1);
    expect(retryResult.failures[0]?.id).toBe("first");

    expect(archive.getState()).toEqual({
      eligibleCount: 1,
      status: { kind: "failed", failedCount: 1, totalCount: 1 },
    });
    archive.setRows([paseo("first"), paseo("later")]);
    expect(archive.getState()).toEqual({ eligibleCount: 2, status: { kind: "idle" } });
  });

  it("keeps retained failure for eligible status changes and row reorder, then resets on membership change", async () => {
    const firstError = new Error("first failed");
    const secondError = new Error("second failed");
    const current = new Map([
      ["first", managed("first")],
      ["second", managed("second")],
    ]);
    const archive = createArchiveFinishedSubagents([paseo("first"), paseo("second")], {
      parentAgentId: "parent",
      getManagedSubagent: ({ agentId: id }) => current.get(id),
      archiveManagedSubagentsBatch: (items) => {
        for (const item of items) {
          item.onError(item.address.agentId === "first" ? firstError : secondError);
        }
      },
      whenManagedSubagentSettled: async () => undefined,
      archiveProviderSubagents: async () => ({
        archivedIds: [],
        skippedIds: [],
        dismissedIds: [],
        failures: [],
      }),
    });

    const operation = archive.archiveFinished();
    archive.setRows([]);
    await operation;
    archive.setRows([paseo("first"), paseo("second")]);

    archive.setRows([paseo("second", "error"), paseo("first", "error")]);
    expect(archive.getState()).toEqual({
      eligibleCount: 2,
      status: { kind: "failed", failedCount: 2, totalCount: 2 },
    });

    archive.setRows([paseo("second", "error")]);
    expect(archive.getState()).toEqual({ eligibleCount: 1, status: { kind: "idle" } });
  });

  it("clears retry state when the authoritative failed child is running", async () => {
    const current = new Map([["failed", managed("failed")]]);
    const archive = createArchiveFinishedSubagents([paseo("failed")], {
      parentAgentId: "parent",
      getManagedSubagent: ({ agentId: id }) => current.get(id),
      archiveManagedSubagentsBatch: (items) => {
        current.set("failed", managed("failed", "running"));
        items[0]?.onError(new Error("archive failed"));
      },
      whenManagedSubagentSettled: async () => undefined,
      archiveProviderSubagents: async () => ({
        archivedIds: [],
        skippedIds: [],
        dismissedIds: [],
        failures: [],
      }),
    });

    const operation = archive.archiveFinished();
    archive.setRows([]);
    await operation;
    archive.setRows([paseo("failed", "running")]);

    expect(archive.getState()).toEqual({ eligibleCount: 0, status: { kind: "idle" } });
    await expect(archive.archiveFinished()).resolves.toEqual({
      archivedPaseoIds: [],
      archivedProviderIds: [],
      dismissedProviderIds: [],
      skippedPaseoIds: [],
      skippedProviderIds: [],
      failures: [],
    });
  });

  it("clears retry state when the authoritative failed child is initializing", async () => {
    const current = new Map([["failed", managed("failed")]]);
    const archive = createArchiveFinishedSubagents([paseo("failed")], {
      parentAgentId: "parent",
      getManagedSubagent: ({ agentId: id }) => current.get(id),
      archiveManagedSubagentsBatch: (items) => {
        current.set("failed", managed("failed", "initializing"));
        items[0]?.onError(new Error("archive failed"));
      },
      whenManagedSubagentSettled: async () => undefined,
      archiveProviderSubagents: async () => ({
        archivedIds: [],
        skippedIds: [],
        dismissedIds: [],
        failures: [],
      }),
    });

    const operation = archive.archiveFinished();
    archive.setRows([]);
    await operation;
    archive.setRows([paseo("failed", "initializing")]);

    expect(archive.getState()).toEqual({ eligibleCount: 0, status: { kind: "idle" } });
    await expect(archive.archiveFinished()).resolves.toEqual({
      archivedPaseoIds: [],
      archivedProviderIds: [],
      dismissedProviderIds: [],
      skippedPaseoIds: [],
      skippedProviderIds: [],
      failures: [],
    });
  });

  it.each([
    ["is missing", (current: Map<string, ManagedSubagentSnapshot>) => current.delete("failed")],
    [
      "is archived",
      (current: Map<string, ManagedSubagentSnapshot>) =>
        current.set("failed", managed("failed", "idle", { archivedAt: new Date() })),
    ],
    [
      "belongs to a different parent",
      (current: Map<string, ManagedSubagentSnapshot>) =>
        current.set("failed", managed("failed", "idle", { parentAgentId: "other-parent" })),
    ],
  ])(
    "clears retry state when the authoritative failed child %s",
    async (_label, updateSnapshot) => {
      const error = new Error("archive failed");
      const current = new Map([["failed", managed("failed")]]);
      const archive = createArchiveFinishedSubagents([paseo("failed")], {
        parentAgentId: "parent",
        getManagedSubagent: ({ agentId: id }) => current.get(id),
        archiveManagedSubagentsBatch: (items) => {
          updateSnapshot(current);
          items[0]?.onError(error);
        },
        whenManagedSubagentSettled: async () => undefined,
        archiveProviderSubagents: async () => ({
          archivedIds: [],
          skippedIds: [],
          dismissedIds: [],
          failures: [],
        }),
      });

      await expect(archive.archiveFinished()).resolves.toEqual({
        archivedPaseoIds: [],
        archivedProviderIds: [],
        dismissedProviderIds: [],
        skippedPaseoIds: [],
        skippedProviderIds: [],
        failures: [{ id: "failed", error }],
      });
      expect(archive.getState()).toEqual({ eligibleCount: 1, status: { kind: "idle" } });
    },
  );

  it("retains only eligible rolled-back failures and retries only those children", async () => {
    const firstError = new Error("first failed");
    const secondError = new Error("second failed");
    const current = new Map([
      ["first", managed("first")],
      ["second", managed("second")],
    ]);
    const calls: string[][] = [];
    let attempt = 0;
    const archive = createArchiveFinishedSubagents([paseo("first"), paseo("second")], {
      parentAgentId: "parent",
      getManagedSubagent: ({ agentId: id }) => current.get(id),
      archiveManagedSubagentsBatch: (items) => {
        attempt += 1;
        calls.push(items.map((item) => item.address.agentId));
        if (attempt === 1) {
          items[0]?.onError(firstError);
          current.set("second", managed("second", "running"));
          items[1]?.onError(secondError);
        }
      },
      whenManagedSubagentSettled: async () => undefined,
      archiveProviderSubagents: async () => ({
        archivedIds: [],
        skippedIds: [],
        dismissedIds: [],
        failures: [],
      }),
    });

    const operation = archive.archiveFinished();
    archive.setRows([]);
    await expect(operation).resolves.toEqual({
      archivedPaseoIds: [],
      archivedProviderIds: [],
      dismissedProviderIds: [],
      skippedPaseoIds: [],
      skippedProviderIds: [],
      failures: [
        { id: "first", error: firstError },
        { id: "second", error: secondError },
      ],
    });
    archive.setRows([paseo("first"), paseo("second", "running")]);

    expect(archive.getState()).toEqual({
      eligibleCount: 1,
      status: { kind: "failed", failedCount: 1, totalCount: 1 },
    });
    await expect(archive.archiveFinished()).resolves.toEqual({
      archivedPaseoIds: ["first"],
      archivedProviderIds: [],
      dismissedProviderIds: [],
      skippedPaseoIds: [],
      skippedProviderIds: [],
      failures: [],
    });
    expect(calls).toEqual([["first", "second"], ["first"]]);
  });

  it("rechecks each managed child and skips resumed, missing, archived, reparented, running, and initializing rows", async () => {
    const rows = [
      paseo("first"),
      paseo("resumed"),
      paseo("missing"),
      paseo("archived"),
      paseo("reparented"),
      paseo("running"),
      paseo("initializing"),
    ];
    const current = new Map<string, ManagedSubagentSnapshot>([
      ["first", managed("first")],
      ["resumed", managed("resumed", "running")],
      ["archived", managed("archived", "idle", { archivedAt: new Date() })],
      ["reparented", managed("reparented", "idle", { parentAgentId: "other-parent" })],
      ["running", managed("running", "running")],
      ["initializing", managed("initializing", "initializing")],
    ]);
    const archived: string[] = [];
    const archive = createArchiveFinishedSubagents(rows, {
      parentAgentId: "parent",
      getManagedSubagent: ({ agentId: id }) => current.get(id),
      archiveManagedSubagentsBatch: (items) => {
        archived.push(...items.map((item) => item.address.agentId));
      },
      whenManagedSubagentSettled: async () => undefined,
      archiveProviderSubagents: async () => ({
        archivedIds: [],
        skippedIds: [],
        dismissedIds: [],
        failures: [],
      }),
    });

    await expect(archive.archiveFinished()).resolves.toEqual({
      archivedPaseoIds: ["first"],
      archivedProviderIds: [],
      dismissedProviderIds: [],
      skippedPaseoIds: ["resumed", "missing", "archived", "reparented", "running", "initializing"],
      skippedProviderIds: [],
      failures: [],
    });

    expect(archived).toEqual(["first"]);
    expect(archive.getState()).toEqual({ eligibleCount: 7, status: { kind: "idle" } });
  });

  it("records provider failure retry state and reports error while leaving succeeded Paseo rows archived", async () => {
    const providerError = new Error("provider archive failed");
    const errors: unknown[] = [];
    const current = new Map([["managed-ok", managed("managed-ok")]]);
    const archive = createArchiveFinishedSubagents([paseo("managed-ok"), provider("native-fail")], {
      parentAgentId: "parent",
      getManagedSubagent: ({ agentId: id }) => current.get(id),
      archiveManagedSubagentsBatch: () => undefined,
      whenManagedSubagentSettled: async () => undefined,
      archiveProviderSubagents: async (ids) => ({
        archivedIds: [],
        skippedIds: [],
        dismissedIds: [],
        failures: ids.map((id) => ({ id, error: providerError })),
      }),
      reportError: (error) => errors.push(error),
    });

    const outcome = await archive.archiveFinished();
    expect(outcome).toEqual({
      archivedPaseoIds: ["managed-ok"],
      archivedProviderIds: [],
      dismissedProviderIds: [],
      skippedPaseoIds: [],
      skippedProviderIds: [],
      failures: [{ id: "native-fail", error: providerError }],
    });
    expect(errors).toEqual([providerError]);
    expect(archive.getState()).toEqual({
      eligibleCount: 2,
      status: { kind: "failed", failedCount: 1, totalCount: 1 },
    });
  });

  it("does not let a stale run overwrite the state of a newer run", async () => {
    const batches: Array<{ ids: string[]; result: ReturnType<typeof deferred<ProviderResult>> }> =
      [];
    const errors: unknown[] = [];
    const archive = createArchiveFinishedSubagents([provider("p1")], {
      parentAgentId: "parent",
      getManagedSubagent: () => undefined,
      archiveManagedSubagentsBatch: () => undefined,
      whenManagedSubagentSettled: async () => undefined,
      archiveProviderSubagents: (ids) => {
        const result = deferred<ProviderResult>();
        batches.push({ ids: [...ids], result });
        return result.promise;
      },
      reportError: (error) => errors.push(error),
    });

    const staleRun = archive.archiveFinished();
    archive.setRows([provider("p1"), provider("p2")]);
    const freshRun = archive.archiveFinished();
    expect(batches.map((batch) => batch.ids)).toEqual([["p1"], ["p1", "p2"]]);

    // The newer run settles first and succeeds.
    batches[1]?.result.resolve({
      archivedIds: ["p1", "p2"],
      skippedIds: [],
      dismissedIds: [],
      failures: [],
    });
    await expect(freshRun).resolves.toMatchObject({ archivedProviderIds: ["p1", "p2"] });
    expect(archive.getState()).toEqual({ eligibleCount: 2, status: { kind: "idle" } });

    // The stale run settles last with a failure: its caller still sees the failure,
    // but it must not publish failed state over the newer run.
    const staleError = new Error("stale archive failed");
    batches[0]?.result.resolve({
      archivedIds: [],
      skippedIds: [],
      dismissedIds: [],
      failures: [{ id: "p1", error: staleError }],
    });
    await expect(staleRun).resolves.toMatchObject({
      failures: [{ id: "p1", error: staleError }],
    });
    expect(archive.getState()).toEqual({ eligibleCount: 2, status: { kind: "idle" } });
    expect(errors).toEqual([]);

    // Archiving again still dispatches the current rows.
    const retryRun = archive.archiveFinished();
    expect(batches.map((batch) => batch.ids)).toEqual([["p1"], ["p1", "p2"], ["p1", "p2"]]);
    batches[2]?.result.resolve({
      archivedIds: ["p1", "p2"],
      skippedIds: [],
      dismissedIds: [],
      failures: [],
    });
    await expect(retryRun).resolves.toMatchObject({ archivedProviderIds: ["p1", "p2"] });
    expect(archive.getState()).toEqual({ eligibleCount: 2, status: { kind: "idle" } });
  });

  it("clears failed state instead of leaving a dead retry when nothing is eligible", async () => {
    const result = deferred<ProviderResult>();
    const archive = createArchiveFinishedSubagents([provider("p1")], {
      parentAgentId: "parent",
      getManagedSubagent: () => undefined,
      archiveManagedSubagentsBatch: () => undefined,
      whenManagedSubagentSettled: async () => undefined,
      archiveProviderSubagents: () => result.promise,
    });

    const operation = archive.archiveFinished();
    archive.setRows([]);
    const error = new Error("archive failed");
    result.resolve({
      archivedIds: [],
      skippedIds: [],
      dismissedIds: [],
      failures: [{ id: "p1", error }],
    });
    await expect(operation).resolves.toMatchObject({ failures: [{ id: "p1", error }] });
    expect(archive.getState()).toEqual({
      eligibleCount: 0,
      status: { kind: "failed", failedCount: 1, totalCount: 1 },
    });

    await expect(archive.archiveFinished()).resolves.toEqual({
      archivedPaseoIds: [],
      archivedProviderIds: [],
      dismissedProviderIds: [],
      skippedPaseoIds: [],
      skippedProviderIds: [],
      failures: [],
    });
    expect(archive.getState()).toEqual({ eligibleCount: 0, status: { kind: "idle" } });
  });

  it("ignores a late-settling run after an empty archiveFinished invalidates it", async () => {
    const result = deferred<ProviderResult>();
    const errors: unknown[] = [];
    const archive = createArchiveFinishedSubagents([provider("p1")], {
      parentAgentId: "parent",
      getManagedSubagent: () => undefined,
      archiveManagedSubagentsBatch: () => undefined,
      whenManagedSubagentSettled: async () => undefined,
      archiveProviderSubagents: () => result.promise,
      reportError: (error) => errors.push(error),
    });

    const operation = archive.archiveFinished();
    archive.setRows([]);
    await expect(archive.archiveFinished()).resolves.toEqual({
      archivedPaseoIds: [],
      archivedProviderIds: [],
      dismissedProviderIds: [],
      skippedPaseoIds: [],
      skippedProviderIds: [],
      failures: [],
    });
    expect(archive.getState()).toEqual({ eligibleCount: 0, status: { kind: "idle" } });

    const error = new Error("late archive failed");
    result.resolve({
      archivedIds: [],
      skippedIds: [],
      dismissedIds: [],
      failures: [{ id: "p1", error }],
    });
    await expect(operation).resolves.toMatchObject({ failures: [{ id: "p1", error }] });

    expect(archive.getState()).toEqual({ eligibleCount: 0, status: { kind: "idle" } });
    expect(errors).toEqual([]);
  });

  it("supports legacy local dismissal on older daemons without providerSubagentArchive", async () => {
    const finished = provider("finished");
    const running = provider("running", "running");
    const dismissed: string[][] = [];
    const archive = createArchiveFinishedSubagents([finished, running], {
      parentAgentId: "parent",
      getManagedSubagent: () => undefined,
      archiveManagedSubagentsBatch: () => undefined,
      whenManagedSubagentSettled: async () => undefined,
      archiveProviderSubagents: async (ids) => {
        dismissed.push([...ids]);
        return {
          archivedIds: [],
          skippedIds: [],
          dismissedIds: [...ids],
          failures: [],
        };
      },
    });

    await expect(archive.archiveFinished()).resolves.toEqual({
      archivedPaseoIds: [],
      archivedProviderIds: [],
      dismissedProviderIds: ["finished"],
      skippedPaseoIds: [],
      skippedProviderIds: [],
      failures: [],
    });

    expect(dismissed).toEqual([["finished"]]);
  });
});

describe("closed managed subagents", () => {
  it("counts a closed child as finished", () => {
    const archive = createArchiveFinishedSubagents([paseo("closed-child", "closed")], {
      parentAgentId: "parent",
      getManagedSubagent: () => undefined,
      archiveManagedSubagentsBatch: () => undefined,
      whenManagedSubagentSettled: async () => undefined,
      archiveProviderSubagents: async () => ({
        archivedIds: [],
        skippedIds: [],
        dismissedIds: [],
        failures: [],
      }),
    });

    expect(archive.getState().eligibleCount).toBe(1);
  });

  it("archives a closed child instead of skipping it", async () => {
    const current = new Map([
      ["closed-child", managed("closed-child", "closed")],
      ["idle-child", managed("idle-child")],
    ]);
    const archived: string[] = [];
    const archive = createArchiveFinishedSubagents(
      [paseo("closed-child", "closed"), paseo("idle-child")],
      {
        parentAgentId: "parent",
        getManagedSubagent: ({ agentId }) => current.get(agentId),
        archiveManagedSubagentsBatch: (items) => {
          archived.push(...items.map((item) => item.address.agentId));
        },
        whenManagedSubagentSettled: async () => undefined,
        archiveProviderSubagents: async () => ({
          archivedIds: [],
          skippedIds: [],
          dismissedIds: [],
          failures: [],
        }),
      },
    );

    await expect(archive.archiveFinished()).resolves.toEqual({
      archivedPaseoIds: ["closed-child", "idle-child"],
      archivedProviderIds: [],
      dismissedProviderIds: [],
      skippedPaseoIds: [],
      skippedProviderIds: [],
      failures: [],
    });
    expect(archived).toEqual(["closed-child", "idle-child"]);
  });

  it("still skips a closed child that was resumed and is running by archive time", async () => {
    const current = new Map([["closed-child", managed("closed-child", "running")]]);
    const archive = createArchiveFinishedSubagents([paseo("closed-child", "closed")], {
      parentAgentId: "parent",
      getManagedSubagent: ({ agentId }) => current.get(agentId),
      archiveManagedSubagentsBatch: () => undefined,
      whenManagedSubagentSettled: async () => undefined,
      archiveProviderSubagents: async () => ({
        archivedIds: [],
        skippedIds: [],
        dismissedIds: [],
        failures: [],
      }),
    });

    await expect(archive.archiveFinished()).resolves.toEqual({
      archivedPaseoIds: [],
      archivedProviderIds: [],
      dismissedProviderIds: [],
      skippedPaseoIds: ["closed-child"],
      skippedProviderIds: [],
      failures: [],
    });
  });

  it("still skips a closed child that has live background work", async () => {
    const active = { ...paseo("closed-child", "closed"), backgroundWork: { count: 1 } };
    const archive = createArchiveFinishedSubagents([active], {
      parentAgentId: "parent",
      getManagedSubagent: () => undefined,
      archiveManagedSubagentsBatch: () => undefined,
      whenManagedSubagentSettled: async () => undefined,
      archiveProviderSubagents: async () => ({
        archivedIds: [],
        skippedIds: [],
        dismissedIds: [],
        failures: [],
      }),
    });

    expect(archive.getState().eligibleCount).toBe(0);
  });
});

it.each([{ waitingOn: 1 }, { hasBusyDescendant: true }])(
  "excludes pending work %o and rechecks before archiving",
  async (pending) => {
    const awaiting = { ...paseo("awaiting"), ...pending };
    const current = new Map([
      ["awaiting", managed("awaiting", "idle", pending)],
      ["done", managed("done")],
    ]);
    const archive = createArchiveFinishedSubagents([awaiting, paseo("done")], {
      parentAgentId: "parent",
      getManagedSubagent: ({ agentId }) => current.get(agentId),
      archiveManagedSubagentsBatch: () => undefined,
      whenManagedSubagentSettled: async () => undefined,
      archiveProviderSubagents: async () => ({
        archivedIds: [],
        skippedIds: [],
        dismissedIds: [],
        failures: [],
      }),
    });

    expect(archive.getState().eligibleCount).toBe(1);

    const stale = createArchiveFinishedSubagents([paseo("done")], {
      parentAgentId: "parent",
      getManagedSubagent: () => managed("done", "idle", pending),
      archiveManagedSubagentsBatch: () => undefined,
      whenManagedSubagentSettled: async () => undefined,
      archiveProviderSubagents: async () => ({
        archivedIds: [],
        skippedIds: [],
        dismissedIds: [],
        failures: [],
      }),
    });
    expect(await stale.archiveFinished()).toMatchObject({
      archivedPaseoIds: [],
      skippedPaseoIds: ["done"],
    });
  },
);

it("excludes live background work and rechecks it before dispatching batch archive", async () => {
  const active = { ...paseo("active"), backgroundWork: { count: 1 } };
  const current = new Map([
    ["first", managed("first")],
    ["later", managed("later")],
    ["active", managed("active", "idle", { backgroundWork: { count: 1 } })],
  ]);
  const calls: string[] = [];
  const archive = createArchiveFinishedSubagents([paseo("first"), paseo("later"), active], {
    parentAgentId: "parent",
    getManagedSubagent: ({ agentId }) => current.get(agentId),
    archiveManagedSubagentsBatch: (items) => {
      calls.push(...items.map((item) => item.address.agentId));
    },
    whenManagedSubagentSettled: async () => undefined,
    archiveProviderSubagents: async () => ({
      archivedIds: [],
      skippedIds: [],
      dismissedIds: [],
      failures: [],
    }),
  });
  expect(archive.getState().eligibleCount).toBe(2);
  current.set("later", managed("later", "idle", { backgroundWork: { count: 1 } }));
  expect(await archive.archiveFinished()).toMatchObject({
    archivedPaseoIds: ["first"],
    skippedPaseoIds: ["later"],
  });
  expect(calls).toEqual(["first"]);
});
