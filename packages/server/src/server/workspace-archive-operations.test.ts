import { join } from "node:path";
import { describe, expect, test } from "vitest";

import { createTempDir } from "../test-utils/temp-dir.js";
import { createTestLogger } from "../test-utils/test-logger.js";
import { createWorkspaceProvisioningService } from "./session/workspace-provisioning/workspace-provisioning-service.js";
import { createWorkspaceRecoveryService } from "./session/workspace-recovery/workspace-recovery-service.js";
import { createNoopWorkspaceGitService } from "./test-utils/workspace-git-service-stub.js";
import { createTestWorkspaceRegistry } from "./test-utils/workspace-registry.js";
import { WorkspaceArchiveOperations } from "./workspace-archive-operations.js";
import { type ArchiveResult, WorkspaceArchiveCanceledError } from "./workspace-archive-service.js";
import { FileBackedProjectRegistry } from "./workspace-registry.js";

interface Deferred<T> {
  promise: Promise<T>;
  resolve: (value: T) => void;
  reject: (error: unknown) => void;
}

function deferred<T = void>(): Deferred<T> {
  let resolve!: (value: T) => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function archived(agentIds: string[]): ArchiveResult {
  return {
    status: "archived",
    archivedAt: "2026-01-01T00:00:00.000Z",
    archivedAgentIds: agentIds,
    archivedWorkspaceIds: ["ws"],
    removedDirectory: false,
  };
}

/**
 * An archive that parks until released, then honours its abort signal the way archiveByScope's
 * checkpoints do: an aborted run reports the agents it already took down.
 */
function parkedArchive(agentIds: string[]) {
  const release = deferred();
  const started = deferred();
  let signal: AbortSignal | null = null;
  return {
    release: () => release.resolve(),
    started: started.promise,
    get aborted() {
      return signal?.aborted ?? false;
    },
    run: async (runSignal: AbortSignal) => {
      signal = runSignal;
      started.resolve();
      await release.promise;
      if (runSignal.aborted) throw new WorkspaceArchiveCanceledError("stamp");
      return archived(agentIds);
    },
  };
}

async function recoveryFixture(
  unarchiveWorkspaceAgents: Parameters<
    typeof createWorkspaceProvisioningService
  >[0]["unarchiveWorkspaceAgents"],
) {
  const paseoHome = await createTempDir("overlapping-imports-");
  const logger = createTestLogger();
  const workspaceRegistry = createTestWorkspaceRegistry({ paseoHome });
  const projectRegistry = new FileBackedProjectRegistry(join(paseoHome, "projects.json"), logger);
  await workspaceRegistry.initialize();
  await projectRegistry.initialize();
  const session = () =>
    createWorkspaceProvisioningService({
      paseoHome,
      logger,
      workspaceRegistry,
      projectRegistry,
      workspaceGitService: createNoopWorkspaceGitService(),
      isDirectory: async () => true,
      unarchiveWorkspaceAgents,
    });
  const first = session();
  const second = session();
  const { workspaceId } = await first.createWorkspaceForManagedDirectory();
  await workspaceRegistry.archive(workspaceId, "2026-01-01T00:00:00.000Z");
  const record = (await workspaceRegistry.get(workspaceId))!;
  return { first, second, workspaceRegistry, record, workspaceId, paseoHome };
}

describe("WorkspaceArchiveOperations", () => {
  test("overlapping imports publish their own records but recover one archive's agents once", async () => {
    const entered = deferred();
    const release = deferred();
    let calls = 0;
    const { first, second, workspaceRegistry, record, workspaceId, paseoHome } =
      await recoveryFixture(async () => {
        if (++calls > 1) return {};
        entered.resolve();
        await release.promise;
        return { failedAgentCount: 1 };
      });
    const observer = createWorkspaceRecoveryService({
      paseoHome,
      getWorkspace: (id) => workspaceRegistry.get(id),
      getProject: async () => null,
      isDirectory: async () => true,
      getPendingAgentRecovery: second.getPendingAgentRecovery,
      waitForDeferredPublication: (id) => workspaceRegistry.waitForDeferredPublication(id),
      unarchiveWorkspace: async () => {
        throw new Error("A joining restore must not unarchive twice");
      },
    });
    // Both imports selected the archived record before either commit began.
    const a = first.unarchiveWorkspaceAndAgents(record);
    await entered.promise;
    const b = second.unarchiveWorkspaceAndAgents({ ...record, title: "Second" });
    let joined;
    try {
      await expect
        .poll(async () => (await workspaceRegistry.get(workspaceId))?.title, { timeout: 5_000 })
        .toBe("Second");
      expect(workspaceRegistry.isPublicationDeferred(workspaceId)).toBe(true);
      joined = observer.restore(workspaceId);
    } finally {
      release.resolve();
    }
    const results = await Promise.all([a, b]);
    await expect(joined).resolves.toEqual({
      workspaceId,
      action: "unarchive",
      failedAgentCount: 1,
    });
    expect(results.map((result) => result.agentRecovery)).toEqual([
      { failedAgentCount: 1 },
      { failedAgentCount: 1 },
    ]);
    expect(calls).toBe(1);
    expect(first.getPendingAgentRecovery(workspaceId)).toBeUndefined();
    expect(workspaceRegistry.isPublicationDeferred(workspaceId)).toBe(false);
  });

  test("a different archive stamp or legacy policy runs independently and rejection permits retry", async () => {
    const entered = deferred();
    const release = deferred();
    let attempts = 0;
    const { first, second, record, workspaceId, workspaceRegistry } = await recoveryFixture(
      async ({ archivedAt, allowLegacyFallback }) => {
        if (!allowLegacyFallback) return { failedAgentCount: 2 };
        if (archivedAt === "2026-01-02T00:00:00.000Z") return { failedAgentCount: 3 };
        if (++attempts > 1) return {};
        entered.resolve();
        await release.promise;
        return {};
      },
    );
    const running = first.unarchiveWorkspaceAndAgents(record);
    await entered.promise;
    try {
      const active = (await workspaceRegistry.get(workspaceId))!;
      const undo = await second.unarchiveWorkspaceAndAgents(active, record.archivedAt);
      expect(undo.agentRecovery).toEqual({ failedAgentCount: 2 });
      const later = await second.unarchiveWorkspaceAndAgents({
        ...record,
        archivedAt: "2026-01-02T00:00:00.000Z",
      });
      expect(later.agentRecovery).toEqual({ failedAgentCount: 3 });
    } finally {
      release.reject(new Error("agent listing failed"));
      await expect(running).rejects.toThrow("agent listing failed");
    }
    expect(second.getPendingAgentRecovery(workspaceId)).toBeUndefined();
    expect(workspaceRegistry.isPublicationDeferred(workspaceId)).toBe(false);
    await expect(second.unarchiveWorkspaceAndAgents(record)).resolves.toMatchObject({
      agentRecovery: {},
    });
    expect(attempts).toBe(2);
  });

  test("an undo during a running archive aborts it and restores the agents it took down", async () => {
    const operations = new WorkspaceArchiveOperations();
    const archive = parkedArchive(["agent-a", "agent-b"]);
    const restored: Array<string | undefined> = [];

    const archiveDone = operations.archive("ws", archive.run);
    await archive.started;
    const undoDone = operations.undo("ws", async ({ archivedAt }) => {
      restored.push(archivedAt);
    });

    expect(archive.aborted).toBe(true);
    expect(restored).toEqual([]);
    archive.release();

    await expect(archiveDone).resolves.toEqual({ kind: "canceled", archivedAt: "stamp" });
    await undoDone;
    expect(restored).toEqual(["stamp"]);
  });

  test("an undo after archive completion delegates restoration to persisted state", async () => {
    const operations = new WorkspaceArchiveOperations();
    await operations.archive("ws", async () => archived(["agent-a"]));

    const restored: Array<string | undefined> = [];
    await operations.undo("ws", async ({ archivedAt }) => {
      restored.push(archivedAt);
    });

    expect(restored).toEqual([undefined]);
  });

  test("restore runs only after the aborted archive has stopped", async () => {
    const operations = new WorkspaceArchiveOperations();
    const archive = parkedArchive([]);
    const order: string[] = [];

    const archiveDone = operations
      .archive("ws", async (signal) => {
        try {
          return await archive.run(signal);
        } finally {
          order.push("archive stopped");
        }
      })
      .catch(() => undefined);
    await archive.started;
    const undoDone = operations.undo("ws", async () => {
      order.push("restore");
    });
    archive.release();
    await Promise.all([archiveDone, undoDone]);

    expect(order).toEqual(["archive stopped", "restore"]);
  });

  test("a second archive while one runs joins it instead of archiving twice", async () => {
    const operations = new WorkspaceArchiveOperations();
    const archive = parkedArchive(["agent-a"]);
    let runs = 0;
    const run = (signal: AbortSignal) => {
      runs += 1;
      return archive.run(signal);
    };

    const first = operations.archive("ws", run);
    const second = operations.archive("ws", run);
    archive.release();

    await expect(Promise.all([first, second])).resolves.toEqual([
      { kind: "archived", result: archived(["agent-a"]) },
      { kind: "archived", result: archived(["agent-a"]) },
    ]);
    expect(runs).toBe(1);
  });

  test.each([false, true])(
    "an in-flight archive with force=%s only accepts matching requests",
    async (force) => {
      const operations = new WorkspaceArchiveOperations();
      const archive = parkedArchive(["agent-a"]);
      const first = operations.archive("ws", archive.run, force);
      await archive.started;

      try {
        await expect(operations.archive("ws", archive.run, !force)).rejects.toThrow(
          "An archive with different force settings is already running.",
        );
      } finally {
        archive.release();
        await first;
      }
    },
  );

  test("an archive requested during an undo runs after the undo, and wins", async () => {
    const operations = new WorkspaceArchiveOperations();
    await operations.archive("ws", async () => archived(["agent-a"]));

    const restoreGate = deferred();
    const order: string[] = [];
    const undoDone = operations.undo("ws", async () => {
      await restoreGate.promise;
      order.push("restored");
    });
    const rearchive = operations.archive("ws", async () => {
      order.push("archived again");
      return archived(["agent-a"]);
    });

    restoreGate.resolve();
    await undoDone;
    await expect(rearchive).resolves.toMatchObject({ kind: "archived" });
    expect(order).toEqual(["restored", "archived again"]);
  });

  test("archive, undo, archive in quick succession leaves the workspace archived", async () => {
    const operations = new WorkspaceArchiveOperations();
    const first = parkedArchive(["agent-a"]);
    const restored: Array<string | undefined> = [];

    const firstDone = operations.archive("ws", first.run);
    await first.started;
    const undoDone = operations.undo("ws", async ({ archivedAt }) => {
      restored.push(archivedAt);
    });
    // The re-archive must not join the archive the undo just aborted.
    const secondDone = operations.archive("ws", async () => archived(["agent-a"]));
    first.release();

    await expect(firstDone).resolves.toEqual({ kind: "canceled", archivedAt: "stamp" });
    await undoDone;
    await expect(secondDone).resolves.toMatchObject({ kind: "archived" });
    expect(restored).toEqual(["stamp"]);
  });

  test("a second undo while one runs joins it", async () => {
    const operations = new WorkspaceArchiveOperations();
    await operations.archive("ws", async () => archived(["agent-a"]));
    const restoreGate = deferred();
    let restores = 0;
    const restore = async () => {
      restores += 1;
      await restoreGate.promise;
    };

    const first = operations.undo("ws", restore);
    const second = operations.undo("ws", restore);
    restoreGate.resolve();
    await Promise.all([first, second]);

    expect(restores).toBe(1);
  });

  test("a failed restore frees the lane for retry", async () => {
    const operations = new WorkspaceArchiveOperations();
    await operations.archive("ws", async () => archived(["agent-a"]));

    await expect(
      operations.undo("ws", async () => {
        throw new Error("worktree recreation failed");
      }),
    ).rejects.toThrow("worktree recreation failed");

    const restored: Array<string | undefined> = [];
    await operations.undo("ws", async ({ archivedAt }) => {
      restored.push(archivedAt);
    });
    expect(restored).toEqual([undefined]);
  });

  test("a repeat archive still delegates undo to persisted state", async () => {
    const operations = new WorkspaceArchiveOperations();
    await operations.archive("ws", async () => archived(["agent-a"]));
    await operations.archive("ws", async () => ({
      archivedAgentIds: ["agent-a"],
      archivedWorkspaceIds: [],
      removedDirectory: false,
    }));
    const restored: Array<string | undefined> = [];

    await operations.undo("ws", async ({ archivedAt }) => {
      restored.push(archivedAt);
    });

    expect(restored).toEqual([undefined]);
  });

  test("each completed undo reads the current persisted state", async () => {
    const operations = new WorkspaceArchiveOperations();
    await operations.archive("ws", async () => archived(["agent-a"]));
    const restored: Array<string | undefined> = [];
    const restore = async ({ archivedAt }: { archivedAt?: string }) => {
      restored.push(archivedAt);
    };

    await operations.undo("ws", restore);
    await operations.undo("ws", restore);

    expect(restored).toEqual([undefined, undefined]);
  });

  test("a fresh daemon delegates undo to persisted workspace state", async () => {
    const operations = new WorkspaceArchiveOperations();
    const inputs: unknown[] = [];
    await operations.undo("ws", async (input) => {
      inputs.push(input);
    });
    expect(inputs).toEqual([{ archivedAt: undefined }]);
  });

  test("workspaces have independent lanes", async () => {
    const operations = new WorkspaceArchiveOperations();
    const archive = parkedArchive(["agent-a"]);

    const parked = operations.archive("ws-a", archive.run);
    await archive.started;
    await expect(operations.archive("ws-b", async () => archived(["agent-b"]))).resolves.toEqual({
      kind: "archived",
      result: archived(["agent-b"]),
    });
    await operations.undo("ws-b", async () => {});

    expect(archive.aborted).toBe(false);
    archive.release();
    await expect(parked).resolves.toMatchObject({ kind: "archived" });
  });

  test("a failed archive frees the lane for the next request", async () => {
    const operations = new WorkspaceArchiveOperations();
    await expect(
      operations.archive("ws", async () => {
        throw new Error("registry unavailable");
      }),
    ).rejects.toThrow("registry unavailable");

    await expect(operations.archive("ws", async () => archived([]))).resolves.toMatchObject({
      kind: "archived",
    });
  });

  test("concurrent restores share the failed agent count without rerunning recovery", async () => {
    const operations = new WorkspaceArchiveOperations();
    const gate = deferred();
    let calls = 0;
    const restore = async () => {
      calls += 1;
      await gate.promise;
      return { failedAgentCount: 2 };
    };

    const first = operations.restore("ws", restore);
    const second = operations.restore("ws", restore);
    gate.resolve();

    await expect(Promise.all([first, second])).resolves.toEqual([
      { failedAgentCount: 2 },
      { failedAgentCount: 2 },
    ]);
    expect(calls).toBe(1);
  });

  test("concurrent restores join the in-flight restore and share its outcome", async () => {
    const operations = new WorkspaceArchiveOperations();
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    let calls = 0;

    const first = operations.restore("ws", async () => {
      calls += 1;
      await gate;
      throw new Error("restore setup failed");
    });
    const second = operations.restore("ws", async () => {
      calls += 1;
    });

    release();
    await expect(first).rejects.toThrow("restore setup failed");
    await expect(second).rejects.toThrow("restore setup failed");
    expect(calls).toBe(1);

    await operations.restore("ws", async () => {
      calls += 1;
    });
    expect(calls).toBe(2);
  });

  test("undo after a restore queued behind a running archive still aborts the archive and shares the undo outcome", async () => {
    const operations = new WorkspaceArchiveOperations();
    const archive = parkedArchive(["agent-a"]);
    const order: string[] = [];
    let restoreCalls = 0;

    const archiveDone = operations.archive("ws", async (signal) => {
      try {
        return await archive.run(signal);
      } finally {
        order.push("archive stopped");
      }
    });
    await archive.started;

    const restoreDone = operations.restore("ws", async () => {
      restoreCalls += 1;
      order.push("restore");
    });
    expect(archive.aborted).toBe(false);

    const undoDone = operations.undo("ws", async ({ archivedAt }) => {
      order.push(`undo:${archivedAt}`);
      return { failedAgentCount: 1 };
    });
    expect(archive.aborted).toBe(true);

    archive.release();
    await expect(archiveDone).resolves.toEqual({ kind: "canceled", archivedAt: "stamp" });
    await Promise.all([restoreDone, undoDone]);
    await expect(restoreDone).resolves.toEqual({ failedAgentCount: 1 });

    expect(restoreCalls).toBe(0);
    expect(order).toEqual(["archive stopped", "undo:stamp"]);
  });

  test("restore queued behind a running archive waits without aborting it when no undo arrives", async () => {
    const operations = new WorkspaceArchiveOperations();
    const archive = parkedArchive(["agent-a"]);
    const order: string[] = [];

    const archiveDone = operations.archive("ws", async (signal) => {
      const result = await archive.run(signal);
      order.push("archived");
      return result;
    });
    await archive.started;

    const restoreDone = operations.restore("ws", async () => {
      order.push("restored");
    });
    expect(archive.aborted).toBe(false);

    archive.release();
    await expect(archiveDone).resolves.toMatchObject({ kind: "archived" });
    await restoreDone;
    expect(order).toEqual(["archived", "restored"]);
  });

  test("undo after restore has already started joins the running restore", async () => {
    const operations = new WorkspaceArchiveOperations();
    await operations.archive("ws", async () => archived(["agent-a"]));

    const restoreGate = deferred();
    let restoreCalls = 0;
    let undoCalls = 0;
    const restoreDone = operations.restore("ws", async () => {
      restoreCalls += 1;
      await restoreGate.promise;
    });
    // Flush microtask so restore has moved past any settled archive check.
    await Promise.resolve();

    const undoDone = operations.undo("ws", async () => {
      undoCalls += 1;
    });
    restoreGate.resolve();
    await Promise.all([restoreDone, undoDone]);

    expect(restoreCalls).toBe(1);
    expect(undoCalls).toBe(0);
  });

  test("withCheckout serializes operations on the same checkout path while allowing independent checkouts in parallel", async () => {
    const operations = new WorkspaceArchiveOperations();
    const firstGate = deferred();
    const firstStarted = deferred();
    const order: string[] = [];

    const first = operations.withCheckout("/tmp/paseo-checkout-a", async () => {
      order.push("a1-start");
      firstStarted.resolve();
      await firstGate.promise;
      order.push("a1-end");
      return "first";
    });
    await firstStarted.promise;

    const second = operations.withCheckout("/tmp/paseo-checkout-a/", async () => {
      order.push("a2");
      return "second";
    });
    const other = operations.withCheckout("/tmp/paseo-checkout-b", async () => {
      order.push("b");
      return "other";
    });

    await expect(other).resolves.toBe("other");
    expect(order).toEqual(["a1-start", "b"]);

    firstGate.resolve();
    await expect(first).resolves.toBe("first");
    await expect(second).resolves.toBe("second");
    expect(order).toEqual(["a1-start", "b", "a1-end", "a2"]);
  });

  test("withBacking serializes overlapping ancestor and descendant paths without blocking siblings", async () => {
    const operations = new WorkspaceArchiveOperations();
    const childGate = deferred();
    const childStarted = deferred();
    const order: string[] = [];

    const child = operations.withBacking("/tmp/workspaces/wks_1/app", async () => {
      order.push("child-start");
      childStarted.resolve();
      await childGate.promise;
      order.push("child-end");
    });
    await childStarted.promise;

    const parent = operations.withBacking("/tmp/workspaces/wks_1", async () => {
      order.push("parent");
    });
    const siblingPrefix = operations.withBacking("/tmp/workspaces/wks_10", async () => {
      order.push("sibling-prefix");
    });

    await siblingPrefix;
    expect(order).toEqual(["child-start", "sibling-prefix"]);

    childGate.resolve();
    await Promise.all([child, parent]);
    expect(order).toEqual(["child-start", "sibling-prefix", "child-end", "parent"]);
  });

  test("waitForPendingRecovery waits for active undo/restore and reports queued recovery without blocking on an in-flight archive", async () => {
    const operations = new WorkspaceArchiveOperations();
    expect(await operations.waitForPendingRecovery("ws")).toBe("none");

    const restoreGate = deferred();
    const undo = operations.undo("ws", async () => {
      await restoreGate.promise;
    });

    let waitedResult: string | null = null;
    const waiting = operations.waitForPendingRecovery("ws").then((waited) => {
      waitedResult = waited;
      return waited;
    });

    await Promise.resolve();
    await Promise.resolve();
    expect(waitedResult).toBeNull();

    restoreGate.resolve();
    await undo;
    expect(await waiting).toBe("settled");
    expect(await operations.waitForPendingRecovery("ws")).toBe("none");

    // When Undo is queued behind an in-flight archive, waitForPendingRecovery returns "queued"
    // immediately instead of deadlocking on the prior archive.
    const archiveGate = deferred();
    const runningArchive = operations.archive("ws", async () => {
      await archiveGate.promise;
      return archived([]);
    });
    const queuedUndo = operations.undo("ws", async () => undefined);

    expect(await operations.waitForPendingRecovery("ws")).toBe("queued");

    archiveGate.resolve();
    await Promise.all([runningArchive, queuedUndo]);
    expect(await operations.waitForPendingRecovery("ws")).toBe("none");
  });
});
