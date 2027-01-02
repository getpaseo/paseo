import { describe, expect, it } from "vitest";
import type { SwitcherCandidate, SwitcherWorkspaceCandidate } from "./candidates";
import {
  createWorkspaceSwitcherSession,
  WORKSPACE_SWITCHER_HOLD_DELAY_MS,
  type SwitcherTimerScheduler,
} from "./session";

function idOf(candidate: SwitcherCandidate): string {
  return candidate.kind === "workspace" ? candidate.workspaceId : candidate.screenId;
}

class FakeScheduler implements SwitcherTimerScheduler {
  private nextId = 1;
  private tasks = new Map<number, { runAt: number; callback: () => void }>();
  private now = 0;

  setTimeout(callback: () => void, delayMs: number): number {
    const id = this.nextId++;
    this.tasks.set(id, { runAt: this.now + delayMs, callback });
    return id;
  }

  clearTimeout(id: number): void {
    this.tasks.delete(id);
  }

  advanceBy(ms: number): void {
    const target = this.now + ms;
    while (true) {
      let nextEntry: [number, { runAt: number; callback: () => void }] | null = null;
      for (const entry of this.tasks.entries()) {
        if (entry[1].runAt <= target && (!nextEntry || entry[1].runAt < nextEntry[1].runAt)) {
          nextEntry = entry;
        }
      }
      if (!nextEntry) break;
      const [id, task] = nextEntry;
      this.tasks.delete(id);
      this.now = task.runAt;
      task.callback();
    }
    this.now = target;
  }

  pendingCount(): number {
    return this.tasks.size;
  }
}

function item(id: string): SwitcherWorkspaceCandidate {
  return {
    kind: "workspace",
    serverId: "host-a",
    workspaceId: id,
    workspaceKey: `host-a:${id}`,
    name: `Workspace ${id}`,
    title: `Workspace ${id}`,
    project: { viewKey: "proj-1", name: "paseo", id: "proj-1", repoRoot: "/repo" },
    currentBranch: `feat/${id}`,
    prHint: null,
    changeRequestNumber: null,
    activityAt: new Date("2026-12-05T00:00:00Z"),
    background: false,
    archivingAt: null,
  };
}

describe("workspace switcher session", () => {
  it("commits previous workspace on fast tap-release before hold delay with zero HUD paint", () => {
    const scheduler = new FakeScheduler();
    const committed: string[] = [];
    const phases: string[] = [];
    const session = createWorkspaceSwitcherSession({
      scheduler,
      onCommit: (target) => committed.push(idOf(target)),
    });
    session.subscribe(() => phases.push(session.getSnapshot().phase));

    const items = [item("a"), item("b"), item("c")];
    const started = session.triggerCycle({
      delta: 1,
      releaseModifier: "Control",
      current: { serverId: "host-a", workspaceId: "a" },
      getItems: () => items,
    });

    expect(started).toBe(true);
    expect(session.getSnapshot().phase).toBe("pending");
    expect(session.getSnapshot().selectedIndex).toBe(1);

    scheduler.advanceBy(WORKSPACE_SWITCHER_HOLD_DELAY_MS - 30);
    expect(session.getSnapshot().phase).toBe("pending");

    session.handleKeyUp({
      key: "Control",
      code: "ControlLeft",
      ctrlKey: false,
      altKey: false,
      metaKey: false,
      shiftKey: false,
    });

    expect(committed).toEqual(["b"]);
    expect(phases).not.toContain("visible");
    expect(session.getSnapshot().phase).toBe("idle");
    expect(scheduler.pendingCount()).toBe(0);
  });

  it("reveals HUD after hold delay, cycles without committing, and commits on modifier release", () => {
    const scheduler = new FakeScheduler();
    const committed: string[] = [];
    const session = createWorkspaceSwitcherSession({
      scheduler,
      onCommit: (target) => committed.push(idOf(target)),
    });

    const items = [item("a"), item("b"), item("c"), item("d")];
    session.triggerCycle({
      delta: 1,
      releaseModifier: "Control",
      current: { serverId: "host-a", workspaceId: "a" },
      getItems: () => items,
    });

    scheduler.advanceBy(WORKSPACE_SWITCHER_HOLD_DELAY_MS);
    expect(session.getSnapshot().phase).toBe("visible");
    expect(session.getSnapshot().selectedIndex).toBe(1);
    expect(committed).toEqual([]);

    // Releasing Tab while Control is still held keeps the HUD open.
    session.handleKeyUp({
      key: "Tab",
      code: "Tab",
      ctrlKey: true,
      altKey: false,
      metaKey: false,
      shiftKey: false,
    });
    expect(session.getSnapshot().phase).toBe("visible");

    session.step(1);
    expect(session.getSnapshot().selectedIndex).toBe(2);
    session.step(1);
    expect(session.getSnapshot().selectedIndex).toBe(3);
    session.step(1);
    expect(session.getSnapshot().selectedIndex).toBe(0);
    session.step(-1);
    expect(session.getSnapshot().selectedIndex).toBe(3);
    expect(committed).toEqual([]);

    session.handleKeyUp({
      key: "Control",
      code: "ControlLeft",
      ctrlKey: false,
      altKey: false,
      metaKey: false,
      shiftKey: false,
    });

    expect(committed).toEqual(["d"]);
    expect(session.getSnapshot().phase).toBe("idle");
  });

  it("reveals HUD immediately on a second rapid step before the hold delay elapses", () => {
    const scheduler = new FakeScheduler();
    const session = createWorkspaceSwitcherSession({
      scheduler,
      onCommit: () => {},
    });

    const items = [item("a"), item("b"), item("c")];
    session.triggerCycle({
      delta: 1,
      releaseModifier: "Control",
      current: { serverId: "host-a", workspaceId: "a" },
      getItems: () => items,
    });

    scheduler.advanceBy(30);
    session.triggerCycle({
      delta: 1,
      releaseModifier: "Control",
      current: { serverId: "host-a", workspaceId: "a" },
      getItems: () => [item("c"), item("a"), item("b")], // Must NOT overwrite frozen snapshot
    });

    const snapshot = session.getSnapshot();
    expect(snapshot.phase).toBe("visible");
    expect(snapshot.selectedIndex).toBe(2);
    expect(snapshot.items.map((entry) => idOf(entry))).toEqual(["a", "b", "c"]);
    expect(scheduler.pendingCount()).toBe(0);
  });

  it("handles backward initial trigger and ignores Shift keyup while primary modifier stays held", () => {
    const scheduler = new FakeScheduler();
    const committed: string[] = [];
    const session = createWorkspaceSwitcherSession({
      scheduler,
      onCommit: (target) => committed.push(idOf(target)),
    });

    session.triggerCycle({
      delta: -1,
      releaseModifier: "Alt",
      current: { serverId: "host-a", workspaceId: "a" },
      getItems: () => [item("a"), item("b"), item("c")],
    });
    scheduler.advanceBy(WORKSPACE_SWITCHER_HOLD_DELAY_MS);
    expect(session.getSnapshot().selectedIndex).toBe(2);

    // Releasing Shift while Alt is still down must not commit.
    session.handleKeyUp({
      key: "Shift",
      code: "ShiftLeft",
      ctrlKey: false,
      altKey: true,
      metaKey: false,
      shiftKey: false,
    });
    expect(session.getSnapshot().phase).toBe("visible");
    expect(committed).toEqual([]);

    session.handleKeyUp({
      key: "Alt",
      code: "AltLeft",
      ctrlKey: false,
      altKey: false,
      metaKey: false,
      shiftKey: false,
    });
    expect(committed).toEqual(["c"]);
  });

  it("commits when Chromium delivers Tab keyup with ctrlKey false after swallowing Control keyup", () => {
    const scheduler = new FakeScheduler();
    const committed: string[] = [];
    const session = createWorkspaceSwitcherSession({
      scheduler,
      onCommit: (target) => committed.push(idOf(target)),
    });

    session.triggerCycle({
      delta: 1,
      releaseModifier: "Control",
      current: { serverId: "host-a", workspaceId: "a" },
      getItems: () => [item("a"), item("b")],
    });

    session.handleKeyUp({
      key: "Tab",
      code: "Tab",
      ctrlKey: false,
      altKey: false,
      metaKey: false,
      shiftKey: false,
    });

    expect(committed).toEqual(["b"]);
    expect(session.getSnapshot().phase).toBe("idle");
  });

  it("supports direct 1-5 jump and ignores out-of-range indices", () => {
    const scheduler = new FakeScheduler();
    const committed: string[] = [];
    const session = createWorkspaceSwitcherSession({
      scheduler,
      onCommit: (target) => committed.push(idOf(target)),
    });

    session.triggerCycle({
      delta: 1,
      releaseModifier: "Control",
      current: { serverId: "host-a", workspaceId: "a" },
      getItems: () => [item("a"), item("b"), item("c")],
    });
    scheduler.advanceBy(WORKSPACE_SWITCHER_HOLD_DELAY_MS);

    expect(session.commitIndex(4)).toBe(false);
    expect(session.getSnapshot().phase).toBe("visible");

    expect(session.commitIndex(2)).toBe(true);
    expect(committed).toEqual(["c"]);
    expect(session.getSnapshot().phase).toBe("idle");
  });

  it("cancels cleanly on Escape or blur without committing", () => {
    const scheduler = new FakeScheduler();
    const committed: string[] = [];
    const session = createWorkspaceSwitcherSession({
      scheduler,
      onCommit: (target) => committed.push(idOf(target)),
    });

    session.triggerCycle({
      delta: 1,
      releaseModifier: "Control",
      current: { serverId: "host-a", workspaceId: "a" },
      getItems: () => [item("a"), item("b")],
    });
    session.cancel();
    scheduler.advanceBy(WORKSPACE_SWITCHER_HOLD_DELAY_MS * 2);
    expect(session.getSnapshot().phase).toBe("idle");
    expect(committed).toEqual([]);

    session.triggerCycle({
      delta: 1,
      releaseModifier: "Control",
      current: { serverId: "host-a", workspaceId: "a" },
      getItems: () => [item("a"), item("b")],
    });
    scheduler.advanceBy(WORKSPACE_SWITCHER_HOLD_DELAY_MS);
    session.handleBlur();
    expect(session.getSnapshot().phase).toBe("idle");
    expect(committed).toEqual([]);
  });

  it("opens sticky mode immediately without committing on modifier release", () => {
    const scheduler = new FakeScheduler();
    const committed: string[] = [];
    const session = createWorkspaceSwitcherSession({
      scheduler,
      onCommit: (target) => committed.push(idOf(target)),
    });

    session.openSticky({
      current: { serverId: "host-a", workspaceId: "a" },
      getItems: () => [item("a"), item("b")],
    });

    expect(session.getSnapshot().phase).toBe("visible");
    expect(session.getSnapshot().mode).toBe("sticky");
    expect(session.getSnapshot().selectedIndex).toBe(1);

    session.handleKeyUp({
      key: "Control",
      code: "ControlLeft",
      ctrlKey: false,
      altKey: false,
      metaKey: false,
      shiftKey: false,
    });
    expect(session.getSnapshot().phase).toBe("visible");
    expect(committed).toEqual([]);

    session.commitSelected();
    expect(committed).toEqual(["b"]);
    expect(session.getSnapshot().phase).toBe("idle");
  });

  it("selects index 0 when triggered off a workspace route and ignores single-workspace hold cycle when already active", () => {
    const scheduler = new FakeScheduler();
    const committed: string[] = [];
    const session = createWorkspaceSwitcherSession({
      scheduler,
      onCommit: (target) => committed.push(idOf(target)),
    });

    expect(
      session.triggerCycle({
        delta: 1,
        releaseModifier: "Control",
        current: { serverId: "host-a", workspaceId: "a" },
        getItems: () => [item("a")],
      }),
    ).toBe(false);
    expect(session.getSnapshot().phase).toBe("idle");

    expect(
      session.triggerCycle({
        delta: 1,
        releaseModifier: "Control",
        current: null,
        getItems: () => [item("a")],
      }),
    ).toBe(true);
    expect(session.getSnapshot().selectedIndex).toBe(0);
    session.handleKeyUp({
      key: "Control",
      code: "ControlLeft",
      ctrlKey: false,
      altKey: false,
      metaKey: false,
      shiftKey: false,
    });
    expect(committed).toEqual(["a"]);
  });
});
