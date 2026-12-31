import { describe, expect, it } from "vitest";
import { PluginExecutionApprovals } from "./store";
import type { PluginExecutionApprovalStorage } from "./storage";

class MemoryStorage implements PluginExecutionApprovalStorage {
  readonly values = new Map<string, string>();
  writes = 0;

  async getItem(key: string): Promise<string | null> {
    return this.values.get(key) ?? null;
  }

  async setItem(key: string, value: string): Promise<void> {
    this.writes += 1;
    this.values.set(key, value);
  }

  async removeItem(key: string): Promise<void> {
    this.values.delete(key);
  }
}

/** The hash of the code a plugin ships, for cases where the code never changes. */
function codeOf(id: string): string {
  return `${id}-code`;
}

function codes(...ids: string[]) {
  return ids.map((id) => ({ id, clientBundleHash: codeOf(id) }));
}

/** Whether the plugin's unchanged code may run. */
function runs(approvals: PluginExecutionApprovals, serverId: string, pluginId: string): boolean {
  return approvals.admitCode(serverId, pluginId, codeOf(pluginId)) === "approved";
}

describe("PluginExecutionApprovals", () => {
  it("fails closed before storage hydrates and loads persisted decisions once hydrated", async () => {
    const storage = new MemoryStorage();
    const first = new PluginExecutionApprovals(storage);
    await first.load();
    first.reconcileHostPlugins("host-a", codes("alpha", "beta"));
    first.answer(first.getQueueState().current!.id, "approved");
    first.answer(first.getQueueState().current!.id, "declined");
    await first.flushPersistence();

    const reloaded = new PluginExecutionApprovals(storage);
    expect(reloaded.isHydrated()).toBe(false);
    expect(runs(reloaded, "host-a", "alpha")).toBe(false);

    await reloaded.load();
    expect(reloaded.isHydrated()).toBe(true);
    expect(runs(reloaded, "host-a", "alpha")).toBe(true);
    expect(reloaded.getDecision("host-a", "alpha")).toBe("approved");
    expect(reloaded.getDecision("host-a", "beta")).toBe("declined");
    expect(reloaded.getDecision("host-b", "alpha")).toBeNull();

    // Reconciling already-decided plugins does not enqueue any prompts.
    reloaded.reconcileHostPlugins("host-a", codes("alpha", "beta"));
    expect(reloaded.getQueueState().current).toBeNull();
  });

  it("queues stacked plugins sequentially, tracks batch progress, and ignores stale request IDs", async () => {
    const storage = new MemoryStorage();
    const approvals = new PluginExecutionApprovals(storage);
    await approvals.load();

    approvals.reconcileHostPlugins("host-a", codes("alpha", "beta", "gamma"));
    const firstState = approvals.getQueueState();
    expect(firstState.current).toMatchObject({ serverId: "host-a", pluginId: "alpha" });
    expect(firstState.step).toBe(1);
    expect(firstState.totalInBatch).toBe(3);
    expect(firstState.pendingCount).toBe(3);
    // Stable snapshot reference when nothing changed.
    expect(approvals.getQueueState()).toBe(firstState);

    const firstId = firstState.current!.id;
    // Duplicate reconciliation does not duplicate queued items.
    approvals.reconcileHostPlugins("host-a", codes("alpha", "beta", "gamma"));
    expect(approvals.getQueueState().pendingCount).toBe(3);

    // Answer the first item.
    approvals.answer(firstId, "approved");
    const secondState = approvals.getQueueState();
    expect(secondState.current).toMatchObject({ serverId: "host-a", pluginId: "beta" });
    expect(secondState.step).toBe(2);
    expect(secondState.totalInBatch).toBe(3);
    expect(runs(approvals, "host-a", "alpha")).toBe(true);
    expect(runs(approvals, "host-a", "beta")).toBe(false);

    // Re-answering the stale first request ID must NOT answer beta!
    approvals.answer(firstId, "approved");
    expect(approvals.getQueueState().current?.pluginId).toBe("beta");
    expect(approvals.getDecision("host-a", "beta")).toBeNull();

    // Decline beta, then approve gamma.
    approvals.answer(secondState.current!.id, "declined");
    expect(approvals.getDecision("host-a", "beta")).toBe("declined");
    expect(approvals.getQueueState()).toMatchObject({
      current: { serverId: "host-a", pluginId: "gamma" },
      step: 3,
      totalInBatch: 3,
      pendingCount: 1,
    });

    approvals.answer(approvals.getQueueState().current!.id, "approved");
    expect(approvals.getQueueState()).toEqual({
      current: null,
      step: 0,
      totalInBatch: 0,
      pendingCount: 0,
    });
  });

  it("asks per host when hosts send different code for the same plugin", async () => {
    const storage = new MemoryStorage();
    const approvals = new PluginExecutionApprovals(storage);
    await approvals.load();

    approvals.reconcileHostPlugins("host-a", codes("shared-plugin"));
    approvals.reconcileHostPlugins("host-b", [
      { id: "shared-plugin", clientBundleHash: "other-code" },
    ]);

    expect(approvals.getQueueState()).toMatchObject({
      current: { serverId: "host-a", pluginId: "shared-plugin" },
      step: 1,
      totalInBatch: 2,
    });

    approvals.answer(approvals.getQueueState().current!.id, "approved");
    expect(runs(approvals, "host-a", "shared-plugin")).toBe(true);
    expect(approvals.admitCode("host-b", "shared-plugin", "other-code")).toBe("unreviewed");
    expect(approvals.getQueueState()).toMatchObject({
      current: { serverId: "host-b", pluginId: "shared-plugin" },
      step: 2,
      totalInBatch: 2,
    });
  });

  it("settles queued prompts for the same code on other hosts with one approval", async () => {
    const storage = new MemoryStorage();
    const approvals = new PluginExecutionApprovals(storage);
    await approvals.load();

    approvals.reconcileHostPlugins("host-a", codes("shared-plugin"));
    approvals.reconcileHostPlugins("host-b", codes("shared-plugin", "beta"));
    approvals.answer(approvals.getQueueState().current!.id, "approved");

    expect(runs(approvals, "host-b", "shared-plugin")).toBe(true);
    expect(approvals.getQueueState()).toMatchObject({
      current: { serverId: "host-b", pluginId: "beta" },
      step: 2,
      totalInBatch: 2,
    });
  });

  it("still asks on other hosts after a plugin is declined on one", async () => {
    const storage = new MemoryStorage();
    const approvals = new PluginExecutionApprovals(storage);
    await approvals.load();

    approvals.reconcileHostPlugins("host-a", codes("shared-plugin"));
    approvals.reconcileHostPlugins("host-b", codes("shared-plugin"));
    approvals.answer(approvals.getQueueState().current!.id, "declined");

    expect(approvals.getQueueState()).toMatchObject({
      current: { serverId: "host-b", pluginId: "shared-plugin" },
      pendingCount: 1,
    });
  });

  it("dismisses the active queue by declining remaining prompts cleanly", async () => {
    const storage = new MemoryStorage();
    const approvals = new PluginExecutionApprovals(storage);
    await approvals.load();

    approvals.reconcileHostPlugins("host-a", codes("alpha", "beta", "gamma"));
    approvals.answer(approvals.getQueueState().current!.id, "approved");
    approvals.dismissQueue();

    expect(approvals.getQueueState()).toEqual({
      current: null,
      step: 0,
      totalInBatch: 0,
      pendingCount: 0,
    });
    expect(approvals.getDecision("host-a", "alpha")).toBe("approved");
    expect(approvals.getDecision("host-a", "beta")).toBe("declined");
    expect(approvals.getDecision("host-a", "gamma")).toBe("declined");
  });

  it("prunes stale queued prompts when plugins disappear or a host disconnects", async () => {
    const storage = new MemoryStorage();
    const approvals = new PluginExecutionApprovals(storage);
    await approvals.load();

    approvals.reconcileHostPlugins("host-a", codes("alpha", "beta"));
    approvals.reconcileHostPlugins("host-b", codes("gamma"));
    expect(approvals.getQueueState().totalInBatch).toBe(3);

    // beta removed from host-a while alpha is showing.
    approvals.reconcileHostPlugins("host-a", codes("alpha"));
    expect(approvals.getQueueState()).toMatchObject({
      current: { serverId: "host-a", pluginId: "alpha" },
      step: 1,
      totalInBatch: 2,
      pendingCount: 2,
    });

    // host-a disconnects: its pending prompts are dropped, host-b's stays.
    approvals.clearHostPending("host-a");
    expect(approvals.getQueueState()).toMatchObject({
      current: { serverId: "host-b", pluginId: "gamma" },
      step: 1,
      totalInBatch: 1,
      pendingCount: 1,
    });
  });

  it("clears persisted decisions and pending prompts on host trust reset or plugin removal", async () => {
    const storage = new MemoryStorage();
    const approvals = new PluginExecutionApprovals(storage);
    await approvals.load();

    approvals.setDecision("host-a", "alpha", "approved");
    approvals.setDecision("host-a", "beta", "declined");
    approvals.setDecision("host-b", "alpha", "approved");
    approvals.reconcileHostPlugins("host-a", codes("gamma"));

    approvals.clearPlugin("host-a", "beta");
    expect(approvals.getDecision("host-a", "beta")).toBeNull();
    expect(approvals.getDecision("host-a", "alpha")).toBe("approved");

    approvals.clearHost("host-a");
    expect(approvals.getDecision("host-a", "alpha")).toBeNull();
    expect(approvals.getQueueState().current).toBeNull();
    expect(approvals.getDecision("host-b", "alpha")).toBe("approved");

    await approvals.flushPersistence();
    const reloaded = new PluginExecutionApprovals(storage);
    await reloaded.load();
    expect(reloaded.getDecision("host-a", "alpha")).toBeNull();
    expect(reloaded.getDecision("host-b", "alpha")).toBe("approved");
  });

  it("fails closed and clears corrupt persisted data", async () => {
    const storage = new MemoryStorage();
    storage.values.set("@paseo:plugin-execution-approvals", "{not valid json");
    const approvals = new PluginExecutionApprovals(storage);
    await approvals.load();

    expect(approvals.isHydrated()).toBe(true);
    expect(runs(approvals, "host-a", "alpha")).toBe(false);
    expect(storage.values.has("@paseo:plugin-execution-approvals")).toBe(false);
  });

  it("preserves mutations made while storage hydration is still in flight", async () => {
    const deferred = Promise.withResolvers<string | null>();
    const storage: PluginExecutionApprovalStorage = {
      getItem: () => deferred.promise,
      setItem: async () => undefined,
      removeItem: async () => undefined,
    };
    const approvals = new PluginExecutionApprovals(storage);
    const loading = approvals.load();

    approvals.setDecision("host-a", "alpha", "declined");
    approvals.clearHost("host-b");

    deferred.resolve(
      JSON.stringify({
        "host-a": { alpha: "approved", gamma: "approved" },
        "host-b": { beta: "approved" },
      }),
    );
    await loading;

    expect(approvals.getDecision("host-a", "alpha")).toBe("declined");
    expect(approvals.getDecision("host-a", "gamma")).toBe("approved");
    expect(approvals.getDecision("host-b", "beta")).toBeNull();
  });

  it("prunes uninstalled plugins while keeping disabled plugins that remain listed", async () => {
    const storage = new MemoryStorage();
    const approvals = new PluginExecutionApprovals(storage);
    await approvals.load();

    approvals.setDecision("host-a", "alpha", "approved");
    approvals.setDecision("host-a", "disabled-plugin", "declined");
    approvals.setDecision("host-b", "alpha", "approved");

    expect(approvals.getDecidedPluginIds("host-a").sort()).toEqual(["alpha", "disabled-plugin"]);

    // alpha was uninstalled; disabled-plugin is still listed on the host.
    approvals.pruneHostPlugins("host-a", ["disabled-plugin"]);

    expect(approvals.getDecision("host-a", "alpha")).toBeNull();
    expect(approvals.getDecision("host-a", "disabled-plugin")).toBe("declined");
    expect(approvals.getDecision("host-b", "alpha")).toBe("approved");

    await approvals.flushPersistence();
    const reloaded = new PluginExecutionApprovals(storage);
    await reloaded.load();
    expect(reloaded.getDecision("host-a", "alpha")).toBeNull();
    expect(reloaded.getDecision("host-a", "disabled-plugin")).toBe("declined");
  });

  it("supports bypassing approval prompts, dismisses pending prompts without declining them, and restores enforcement when turned off", async () => {
    const storage = new MemoryStorage();
    const approvals = new PluginExecutionApprovals(storage);
    expect(approvals.getBypassState()).toBeNull();
    expect(approvals.isBypassEnabled()).toBe(false);

    await approvals.load();
    expect(approvals.getBypassState()).toBe(false);
    expect(approvals.isBypassEnabled()).toBe(false);

    approvals.setDecision("host-a", "approved-plugin", "approved");
    approvals.setDecision("host-a", "declined-plugin", "declined");
    approvals.reconcileHostPlugins(
      "host-a",
      codes("approved-plugin", "declined-plugin", "pending-plugin"),
    );
    expect(approvals.getQueueState().current?.pluginId).toBe("pending-plugin");

    // Enabling bypass dismisses the pending queue cleanly without marking pending plugins declined.
    approvals.setBypassEnabled(true);
    expect(approvals.getBypassState()).toBe(true);
    expect(approvals.isBypassEnabled()).toBe(true);
    expect(approvals.getQueueState().current).toBeNull();
    expect(approvals.getDecision("host-a", "pending-plugin")).toBeNull();
    expect(approvals.getDecision("host-a", "declined-plugin")).toBe("declined");
    expect(approvals.getEffectiveDecision("host-a", "declined-plugin")).toBeNull();
    expect(approvals.getEffectiveDecision("host-a", "approved-plugin")).toBeNull();
    expect(runs(approvals, "host-a", "approved-plugin")).toBe(true);
    expect(runs(approvals, "host-a", "declined-plugin")).toBe(true);
    expect(runs(approvals, "host-a", "pending-plugin")).toBe(true);

    // Reconciling new unreviewed plugins while bypass is on does not enqueue prompts.
    approvals.reconcileHostPlugins(
      "host-a",
      codes("approved-plugin", "pending-plugin", "new-plugin"),
    );
    expect(approvals.getQueueState().current).toBeNull();

    // Bypass persists across reloads and fails closed until storage hydrates.
    await approvals.flushPersistence();
    const reloaded = new PluginExecutionApprovals(storage);
    expect(reloaded.getBypassState()).toBeNull();
    expect(runs(reloaded, "host-a", "pending-plugin")).toBe(false);

    await reloaded.load();
    expect(reloaded.getBypassState()).toBe(true);
    expect(reloaded.isBypassEnabled()).toBe(true);
    expect(runs(reloaded, "host-a", "pending-plugin")).toBe(true);
    expect(runs(reloaded, "host-a", "declined-plugin")).toBe(true);

    // Turning bypass off restores per-host, per-plugin enforcement and preserves saved decisions.
    reloaded.setBypassEnabled(false);
    expect(reloaded.getBypassState()).toBe(false);
    expect(reloaded.getEffectiveDecision("host-a", "approved-plugin")).toBe("approved");
    expect(reloaded.getEffectiveDecision("host-a", "declined-plugin")).toBe("declined");
    expect(runs(reloaded, "host-a", "approved-plugin")).toBe(true);
    expect(runs(reloaded, "host-a", "declined-plugin")).toBe(false);
    expect(runs(reloaded, "host-a", "pending-plugin")).toBe(false);
    reloaded.reconcileHostPlugins(
      "host-a",
      codes("approved-plugin", "declined-plugin", "pending-plugin"),
    );
    expect(reloaded.getQueueState().current?.pluginId).toBe("pending-plugin");

    await reloaded.flushPersistence();
    const reloadedOff = new PluginExecutionApprovals(storage);
    await reloadedOff.load();
    expect(reloadedOff.isBypassEnabled()).toBe(false);
    expect(runs(reloadedOff, "host-a", "approved-plugin")).toBe(true);
    expect(runs(reloadedOff, "host-a", "pending-plugin")).toBe(false);
  });

  it("fails closed on corrupt bypass storage and preserves pre-hydration bypass edits", async () => {
    const storage = new MemoryStorage();
    storage.values.set(
      "@paseo:plugin-execution-approvals",
      JSON.stringify({ "host-a": { alpha: "approved" } }),
    );
    storage.values.set("@paseo:plugin-execution-approval-bypass", "{bad json");

    const approvals = new PluginExecutionApprovals(storage);
    await approvals.load();
    expect(approvals.isBypassEnabled()).toBe(false);
    expect(runs(approvals, "host-a", "alpha")).toBe(true);
    expect(storage.values.has("@paseo:plugin-execution-approval-bypass")).toBe(false);

    // Pre-hydration toggle wins over older stored value.
    const deferred = Promise.withResolvers<string | null>();
    const asyncStorage: PluginExecutionApprovalStorage = {
      getItem: async (key) =>
        key === "@paseo:plugin-execution-approval-bypass" ? deferred.promise : null,
      setItem: async () => undefined,
      removeItem: async () => undefined,
    };
    const racing = new PluginExecutionApprovals(asyncStorage);
    const loading = racing.load();
    racing.setBypassEnabled(true);
    expect(racing.getBypassState()).toBe(true);
    expect(runs(racing, "host-a", "beta")).toBe(true);

    deferred.resolve(JSON.stringify(false));
    await loading;
    expect(racing.isBypassEnabled()).toBe(true);
    expect(runs(racing, "host-a", "beta")).toBe(true);
  });

  it("rolls back turning bypass on and surfaces errors when bypass persistence fails", async () => {
    let failSet = true;
    let failRemove = true;
    const values = new Map<string, string>();
    const flakyStorage: PluginExecutionApprovalStorage = {
      getItem: async (key) => values.get(key) ?? null,
      setItem: async (key, value) => {
        if (failSet) throw new Error("disk full");
        values.set(key, value);
      },
      removeItem: async (key) => {
        if (failRemove) throw new Error("io error");
        values.delete(key);
      },
    };
    const approvals = new PluginExecutionApprovals(flakyStorage);
    await approvals.load();

    // Turning ON rolls back to fail-closed when persistence fails.
    await expect(approvals.setBypassEnabled(true)).rejects.toThrow("disk full");
    expect(approvals.isBypassEnabled()).toBe(false);
    expect(runs(approvals, "host-a", "alpha")).toBe(false);

    // Turning ON succeeds once storage recovers.
    failSet = false;
    await expect(approvals.setBypassEnabled(true)).resolves.toBeUndefined();
    expect(approvals.isBypassEnabled()).toBe(true);
    expect(values.get("@paseo:plugin-execution-approval-bypass")).toBe("true");

    // Turning OFF enforces fail-closed in memory even when removeItem fails, and surfaces the error for retry.
    await expect(approvals.setBypassEnabled(false)).rejects.toThrow("io error");
    expect(approvals.isBypassEnabled()).toBe(false);
    expect(approvals.isBypassDisableUnsaved()).toBe(true);
    expect(runs(approvals, "host-a", "alpha")).toBe(false);

    // Retrying OFF succeeds and clears persisted bypass once storage recovers.
    failRemove = false;
    await expect(approvals.setBypassEnabled(false)).resolves.toBeUndefined();
    expect(approvals.isBypassDisableUnsaved()).toBe(false);
    expect(values.has("@paseo:plugin-execution-approval-bypass")).toBe(false);
  });
});

const APPROVALS_KEY = "@paseo:plugin-execution-approvals";

async function loadApprovals(storage: MemoryStorage): Promise<PluginExecutionApprovals> {
  const approvals = new PluginExecutionApprovals(storage);
  await approvals.load();
  return approvals;
}

/** A device whose storage already holds `saved`. */
function storageWith(saved: unknown): MemoryStorage {
  const storage = new MemoryStorage();
  storage.values.set(APPROVALS_KEY, JSON.stringify(saved));
  return storage;
}

async function savedBy(approvals: PluginExecutionApprovals, storage: MemoryStorage) {
  await approvals.flushPersistence();
  return JSON.parse(storage.values.get(APPROVALS_KEY) ?? "null") as unknown;
}

/** Loads a device that allowed `alpha` with the code `hash-1` on `host-a`. */
async function loadApprovedAlpha() {
  const storage = storageWith({ "host-a": { alpha: boundTo("hash-1") } });
  return { approvals: await loadApprovals(storage), storage };
}

function boundTo(clientBundleHash: string) {
  return { decision: "approved", clientBundleHash };
}

function code(id: string, clientBundleHash: string) {
  return { id, clientBundleHash };
}

describe("PluginExecutionApprovals bound to plugin code", () => {
  it("loads approvals saved without a code hash with every decision intact", async () => {
    const saved = {
      "host-a": { alpha: "approved", beta: "declined" },
      "host-b": { alpha: "declined" },
    };
    const storage = storageWith(saved);
    const approvals = await loadApprovals(storage);

    expect(approvals.getDecision("host-a", "alpha")).toBe("approved");
    expect(approvals.getDecision("host-a", "beta")).toBe("declined");
    expect(approvals.getDecision("host-b", "alpha")).toBe("declined");
    expect(await savedBy(approvals, storage)).toEqual(saved);
    expect(storage.writes).toBe(0);
  });

  it("saves an approval bound to the code asked about and reloads it", async () => {
    const storage = new MemoryStorage();
    const approvals = await loadApprovals(storage);

    approvals.reconcileHostPlugins("host-a", [code("alpha", "hash-1")]);
    approvals.answer(approvals.getQueueState().current!.id, "approved");

    expect(await savedBy(approvals, storage)).toEqual({ "host-a": { alpha: boundTo("hash-1") } });
    const reloaded = await loadApprovals(storage);
    expect(reloaded.getDecision("host-a", "alpha")).toBe("approved");
    expect(reloaded.getDecidedPluginIds("host-a")).toEqual(["alpha"]);
    expect(reloaded.admitCode("host-a", "alpha", "hash-1")).toBe("approved");
    expect(reloaded.admitCode("host-a", "alpha", "hash-2")).toBe("changed");
    expect(await savedBy(reloaded, storage)).toEqual({ "host-a": { alpha: boundTo("hash-1") } });
  });

  it("answers whether the code about to run is unreviewed, blocked, approved or changed", async () => {
    const approvals = await loadApprovals(
      storageWith({ "host-a": { blocked: "declined", allowed: boundTo("hash-1") } }),
    );

    expect(approvals.admitCode("host-a", "new", "hash-1")).toBe("unreviewed");
    expect(approvals.admitCode("host-a", "blocked", "hash-1")).toBe("declined");
    expect(approvals.admitCode("host-a", "allowed", "hash-1")).toBe("approved");
    expect(approvals.admitCode("host-a", "allowed", "hash-2")).toBe("changed");
  });

  it("binds an approval with no recorded code to the first code admitted", async () => {
    const storage = storageWith({ "host-a": { alpha: "approved" } });
    const approvals = await loadApprovals(storage);

    expect(approvals.admitCode("host-a", "alpha", "hash-1")).toBe("approved");
    expect(approvals.admitCode("host-a", "alpha", "hash-2")).toBe("changed");
    expect(await savedBy(approvals, storage)).toEqual({ "host-a": { alpha: boundTo("hash-1") } });
  });

  it("binds an approval with no recorded code when the host's plugins are reconciled", async () => {
    const storage = storageWith({ "host-a": { alpha: "approved" } });
    const approvals = await loadApprovals(storage);

    approvals.reconcileHostPlugins("host-a", [code("alpha", "hash-1")]);

    expect(approvals.getQueueState().current).toBeNull();
    expect(await savedBy(approvals, storage)).toEqual({ "host-a": { alpha: boundTo("hash-1") } });
  });

  it("keeps a blocked plugin blocked when its code changes", async () => {
    const storage = new MemoryStorage();
    const approvals = await loadApprovals(storage);
    approvals.reconcileHostPlugins("host-a", [code("alpha", "hash-1")]);
    approvals.answer(approvals.getQueueState().current!.id, "declined");

    approvals.reconcileHostPlugins("host-a", [code("alpha", "hash-2")]);

    expect(approvals.getQueueState().current).toBeNull();
    expect(approvals.admitCode("host-a", "alpha", "hash-2")).toBe("declined");
    expect(await savedBy(approvals, storage)).toEqual({ "host-a": { alpha: "declined" } });
  });

  it("asks about changed code and blocks the plugin if that prompt is dismissed", async () => {
    const storage = storageWith({ "host-a": { alpha: boundTo("hash-1") } });
    const approvals = await loadApprovals(storage);

    approvals.reconcileHostPlugins("host-a", [code("alpha", "hash-2"), code("beta", "hash-3")]);

    expect(approvals.getQueueState()).toMatchObject({
      current: { pluginId: "alpha", clientBundleHash: "hash-2", reason: "changed" },
      totalInBatch: 2,
    });
    approvals.dismissQueue();
    expect(await savedBy(approvals, storage)).toEqual({
      "host-a": { alpha: "declined", beta: "declined" },
    });
  });

  it("queues which code is being asked about and whether it is a first run", async () => {
    const approvals = await loadApprovals(storageWith({ "host-a": { beta: boundTo("hash-1") } }));

    approvals.reconcileHostPlugins("host-a", [code("alpha", "hash-a"), code("beta", "hash-2")]);

    expect(approvals.getQueueState().current).toMatchObject({
      pluginId: "alpha",
      clientBundleHash: "hash-a",
      reason: "first_run",
    });
    approvals.answer(approvals.getQueueState().current!.id, "approved");
    expect(approvals.getQueueState().current).toMatchObject({
      pluginId: "beta",
      clientBundleHash: "hash-2",
      reason: "changed",
    });
  });

  it("does not let an answer for replaced code approve the newer code", async () => {
    const storage = new MemoryStorage();
    const approvals = await loadApprovals(storage);
    approvals.reconcileHostPlugins("host-a", [code("alpha", "hash-1"), code("beta", "hash-b")]);
    const shown = approvals.getQueueState().current!;

    approvals.reconcileHostPlugins("host-a", [code("alpha", "hash-2"), code("beta", "hash-b")]);

    const replaced = approvals.getQueueState();
    expect(replaced).toMatchObject({
      current: { pluginId: "alpha", clientBundleHash: "hash-2", reason: "first_run" },
      step: 1,
      totalInBatch: 2,
    });
    approvals.answer(shown.id, "approved");
    expect(approvals.getQueueState()).toBe(replaced);
    expect(approvals.getDecision("host-a", "alpha")).toBeNull();

    approvals.answer(replaced.current!.id, "approved");
    expect(await savedBy(approvals, storage)).toEqual({ "host-a": { alpha: boundTo("hash-2") } });
  });

  it("drops the prompt when the host returns to the approved code", async () => {
    const approvals = await loadApprovals(storageWith({ "host-a": { alpha: boundTo("hash-1") } }));
    approvals.reconcileHostPlugins("host-a", [code("alpha", "hash-2")]);
    expect(approvals.getQueueState().current?.reason).toBe("changed");

    approvals.reconcileHostPlugins("host-a", [code("alpha", "hash-1")]);

    expect(approvals.getQueueState().current).toBeNull();
  });

  it.each([
    ["a blocked plugin", "declined"],
    ["an approval bound to earlier code", boundTo("hash-1")],
  ])("records an approval with no code when allowing %s from settings", async (_name, saved) => {
    const storage = storageWith({ "host-a": { alpha: saved } });
    const approvals = await loadApprovals(storage);

    approvals.setDecision("host-a", "alpha", "approved");

    expect(await savedBy(approvals, storage)).toEqual({ "host-a": { alpha: "approved" } });
    const reloaded = await loadApprovals(storage);
    expect(reloaded.admitCode("host-a", "alpha", "hash-2")).toBe("approved");
    expect(reloaded.admitCode("host-a", "alpha", "hash-3")).toBe("changed");
  });

  it("neither binds nor prompts while prompts are bypassed on this device", async () => {
    const saved = { "host-a": { alpha: "approved", beta: boundTo("hash-1") } };
    const storage = storageWith(saved);
    const approvals = await loadApprovals(storage);
    await approvals.setBypassEnabled(true);

    expect(approvals.admitCode("host-a", "alpha", "hash-2")).toBe("approved");
    expect(approvals.admitCode("host-a", "beta", "hash-2")).toBe("approved");
    expect(approvals.admitCode("host-a", "gamma", "hash-2")).toBe("approved");
    approvals.reconcileHostPlugins("host-a", [code("beta", "hash-2"), code("gamma", "hash-2")]);

    expect(approvals.getQueueState().current).toBeNull();
    expect(await savedBy(approvals, storage)).toEqual(saved);
  });

  it("fails closed before storage loads and keeps edits made meanwhile", async () => {
    const storage = storageWith({
      "host-a": { alpha: boundTo("hash-1"), beta: boundTo("hash-1") },
    });
    const approvals = new PluginExecutionApprovals(storage);
    const loading = approvals.load();

    expect(approvals.admitCode("host-a", "beta", "hash-1")).toBe("unreviewed");
    approvals.setDecision("host-a", "alpha", "approved");
    expect(approvals.admitCode("host-a", "alpha", "hash-2")).toBe("approved");
    await loading;

    expect(await savedBy(approvals, storage)).toEqual({
      "host-a": { alpha: boundTo("hash-2"), beta: boundTo("hash-1") },
    });
  });

  it("forgets bound approvals when a plugin or host is cleared or a plugin is pruned", async () => {
    const storage = storageWith({
      "host-a": { alpha: boundTo("hash-1"), beta: boundTo("hash-1"), gamma: boundTo("hash-1") },
      "host-b": { alpha: boundTo("hash-1") },
    });
    const approvals = await loadApprovals(storage);

    approvals.clearPlugin("host-a", "alpha");
    expect(await savedBy(approvals, storage)).toEqual({
      "host-a": { beta: boundTo("hash-1"), gamma: boundTo("hash-1") },
      "host-b": { alpha: boundTo("hash-1") },
    });
    approvals.pruneHostPlugins("host-a", ["gamma"]);
    expect(await savedBy(approvals, storage)).toEqual({
      "host-a": { gamma: boundTo("hash-1") },
      "host-b": { alpha: boundTo("hash-1") },
    });

    approvals.clearHost("host-a");
    expect(await savedBy(approvals, storage)).toEqual({
      "host-b": { alpha: boundTo("hash-1") },
    });
  });

  it("runs approved code on another host without asking and keeps it when the first host goes", async () => {
    const { approvals, storage } = await loadApprovedAlpha();

    approvals.reconcileHostPlugins("host-b", [{ id: "alpha", clientBundleHash: "hash-1" }]);
    expect(approvals.getQueueState().current).toBeNull();
    approvals.clearHost("host-a");
    expect(approvals.admitCode("host-b", "alpha", "hash-1")).toBe("approved");
    expect(await savedBy(approvals, storage)).toEqual({ "host-b": { alpha: boundTo("hash-1") } });
  });

  it("covers an update on every host once the new code is approved on one", async () => {
    const { approvals } = await loadApprovedAlpha();
    expect(approvals.admitCode("host-b", "alpha", "hash-1")).toBe("approved");

    approvals.reconcileHostPlugins("host-a", [{ id: "alpha", clientBundleHash: "hash-2" }]);
    expect(approvals.admitCode("host-b", "alpha", "hash-2")).toBe("changed");
    approvals.answer(approvals.getQueueState().current!.id, "approved");
    expect(approvals.admitCode("host-b", "alpha", "hash-2")).toBe("approved");
  });

  it("never carries an approval to a blocked plugin, other code or another plugin's ID", async () => {
    const { approvals } = await loadApprovedAlpha();
    approvals.setDecision("host-b", "alpha", "declined");

    expect(approvals.admitCode("host-b", "alpha", "hash-1")).toBe("declined");
    expect(approvals.admitCode("host-c", "alpha", "hash-2")).toBe("unreviewed");
    expect(approvals.admitCode("host-c", "beta", "hash-1")).toBe("unreviewed");
  });

  it("does not carry an approval that has no recorded code", async () => {
    const approvals = await loadApprovals(storageWith({ "host-a": { alpha: "approved" } }));

    expect(approvals.admitCode("host-b", "alpha", "hash-1")).toBe("unreviewed");
  });

  it("does not carry an approval before saved blocks have loaded", async () => {
    const approvals = new PluginExecutionApprovals(
      storageWith({ "host-b": { alpha: "declined" } }),
    );
    approvals.setDecision("host-a", "alpha", "approved");
    expect(approvals.admitCode("host-a", "alpha", "hash-1")).toBe("approved");
    expect(approvals.admitCode("host-b", "alpha", "hash-1")).toBe("unreviewed");
    await approvals.load();
    expect(approvals.admitCode("host-b", "alpha", "hash-1")).toBe("declined");
  });
});
