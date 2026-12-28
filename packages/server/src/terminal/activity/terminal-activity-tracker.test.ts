import { describe, expect, it, vi } from "vitest";
import { TerminalActivityTracker } from "./terminal-activity-tracker.js";
import type { TerminalActivitySnapshot } from "./terminal-activity-tracker.js";

describe("TerminalActivityTracker — initial state", () => {
  it("starts as unknown", () => {
    const tracker = new TerminalActivityTracker();

    expect(tracker.getSnapshot().state).toBeNull();
  });
});

describe("TerminalActivityTracker — set", () => {
  it("updates the snapshot state", () => {
    const tracker = new TerminalActivityTracker();

    tracker.set("working");

    expect(tracker.getSnapshot().state).toBe("working");
  });

  it("marks a working to idle transition as finished attention", () => {
    const tracker = new TerminalActivityTracker();

    tracker.set("working");
    tracker.set("idle");

    expect(tracker.getSnapshot()).toMatchObject({
      state: "idle",
      attentionReason: "finished",
    });
  });

  it("keeps finished attention across repeated idle reports", () => {
    const tracker = new TerminalActivityTracker();

    tracker.set("working");
    tracker.set("idle");
    tracker.set("idle");

    expect(tracker.getSnapshot()).toMatchObject({
      state: "idle",
      attentionReason: "finished",
    });
  });
});

describe("TerminalActivityTracker — clearAttention", () => {
  it("moves attention back to idle", () => {
    const tracker = new TerminalActivityTracker();

    tracker.set("attention");

    expect(tracker.clearAttention()).toBe(true);
    expect(tracker.getSnapshot()).toMatchObject({ state: "idle", attentionReason: null });
  });

  it("leaves non-attention states unchanged", () => {
    const tracker = new TerminalActivityTracker();

    tracker.set("working");

    expect(tracker.clearAttention()).toBe(false);
    expect(tracker.getSnapshot().state).toBe("working");
  });
});

describe("TerminalActivityTracker — onChange listener", () => {
  it("fires when state changes", () => {
    const tracker = new TerminalActivityTracker();
    const changes: TerminalActivitySnapshot[] = [];
    tracker.onChange((snap) => changes.push(snap));

    tracker.set("working");

    expect(changes).toHaveLength(1);
    expect(changes[0].state).toBe("working");
  });

  it("does not fire when state stays the same", () => {
    const tracker = new TerminalActivityTracker();
    const changes: TerminalActivitySnapshot[] = [];
    tracker.onChange((snap) => changes.push(snap));

    tracker.clear();

    expect(changes).toHaveLength(0);
  });

  it("fires when state clears to unknown", () => {
    const tracker = new TerminalActivityTracker();
    const changes: TerminalActivitySnapshot[] = [];
    tracker.onChange((snap) => changes.push(snap));

    tracker.set("working");
    tracker.clear();

    expect(changes.map((change) => change.state)).toEqual(["working", null]);
  });

  it("listener can be unsubscribed", () => {
    const tracker = new TerminalActivityTracker();
    const changes: TerminalActivitySnapshot[] = [];
    const off = tracker.onChange((snap) => changes.push(snap));

    tracker.set("working");
    expect(changes).toHaveLength(1);

    off();
    tracker.set("idle");

    expect(changes).toHaveLength(1);
  });

  it("delivers the previous snapshot alongside each transition", () => {
    const tracker = new TerminalActivityTracker();
    const transitions: Array<{
      snapshot: TerminalActivitySnapshot;
      previous: TerminalActivitySnapshot;
    }> = [];
    tracker.onChange((snapshot, previous) => transitions.push({ snapshot, previous }));

    tracker.set("working");
    tracker.set("idle");

    expect(transitions).toHaveLength(2);
    expect(transitions[0].previous.state).toBeNull();
    expect(transitions[0].snapshot.state).toBe("working");
    expect(transitions[1].previous).toEqual(transitions[0].snapshot);
    expect(transitions[1].snapshot).toMatchObject({
      state: "idle",
      attentionReason: "finished",
    });
  });
});

describe("TerminalActivityTracker — dispose", () => {
  it("removes listeners", () => {
    const tracker = new TerminalActivityTracker();
    const listener = vi.fn();
    tracker.onChange(listener);

    tracker.dispose();
    tracker.set("working");

    expect(listener).not.toHaveBeenCalled();
  });
});

describe("TerminalActivityTracker — OSC 7501 program status", () => {
  function record(state: "idle" | "working" | "done" | "blocked" | "error" | "clear", id = "") {
    return { state, id };
  }

  function snapshotState(tracker: TerminalActivityTracker) {
    const { state, attentionReason } = tracker.getSnapshot();
    return { state, attentionReason };
  }

  it("maps working, done, error, blocked, and main clear", () => {
    const tracker = new TerminalActivityTracker();

    tracker.applyProgramStatus(record("working"));
    expect(snapshotState(tracker)).toEqual({ state: "working", attentionReason: null });

    tracker.applyProgramStatus(record("done"));
    expect(snapshotState(tracker)).toEqual({ state: "idle", attentionReason: "finished" });

    tracker.applyProgramStatus(record("working"));
    tracker.applyProgramStatus(record("error"));
    expect(snapshotState(tracker)).toEqual({ state: "idle", attentionReason: "finished" });

    tracker.applyProgramStatus(record("blocked"));
    expect(snapshotState(tracker)).toEqual({ state: "idle", attentionReason: "needs_input" });

    tracker.applyProgramStatus(record("clear"));
    expect(snapshotState(tracker)).toEqual({ state: null, attentionReason: null });
  });

  it("marks working -> idle as finished unless interrupted by Ctrl-C/Esc", () => {
    const tracker = new TerminalActivityTracker();

    tracker.applyProgramStatus(record("working"));
    tracker.applyProgramStatus(record("idle"));
    expect(snapshotState(tracker)).toEqual({ state: "idle", attentionReason: "finished" });

    tracker.applyProgramStatus(record("working"));
    tracker.interrupt();
    expect(snapshotState(tracker)).toEqual({ state: null, attentionReason: null });

    // A child working event while interrupted must not bounce the main program back to working.
    tracker.applyProgramStatus(record("working", "agents/1"));
    expect(snapshotState(tracker)).toEqual({ state: null, attentionReason: null });

    tracker.applyProgramStatus(record("idle"));
    expect(snapshotState(tracker)).toEqual({ state: "idle", attentionReason: null });
  });

  it("preserves unseen finished attention across done -> idle", () => {
    const tracker = new TerminalActivityTracker();

    tracker.applyProgramStatus(record("working"));
    tracker.applyProgramStatus(record("done"));
    tracker.applyProgramStatus(record("idle"));

    expect(snapshotState(tracker)).toEqual({ state: "idle", attentionReason: "finished" });
  });

  it("does not re-raise finished on duplicate done or error after clearAttention", () => {
    const tracker = new TerminalActivityTracker();

    tracker.applyProgramStatus(record("working"));
    tracker.applyProgramStatus(record("done"));
    expect(tracker.clearAttention()).toBe(true);
    expect(snapshotState(tracker)).toEqual({ state: "idle", attentionReason: null });

    tracker.applyProgramStatus(record("done"));
    expect(snapshotState(tracker)).toEqual({ state: "idle", attentionReason: null });

    // A child blocked/clear cycle also must not re-raise the dismissed done.
    tracker.applyProgramStatus(record("blocked", "agents/1"));
    expect(snapshotState(tracker)).toEqual({ state: "idle", attentionReason: "needs_input" });
    tracker.applyProgramStatus(record("clear", "agents/1"));
    expect(snapshotState(tracker)).toEqual({ state: "idle", attentionReason: null });

    // A new turn raising done again must notify.
    tracker.applyProgramStatus(record("working"));
    tracker.applyProgramStatus(record("done"));
    expect(snapshotState(tracker)).toEqual({ state: "idle", attentionReason: "finished" });

    tracker.applyProgramStatus(record("error"));
    expect(tracker.clearAttention()).toBe(true);
    tracker.applyProgramStatus(record("error"));
    expect(snapshotState(tracker)).toEqual({ state: "idle", attentionReason: null });
  });

  it("prioritizes any blocked child record and aggregates subtree clears", () => {
    const tracker = new TerminalActivityTracker();

    tracker.applyProgramStatus(record("working", "agents/1"));
    expect(snapshotState(tracker)).toEqual({ state: "working", attentionReason: null });

    tracker.applyProgramStatus(record("working"));
    tracker.applyProgramStatus(record("blocked", "agents/1/shell"));
    expect(snapshotState(tracker)).toEqual({ state: "idle", attentionReason: "needs_input" });

    // Clearing a parent prefix removes descendants under <id>/.
    tracker.applyProgramStatus(record("clear", "agents/1"));
    expect(snapshotState(tracker)).toEqual({ state: "working", attentionReason: null });

    // Main clear wipes all child records too.
    tracker.applyProgramStatus(record("working", "agents/2"));
    tracker.applyProgramStatus(record("clear"));
    expect(snapshotState(tracker)).toEqual({ state: null, attentionReason: null });
  });

  it("keeps no status when only non-working, non-blocked child records remain", () => {
    const tracker = new TerminalActivityTracker();

    tracker.applyProgramStatus(record("working", "agents/1"));
    expect(snapshotState(tracker)).toEqual({ state: "working", attentionReason: null });

    tracker.applyProgramStatus(record("done", "agents/1"));
    expect(snapshotState(tracker)).toEqual({ state: null, attentionReason: null });
  });

  it("clears an interrupted working state without leaking stale main status", () => {
    const tracker = new TerminalActivityTracker();

    tracker.applyProgramStatus(record("working"));
    tracker.interrupt();
    expect(snapshotState(tracker)).toEqual({ state: null, attentionReason: null });

    tracker.clear();

    // A child update before any new main report must not revive the old main working state.
    tracker.applyProgramStatus(record("idle", "agents/1"));
    expect(snapshotState(tracker)).toEqual({ state: null, attentionReason: null });

    // A fresh working -> idle cycle after clear must mark finished again.
    tracker.applyProgramStatus(record("working"));
    tracker.applyProgramStatus(record("idle"));
    expect(snapshotState(tracker)).toEqual({ state: "idle", attentionReason: "finished" });
  });

  it("clears blocked children alongside main state on tracker.clear()", () => {
    const tracker = new TerminalActivityTracker();

    tracker.applyProgramStatus(record("working"));
    tracker.applyProgramStatus(record("blocked", "agents/1"));
    expect(snapshotState(tracker)).toEqual({ state: "idle", attentionReason: "needs_input" });

    tracker.clear();
    expect(snapshotState(tracker)).toEqual({ state: null, attentionReason: null });

    tracker.applyProgramStatus(record("idle", "agents/2"));
    expect(snapshotState(tracker)).toEqual({ state: null, attentionReason: null });
  });

  it("drops inactive child records without clearing descendants and bounds active children", () => {
    const tracker = new TerminalActivityTracker();

    tracker.applyProgramStatus(record("blocked", "agents/1/shell"));
    tracker.applyProgramStatus(record("working", "agents/1"));
    tracker.applyProgramStatus(record("done", "agents/1"));
    expect(snapshotState(tracker)).toEqual({ state: "idle", attentionReason: "needs_input" });

    tracker.applyProgramStatus(record("clear", "agents/1"));
    expect(snapshotState(tracker)).toEqual({ state: null, attentionReason: null });

    // Cycling through many distinct completed child IDs must leave status clean.
    for (let i = 0; i < 1000; i += 1) {
      tracker.applyProgramStatus(record("working", `job/${i}`));
      tracker.applyProgramStatus(record("done", `job/${i}`));
    }
    expect(snapshotState(tracker)).toEqual({ state: null, attentionReason: null });

    // More than 256 simultaneously active children remain bounded (evicting oldest active).
    for (let i = 0; i < 257; i += 1) {
      tracker.applyProgramStatus(record("blocked", `stuck/${i}`));
    }
    expect(snapshotState(tracker)).toEqual({ state: "idle", attentionReason: "needs_input" });
    tracker.applyProgramStatus(record("clear", "stuck/0"));
    expect(snapshotState(tracker)).toEqual({ state: "idle", attentionReason: "needs_input" });
    for (let i = 1; i < 257; i += 1) {
      tracker.applyProgramStatus(record("clear", `stuck/${i}`));
    }
    expect(snapshotState(tracker)).toEqual({ state: null, attentionReason: null });
  });
});
