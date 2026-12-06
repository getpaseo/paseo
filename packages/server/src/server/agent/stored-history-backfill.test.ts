import { describe, expect, it } from "vitest";
import { createTestLogger } from "../../test-utils/test-logger.js";
import { StoredHistoryBackfill } from "./stored-history-backfill.js";

function deferredImports() {
  const started: string[] = [];
  const settle = new Map<
    string,
    { resolve(result?: "imported" | "present" | "none"): void; reject(error: Error): void }
  >();
  return {
    started,
    importStoredHistory(agentId: string) {
      started.push(agentId);
      return new Promise<"imported" | "present" | "none">((resolve, reject) =>
        settle.set(agentId, { resolve: (result = "imported") => resolve(result), reject }),
      );
    },
    finish(agentId: string, result: "imported" | "present" | "none" = "imported") {
      settle.get(agentId)!.resolve(result);
    },
    fail(agentId: string, message: string) {
      settle.get(agentId)!.reject(new Error(message));
    },
  };
}

async function flush() {
  for (let index = 0; index < 5; index++) await Promise.resolve();
}

describe("StoredHistoryBackfill", () => {
  it("imports in the requested order, a bounded number at a time", async () => {
    const imports = deferredImports();
    const backfill = new StoredHistoryBackfill({
      importStoredHistory: imports.importStoredHistory,
      logger: createTestLogger(),
      concurrency: 2,
    });
    backfill.request(["newest", "middle", "oldest"]);
    expect(imports.started).toEqual(["newest", "middle"]);
    expect(backfill.status()).toEqual({ pending: 3, failed: 0 });

    imports.finish("newest");
    await flush();
    expect(imports.started).toEqual(["newest", "middle", "oldest"]);
    expect(backfill.isPending("newest")).toBe(false);
    expect(backfill.isPending("oldest")).toBe(true);
  });

  it("attempts an agent once: queued, running, and failed agents are not queued again", async () => {
    const imports = deferredImports();
    const settled: number[] = [];
    const backfill = new StoredHistoryBackfill({
      importStoredHistory: imports.importStoredHistory,
      logger: createTestLogger(),
      concurrency: 1,
    });
    backfill.subscribe(() => settled.push(backfill.status().pending));
    backfill.request(["gone", "kept"]);
    backfill.request(["gone", "kept"]);
    imports.fail("gone", "Provider 'retired' is not available");
    await flush();
    expect(backfill.failure("gone")).toBe("Provider 'retired' is not available");
    backfill.request(["gone"]);
    imports.finish("kept");
    await flush();
    expect(imports.started).toEqual(["gone", "kept"]);
    expect(settled).toEqual([1, 0]);
    expect(backfill.status()).toEqual({ pending: 0, failed: 1 });
  });

  it("never queues again an agent that had no provider session to read", async () => {
    const imports = deferredImports();
    const backfill = new StoredHistoryBackfill({
      importStoredHistory: imports.importStoredHistory,
      logger: createTestLogger(),
      concurrency: 1,
    });
    backfill.request(["draft"]);
    imports.finish("draft", "none");
    await flush();
    // Every later search asks again for agents without stored history.
    backfill.request(["draft"]);
    backfill.request(["draft"]);
    expect(imports.started).toEqual(["draft"]);
    expect(backfill.isPending("draft")).toBe(false);
    expect(backfill.failure("draft")).toBeNull();
    expect(backfill.status()).toEqual({ pending: 0, failed: 0 });
  });

  it("starts nothing new once stopped", async () => {
    const imports = deferredImports();
    const backfill = new StoredHistoryBackfill({
      importStoredHistory: imports.importStoredHistory,
      logger: createTestLogger(),
      concurrency: 1,
    });
    backfill.request(["first", "second"]);
    backfill.stop();
    imports.finish("first");
    await flush();
    backfill.request(["third"]);
    expect(imports.started).toEqual(["first"]);
    expect(backfill.status()).toEqual({ pending: 0, failed: 0 });
  });
});
