import { EventEmitter } from "node:events";
import { describe, expect, it } from "vitest";
import {
  createOutputMuteCommandHandlers,
  createOutputMuteReconciler,
  createSystemOutputMuteReconciler,
  registerOutputMuteWindow,
} from "./index";

class FakeWebContents extends EventEmitter {
  constructor(public readonly id: number) {
    super();
  }
}

function createHost() {
  const calls: boolean[] = [];
  const warnings: string[] = [];
  // Backend completions, in the order they happened.
  const events: string[] = [];
  const host = {
    calls,
    warnings,
    events,
    fails: false,
    // Set to hold the next backend call open.
    gate: null as Promise<void> | null,
  };
  const reconciler = createOutputMuteReconciler({
    backend: {
      async setDesiredMuted(desiredMuted) {
        calls.push(desiredMuted);
        await host.gate;
        if (host.fails) {
          throw new Error("audio service unavailable");
        }
        events.push(desiredMuted ? "muted" : "unmuted");
      },
    },
    log: { info: () => {}, warn: (message) => warnings.push(message) },
  });
  return Object.assign(host, { reconciler });
}

function createGate() {
  let open!: () => void;
  const opened = new Promise<void>((resolve) => {
    open = resolve;
  });
  return { opened, open };
}

describe("createOutputMuteReconciler", () => {
  it("mutes while any window holds a lease", async () => {
    const { reconciler, calls } = createHost();
    await reconciler.syncWindowLeases(1, ["a"]);
    await reconciler.syncWindowLeases(2, ["a", "b"]);
    await reconciler.syncWindowLeases(1, []);
    await reconciler.syncWindowLeases(2, ["b"]);
    expect(calls).toEqual([true]);
    await reconciler.syncWindowLeases(2, []);
    expect(calls).toEqual([true, false]);
  });

  it("never touches the output for a lease released before its turn", async () => {
    const { reconciler, calls } = createHost();
    await Promise.all([
      reconciler.syncWindowLeases(1, ["a"]),
      reconciler.syncWindowLeases(1, []),
      reconciler.syncWindowLeases(2, []),
    ]);
    expect(calls).toEqual([]);
  });

  it("applies only the latest state after a slow call, one call at a time", async () => {
    const host = createHost();
    const gate = createGate();
    host.gate = gate.opened;
    const muted = host.reconciler.syncWindowLeases(1, ["a"]);
    await expect.poll(() => host.calls).toEqual([true]);

    const flapping = [
      host.reconciler.syncWindowLeases(1, []),
      host.reconciler.syncWindowLeases(1, ["b"]),
      host.reconciler.syncWindowLeases(1, []),
      host.reconciler.syncWindowLeases(1, ["c"]),
    ];
    expect(host.calls).toEqual([true]);
    gate.open();
    await Promise.all([muted, ...flapping]);
    expect(host.calls).toEqual([true]);

    await host.reconciler.syncWindowLeases(1, []);
    expect(host.calls).toEqual([true, false]);
  });

  it("restoreAll settles only once a mute already under way has been undone", async () => {
    const host = createHost();
    const gate = createGate();
    host.gate = gate.opened;
    const synced = [
      host.reconciler.syncWindowLeases(1, ["a"]),
      host.reconciler.syncWindowLeases(2, ["b"]),
    ];
    await expect.poll(() => host.calls).toEqual([true]);

    const restored = host.reconciler.restoreAll().then(() => host.events.push("restored"));
    gate.open();
    await restored;
    expect(host.events).toEqual(["muted", "unmuted", "restored"]);
    await Promise.all(synced);
  });

  it("leaves nothing behind when the output cannot be muted", async () => {
    const host = createHost();
    host.fails = true;
    await host.reconciler.syncWindowLeases(1, ["a"]);
    expect(host.calls).toEqual([true]);
    expect(host.warnings).toHaveLength(1);

    // Whether the failed mute took effect is unknown, so releasing still asks for unmuted.
    host.fails = false;
    await host.reconciler.syncWindowLeases(1, []);
    expect(host.calls).toEqual([true, false]);

    // The failed window is not still counted: the next one mutes and unmutes by itself.
    await host.reconciler.syncWindowLeases(2, ["b"]);
    await host.reconciler.syncWindowLeases(2, []);
    expect(host.calls).toEqual([true, false, true, false]);
    expect(host.warnings).toHaveLength(1);
  });

  it("asks again when leases change after a failed unmute", async () => {
    const host = createHost();
    await host.reconciler.syncWindowLeases(1, ["a"]);
    host.fails = true;
    await expect(host.reconciler.syncWindowLeases(1, [])).resolves.toBeUndefined();
    host.fails = false;
    await host.reconciler.restoreAll();
    expect(host.calls).toEqual([true, false, false]);
  });
});

describe("output mute windows", () => {
  it("drops a window's leases when its document ends, whichever way it ends", async () => {
    const { reconciler, calls } = createHost();
    const contents = new FakeWebContents(42);
    registerOutputMuteWindow(contents, reconciler);

    await reconciler.syncWindowLeases(42, ["a"]);
    contents.emit("did-start-navigation", {}, "https://example.com#hash", true, true);
    contents.emit("did-start-navigation", {}, "https://example.com/iframe", false, false);
    await reconciler.syncWindowLeases(7, []);
    expect(calls).toEqual([true]);

    const endings = [
      () => contents.emit("did-start-navigation", {}, "https://example.com/reload", false, true),
      () => contents.emit("render-process-gone", {}, { reason: "crashed" }),
      () => contents.emit("destroyed"),
    ];
    for (const end of endings) {
      calls.length = 0;
      await reconciler.syncWindowLeases(42, ["a"]);
      end();
      await reconciler.syncWindowLeases(7, []);
      expect(calls.at(-1)).toBe(false);
    }
  });

  it("identifies the window by the sender, not by anything the renderer claims", async () => {
    const { reconciler, calls } = createHost();
    const { sync_output_mute_leases: sync } = createOutputMuteCommandHandlers({ reconciler });

    await sync({ leaseIds: ["a"], windowId: 10 }, undefined);
    expect(calls).toEqual([]);
    await sync({ leaseIds: ["a"] }, { senderWebContentsId: 10 });
    await sync({ leaseIds: [], windowId: 10 }, { senderWebContentsId: 999 });
    expect(calls).toEqual([true]);
    await sync({ leaseIds: [] }, { senderWebContentsId: 10 });
    expect(calls).toEqual([true, false]);
  });

  it("rejects malformed lease lists", () => {
    const { reconciler, calls } = createHost();
    const { sync_output_mute_leases: sync } = createOutputMuteCommandHandlers({ reconciler });
    for (const args of [undefined, {}, { leaseIds: "a" }, { leaseIds: [1] }]) {
      expect(() => sync(args, { senderWebContentsId: 10 })).toThrow("leaseIds");
    }
    expect(calls).toEqual([]);
  });
});

describe("createSystemOutputMuteReconciler", () => {
  it("does nothing on platforms without a backend", async () => {
    const warnings: string[] = [];
    const reconciler = createSystemOutputMuteReconciler({
      platform: "win32",
      macOsHelperPath: "/nonexistent",
      log: { info: () => {}, warn: (message) => warnings.push(message) },
    });
    await reconciler.syncWindowLeases(1, ["a"]);
    await reconciler.restoreAll();
    expect(warnings).toEqual([]);
  });
});
