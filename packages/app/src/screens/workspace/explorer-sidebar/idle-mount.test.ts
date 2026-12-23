import { describe, expect, it } from "vitest";
import { createWorkspaceSwitch } from "@/mobile-panels/workspace-switch";
import { createManualAfterPaintScheduler } from "@/test/after-paint";
import { scheduleExplorerIdleMount } from "./idle-mount";

function createSchedulerFixture(options?: { startActive?: boolean }) {
  let nextId = 0;
  let mounted = 0;
  let requestCount = 0;
  const pending = new Map<number, () => void>();
  const afterPaint = createManualAfterPaintScheduler();
  const controller = createWorkspaceSwitch({
    setEpoch() {},
    prepare: () => () => {},
    navigate() {},
    afterPaint,
  });

  if (options?.startActive) {
    controller.begin({ serverId: "srv", workspaceId: "ws-b" }, () => {});
  }

  const cancel = scheduleExplorerIdleMount({
    isSwitchActive: controller.isActive,
    subscribeSwitch: controller.subscribeActivity,
    requestIdle(callback) {
      requestCount += 1;
      const id = ++nextId;
      pending.set(id, callback);
      return id;
    },
    cancelIdle(handle) {
      pending.delete(handle);
    },
    onReady() {
      mounted += 1;
    },
  });

  return {
    afterPaint,
    controller,
    cancel,
    get mounted() {
      return mounted;
    },
    get requestCount() {
      return requestCount;
    },
    get pendingCount() {
      return pending.size;
    },
    begin: () => controller.begin({ serverId: "srv", workspaceId: "ws-b" }, () => {}),
    flushOne() {
      const entry = pending.entries().next();
      if (entry.done) return false;
      const [id, callback] = entry.value;
      pending.delete(id);
      callback();
      return true;
    },
  };
}

describe("scheduleExplorerIdleMount", () => {
  it("mounts on the next idle callback when no workspace switch is active", () => {
    const f = createSchedulerFixture();

    expect(f.requestCount).toBe(1);
    expect(f.mounted).toBe(0);
    expect(f.flushOne()).toBe(true);
    expect(f.mounted).toBe(1);
    f.cancel();
  });

  it("defers without polling idle callbacks during a switch and mounts once it finishes", () => {
    const f = createSchedulerFixture({ startActive: true });

    expect(f.requestCount).toBe(0);
    expect(f.mounted).toBe(0);

    const destination = f.controller.getOpeningDestination("srv", "ws-b")!;
    destination.laidOut();
    destination.present({ kind: "fallthrough", view: "chat" });
    expect(f.requestCount).toBe(0);
    f.afterPaint.run();
    expect(f.requestCount).toBe(1);
    expect(f.flushOne()).toBe(true);
    expect(f.mounted).toBe(1);
    f.cancel();
  });

  it("reschedules once a switch cancels while opening", () => {
    const f = createSchedulerFixture({ startActive: true });

    expect(f.requestCount).toBe(0);
    f.controller.cancel();
    expect(f.requestCount).toBe(1);
    expect(f.flushOne()).toBe(true);
    expect(f.mounted).toBe(1);
    f.cancel();
  });

  it("waits without polling when a switch starts after requestIdleCallback was queued", () => {
    const f = createSchedulerFixture();

    expect(f.requestCount).toBe(1);
    f.begin();

    expect(f.flushOne()).toBe(true);
    expect(f.mounted).toBe(0);
    expect(f.requestCount).toBe(1);
    expect(f.pendingCount).toBe(0);

    f.controller.cancel();
    expect(f.requestCount).toBe(2);
    expect(f.flushOne()).toBe(true);
    expect(f.mounted).toBe(1);
    f.cancel();
  });

  it("cancels queued idle work before a switch and ignores completions after cleanup", () => {
    const queued = createSchedulerFixture();
    expect(queued.pendingCount).toBe(1);
    queued.cancel();
    expect(queued.pendingCount).toBe(0);
    expect(queued.flushOne()).toBe(false);
    expect(queued.mounted).toBe(0);

    const deferred = createSchedulerFixture({ startActive: true });
    deferred.cancel();
    deferred.controller.cancel();
    expect(deferred.requestCount).toBe(0);
    expect(deferred.pendingCount).toBe(0);
    expect(deferred.mounted).toBe(0);
  });
});
