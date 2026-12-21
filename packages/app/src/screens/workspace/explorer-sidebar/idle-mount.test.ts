import { describe, expect, it } from "vitest";
import { createWorkspaceSwitch } from "@/mobile-panels/workspace-switch";
import { scheduleExplorerIdleMount } from "./idle-mount";

function createIdleQueue() {
  let nextId = 0;
  const pending = new Map<number, () => void>();
  let requestCount = 0;

  return {
    get requestCount() {
      return requestCount;
    },
    get pendingCount() {
      return pending.size;
    },
    requestIdle(callback: () => void): number {
      requestCount += 1;
      const id = ++nextId;
      pending.set(id, callback);
      return id;
    },
    cancelIdle(handle: number): void {
      pending.delete(handle);
    },
    flushOne(): boolean {
      const entry = pending.entries().next();
      if (entry.done) return false;
      const [id, callback] = entry.value;
      pending.delete(id);
      callback();
      return true;
    },
  };
}

function createSwitchHarness() {
  let revision = 0;
  let exists = true;
  let throwOnPrepare = false;
  const activityTransitions: boolean[] = [];
  const openingTransitions: number[] = [];

  const controller = createWorkspaceSwitch({
    present() {},
    prepare() {
      if (throwOnPrepare) throw new Error("prepare failed");
      return () => {};
    },
    exists: () => exists,
    navigate() {},
  });

  const stopActivity = controller.subscribeActivity(() => {
    activityTransitions.push(controller.getSnapshot() !== null);
  });
  const stopOpening = controller.subscribe(() => {
    openingTransitions.push(controller.getSnapshot()?.stage === "opening" ? 1 : 0);
  });

  return {
    controller,
    activityTransitions,
    openingTransitions,
    setExists(next: boolean) {
      exists = next;
    },
    setThrowOnPrepare(next: boolean) {
      throwOnPrepare = next;
    },
    begin(workspaceId: string) {
      return controller.begin({ serverId: "srv", workspaceId }, () => ++revision);
    },
    settle(rev: number) {
      controller.settle({ target: "agent", revision: rev });
    },
    dispose() {
      stopActivity();
      stopOpening();
    },
  };
}

describe("scheduleExplorerIdleMount", () => {
  it("mounts on the next idle callback when no workspace switch is active", () => {
    const idle = createIdleQueue();
    const harness = createSwitchHarness();
    let mounted = 0;

    const cancel = scheduleExplorerIdleMount({
      isSwitchActive: () => harness.controller.getSnapshot() !== null,
      subscribeSwitch: harness.controller.subscribeActivity,
      requestIdle: idle.requestIdle,
      cancelIdle: idle.cancelIdle,
      onReady: () => {
        mounted += 1;
      },
    });

    expect(idle.requestCount).toBe(1);
    expect(mounted).toBe(0);
    expect(idle.flushOne()).toBe(true);
    expect(mounted).toBe(1);

    cancel();
    harness.dispose();
  });

  it("defers without polling idle callbacks during a switch and mounts once it finishes", () => {
    const idle = createIdleQueue();
    const harness = createSwitchHarness();
    let mounted = 0;

    harness.begin("ws-b");
    const cancel = scheduleExplorerIdleMount({
      isSwitchActive: () => harness.controller.getSnapshot() !== null,
      subscribeSwitch: harness.controller.subscribeActivity,
      requestIdle: idle.requestIdle,
      cancelIdle: idle.cancelIdle,
      onReady: () => {
        mounted += 1;
      },
    });

    expect(idle.requestCount).toBe(0);
    expect(mounted).toBe(0);

    // Entering opening still keeps the Explorer deferred.
    harness.settle(1);
    expect(idle.requestCount).toBe(0);
    expect(mounted).toBe(0);

    // Once the destination is laid out and usable, the switch ends and idle mounting is scheduled.
    const destination = harness.controller.getOpeningDestination("srv", "ws-b")!;
    destination.laidOut();
    destination.present({ kind: "usable", view: "chat" });
    expect(harness.controller.getSnapshot()).toBeNull();
    expect(idle.requestCount).toBe(1);
    expect(mounted).toBe(0);

    expect(idle.flushOne()).toBe(true);
    expect(mounted).toBe(1);

    cancel();
    harness.dispose();
  });

  it("reschedules once a switch cancels during the closing stage", () => {
    const idle = createIdleQueue();
    const harness = createSwitchHarness();
    let mounted = 0;

    harness.begin("ws-b");
    const cancel = scheduleExplorerIdleMount({
      isSwitchActive: () => harness.controller.getSnapshot() !== null,
      subscribeSwitch: harness.controller.subscribeActivity,
      requestIdle: idle.requestIdle,
      cancelIdle: idle.cancelIdle,
      onReady: () => {
        mounted += 1;
      },
    });

    expect(idle.requestCount).toBe(0);
    harness.controller.cancel();
    expect(harness.openingTransitions).toEqual([]);
    expect(harness.activityTransitions).toEqual([true, false]);
    expect(idle.requestCount).toBe(1);
    expect(idle.flushOne()).toBe(true);
    expect(mounted).toBe(1);

    cancel();
    harness.dispose();
  });

  it("waits without polling when a switch starts after requestIdleCallback was queued", () => {
    const idle = createIdleQueue();
    const harness = createSwitchHarness();
    let mounted = 0;

    const cancel = scheduleExplorerIdleMount({
      isSwitchActive: () => harness.controller.getSnapshot() !== null,
      subscribeSwitch: harness.controller.subscribeActivity,
      requestIdle: idle.requestIdle,
      cancelIdle: idle.cancelIdle,
      onReady: () => {
        mounted += 1;
      },
    });

    expect(idle.requestCount).toBe(1);
    harness.begin("ws-b");

    // Firing the queued idle callback mid-switch must not mount or spin-requeue idle callbacks.
    expect(idle.flushOne()).toBe(true);
    expect(mounted).toBe(0);
    expect(idle.requestCount).toBe(1);
    expect(idle.pendingCount).toBe(0);

    harness.controller.cancel();
    expect(idle.requestCount).toBe(2);
    expect(idle.flushOne()).toBe(true);
    expect(mounted).toBe(1);

    cancel();
    harness.dispose();
  });

  it("cancels pending idle work and ignores later switch completions after cleanup", () => {
    const idle = createIdleQueue();
    const harness = createSwitchHarness();
    let mounted = 0;

    harness.begin("ws-b");
    const cancel = scheduleExplorerIdleMount({
      isSwitchActive: () => harness.controller.getSnapshot() !== null,
      subscribeSwitch: harness.controller.subscribeActivity,
      requestIdle: idle.requestIdle,
      cancelIdle: idle.cancelIdle,
      onReady: () => {
        mounted += 1;
      },
    });

    cancel();
    harness.controller.cancel();
    expect(idle.requestCount).toBe(0);
    expect(mounted).toBe(0);

    harness.dispose();
  });
});

describe("createWorkspaceSwitch subscribeActivity", () => {
  it("keeps closing transitions silent on opening subscribers and avoids idle flicker on replace", () => {
    const harness = createSwitchHarness();

    harness.begin("ws-a");
    expect(harness.activityTransitions).toEqual([true]);
    expect(harness.openingTransitions).toEqual([]);

    // Replacing an active switch stays active without emitting a false -> true flicker.
    harness.begin("ws-b");
    expect(harness.activityTransitions).toEqual([true]);
    expect(harness.openingTransitions).toEqual([]);

    // If prepare throws during replacement, subscribers are notified that the switch went idle.
    harness.setThrowOnPrepare(true);
    expect(() => harness.begin("ws-c")).toThrow("prepare failed");
    expect(harness.activityTransitions).toEqual([true, false]);

    harness.dispose();
  });
});
