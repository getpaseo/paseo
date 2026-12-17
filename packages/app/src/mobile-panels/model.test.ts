import { describe, expect, it } from "vitest";
import type { MobilePanelView } from "@/stores/panel-store";
import {
  canBeginMobilePanelGesture,
  createMobilePanelMotionState,
  getMobilePanelFrame,
  isMobilePanelActive,
  isMobilePanelGestureCurrent,
  transitionMobilePanel,
  type MobilePanelCommit,
  type MobilePanelEvent,
  type MobilePanelMotionState,
} from "./model";

class MobilePanelsScenario {
  private nextRevision = 0;
  private startedRevision = -1;
  private state: MobilePanelMotionState;
  readonly commits: MobilePanelCommit[] = [];
  readonly animations: MobilePanelView[] = [];

  constructor(target: MobilePanelView = "agent") {
    this.state = createMobilePanelMotionState({ target, revision: this.nextRevision });
  }

  command(target: MobilePanelView) {
    this.nextRevision += 1;
    this.dispatch({ type: "command", selection: { target, revision: this.nextRevision } });
    return this;
  }

  beginGesture(origin: MobilePanelView) {
    this.dispatch({ type: "gesture.begin", origin });
    this.startedRevision = this.state.gesture?.startedRevision ?? -1;
    return this;
  }

  finishGesture(target: MobilePanelView) {
    this.dispatch({
      type: "gesture.finish",
      startedRevision: this.startedRevision,
      success: true,
      target,
    });
    return this;
  }

  cancelGesture() {
    this.dispatch({
      type: "gesture.finish",
      startedRevision: this.startedRevision,
      success: false,
      target: this.state.target,
    });
    return this;
  }

  settleAt(position: number) {
    this.dispatch({ type: "position.changed", position });
    return this;
  }

  snapshot() {
    return {
      motionTarget: this.state.motionTarget,
      revision: this.state.revision,
      settledTarget: this.state.settledTarget,
      target: this.state.target,
    };
  }

  private dispatch(event: MobilePanelEvent) {
    const transition = transitionMobilePanel(this.state, event);
    this.state = transition.state;
    if (transition.commit) {
      this.commits.push(transition.commit);
    }
    if (transition.animationTarget) {
      this.animations.push(transition.animationTarget);
    }
  }
}

describe("mobile panel ownership", () => {
  it("publishes activity only after motion settles", () => {
    const initial = createMobilePanelMotionState({ target: "agent", revision: 0 });
    const dragging = transitionMobilePanel(initial, {
      type: "gesture.begin",
      origin: "agent",
    }).state;
    const released = transitionMobilePanel(dragging, {
      type: "gesture.finish",
      startedRevision: 0,
      success: true,
      target: "agent-list",
    }).state;
    const commandTransition = transitionMobilePanel(released, {
      type: "command",
      selection: { target: "agent-list", revision: 1 },
    });
    const commanded = commandTransition.state;

    expect(isMobilePanelActive(dragging, "agent-list")).toBe(false);
    expect(isMobilePanelActive(released, "agent-list")).toBe(false);
    expect(isMobilePanelActive(commanded, "agent-list")).toBe(false);
    expect(commandTransition.animationTarget).toBeUndefined();

    const settled = transitionMobilePanel(commanded, {
      type: "position.changed",
      position: -1,
    }).state;
    expect(isMobilePanelActive(settled, "agent-list")).toBe(true);
  });

  it("activates immediately when the command arrives after position settles", () => {
    const initial = createMobilePanelMotionState({ target: "agent", revision: 0 });
    const dragging = transitionMobilePanel(initial, {
      type: "gesture.begin",
      origin: "agent",
    }).state;
    const released = transitionMobilePanel(dragging, {
      type: "gesture.finish",
      startedRevision: 0,
      success: true,
      target: "agent-list",
    }).state;
    const reachedAnchor = transitionMobilePanel(released, {
      type: "position.changed",
      position: -1,
    }).state;

    expect(isMobilePanelActive(reachedAnchor, "agent-list")).toBe(false);

    const commanded = transitionMobilePanel(reachedAnchor, {
      type: "command",
      selection: { target: "agent-list", revision: 1 },
    });
    expect(commanded.animationTarget).toBeUndefined();

    const settled = transitionMobilePanel(commanded.state, {
      type: "position.changed",
      position: -1,
    }).state;
    expect(isMobilePanelActive(settled, "agent-list")).toBe(true);
  });

  it("does not change activity for a cancelled preview", () => {
    const initial = createMobilePanelMotionState({ target: "agent", revision: 0 });
    const dragging = transitionMobilePanel(initial, {
      type: "gesture.begin",
      origin: "agent",
    }).state;
    const cancelled = transitionMobilePanel(dragging, {
      type: "gesture.finish",
      startedRevision: 0,
      success: false,
      target: "agent-list",
    }).state;

    expect(isMobilePanelActive(dragging, "agent")).toBe(true);
    expect(isMobilePanelActive(cancelled, "agent")).toBe(true);
    expect(isMobilePanelActive(cancelled, "agent-list")).toBe(false);
  });

  it("keeps the visible panel active until its closing motion settles", () => {
    const initial = createMobilePanelMotionState({ target: "agent-list", revision: 0 });
    const closing = transitionMobilePanel(initial, {
      type: "command",
      selection: { target: "agent", revision: 1 },
    }).state;

    expect(isMobilePanelActive(closing, "agent-list")).toBe(true);

    const settled = transitionMobilePanel(closing, {
      type: "position.changed",
      position: 0,
    }).state;
    expect(isMobilePanelActive(settled, "agent-list")).toBe(false);
    expect(isMobilePanelActive(settled, "agent")).toBe(true);
  });

  it("follows programmatic commands through left, center, and right", () => {
    const panels = new MobilePanelsScenario();

    panels.command("agent-list").settleAt(-1);
    expect(panels.snapshot()).toEqual({
      target: "agent-list",
      motionTarget: "agent-list",
      settledTarget: "agent-list",
      revision: 1,
    });

    panels.command("agent").command("file-explorer").settleAt(1);
    expect(panels.snapshot()).toEqual({
      target: "file-explorer",
      motionTarget: "file-explorer",
      settledTarget: "file-explorer",
      revision: 3,
    });
  });

  it("turns a completed drag into one semantic commit", () => {
    const panels = new MobilePanelsScenario();

    panels.beginGesture("agent").finishGesture("agent-list");

    expect(panels.snapshot()).toEqual({
      target: "agent",
      motionTarget: "agent-list",
      settledTarget: "agent",
      revision: 0,
    });
    expect(panels.commits).toEqual([{ target: "agent-list", startedRevision: 0 }]);
  });

  it("returns a canceled drag to the latest canonical target", () => {
    const panels = new MobilePanelsScenario("agent-list");

    panels.beginGesture("agent-list").cancelGesture();

    expect(panels.snapshot()).toEqual({
      target: "agent-list",
      motionTarget: "agent-list",
      settledTarget: "agent-list",
      revision: 0,
    });
    expect(panels.commits).toEqual([]);
  });

  it("makes a command during a drag invalidate the stale gesture finish", () => {
    const panels = new MobilePanelsScenario();

    panels.beginGesture("agent").command("file-explorer").finishGesture("agent-list");

    expect(panels.snapshot()).toEqual({
      target: "file-explorer",
      motionTarget: "file-explorer",
      settledTarget: "agent",
      revision: 1,
    });
    expect(panels.commits).toEqual([]);
  });

  it("returns an interrupted drag to the anchor when the command keeps its target", () => {
    const panels = new MobilePanelsScenario();

    panels.beginGesture("agent").command("agent").finishGesture("agent-list");

    expect(panels.animations).toEqual(["agent"]);
    expect(panels.snapshot()).toEqual({
      target: "agent",
      motionTarget: "agent",
      settledTarget: "agent",
      revision: 1,
    });
    expect(panels.commits).toEqual([]);
  });

  it("lets the command for a completed drag adopt the drag's finishing motion", () => {
    const panels = new MobilePanelsScenario();

    panels.beginGesture("agent").finishGesture("agent-list").command("agent-list");

    expect(panels.animations).toEqual(["agent-list"]);
  });

  it("keeps the latest rapid command when position reaches a stale anchor", () => {
    const panels = new MobilePanelsScenario();

    panels.command("agent-list");
    panels.command("agent").command("file-explorer");
    panels.settleAt(-1);

    expect(panels.snapshot()).toEqual({
      target: "file-explorer",
      motionTarget: "file-explorer",
      settledTarget: "agent",
      revision: 3,
    });
  });

  it("keeps an activated drag current while blocking a second drag", () => {
    const initial = createMobilePanelMotionState({ target: "agent", revision: 7 });
    const active = transitionMobilePanel(initial, {
      type: "gesture.begin",
      origin: "agent",
    }).state;

    expect(isMobilePanelGestureCurrent(active, 7)).toBe(true);
    expect(canBeginMobilePanelGesture(active, "agent", 0)).toBe(false);
  });

  it("derives both transforms and both backdrops from one normalized position", () => {
    expect(getMobilePanelFrame(0.25, 400)).toEqual({
      leftBackdropOpacity: 0,
      leftTranslateX: -400,
      rightBackdropOpacity: 0.25,
      rightTranslateX: 300,
    });
    expect(getMobilePanelFrame(0.25, 800)).toEqual({
      leftBackdropOpacity: 0,
      leftTranslateX: -800,
      rightBackdropOpacity: 0.25,
      rightTranslateX: 600,
    });
  });
});

it("publishes a new settled revision when a mid-slide reversal returns to the same panel", () => {
  const initial = createMobilePanelMotionState({ target: "agent-list", revision: 1 });
  const closing = transitionMobilePanel(initial, {
    type: "command",
    selection: { target: "agent", revision: 2 },
  }).state;
  const reversing = transitionMobilePanel(closing, {
    type: "command",
    selection: { target: "agent-list", revision: 3 },
  });
  expect(reversing.animationTarget).toBe("agent-list");
  expect(reversing.state.settledRevision).toBe(1);

  const midSlide = transitionMobilePanel(reversing.state, {
    type: "position.changed",
    position: -0.5,
  });
  expect(midSlide.state).toBe(reversing.state);

  const settled = transitionMobilePanel(reversing.state, {
    type: "position.changed",
    position: -1,
  });
  expect(settled.state).toEqual({
    target: "agent-list",
    revision: 3,
    gesture: null,
    motionTarget: "agent-list",
    settledTarget: "agent-list",
    settledRevision: 3,
  });
});

it("snaps an immediate command to settled state without animating and allows subsequent gestures", () => {
  const initial = createMobilePanelMotionState({ target: "agent", revision: 1 });
  const snapped = transitionMobilePanel(initial, {
    type: "command",
    selection: { target: "agent-list", revision: 2, immediate: true },
  });

  expect(snapped.animationTarget).toBeUndefined();
  expect(snapped.snapTarget).toBe("agent-list");
  expect(snapped.state).toEqual({
    target: "agent-list",
    revision: 2,
    gesture: null,
    motionTarget: "agent-list",
    settledTarget: "agent-list",
    settledRevision: 2,
  });
  expect(canBeginMobilePanelGesture(snapped.state, "agent-list", -1)).toBe(true);
});

it("snaps an active mid-swipe gesture or in-flight overlay immediately on viewport change", () => {
  const initial = createMobilePanelMotionState({ target: "agent", revision: 3 });
  const dragging = transitionMobilePanel(initial, {
    type: "gesture.begin",
    origin: "agent",
  }).state;
  expect(dragging.gesture).not.toBeNull();

  const snapped = transitionMobilePanel(dragging, {
    type: "viewport.snap",
    target: "agent",
    revision: 3,
  });
  expect(snapped).toEqual({
    snapTarget: "agent",
    state: {
      target: "agent",
      revision: 3,
      gesture: null,
      motionTarget: "agent",
      settledTarget: "agent",
      settledRevision: 3,
    },
  });

  // In-flight opening animation also snaps cleanly to the settled target on rotation/unfold
  const opening = transitionMobilePanel(initial, {
    type: "command",
    selection: { target: "agent-list", revision: 4 },
  }).state;
  const snappedClosed = transitionMobilePanel(opening, {
    type: "viewport.snap",
    target: "agent",
    revision: 4,
  });
  expect(snappedClosed.snapTarget).toBe("agent");
  expect(snappedClosed.state.settledTarget).toBe("agent");
  expect(snappedClosed.state.settledRevision).toBe(4);
  expect(snappedClosed.state.motionTarget).toBe("agent");
  expect(snappedClosed.state.gesture).toBeNull();
});

it("cancels an active gesture via snap on resign-active or animated cancel on finalize", () => {
  const initial = createMobilePanelMotionState({ target: "agent", revision: 2 });
  // No-op when idle.
  const idleCancel = transitionMobilePanel(initial, { type: "gesture.cancel", immediate: true });
  expect(idleCancel.state).toBe(initial);
  expect(idleCancel.snapTarget).toBeUndefined();

  // Mid-drag from settled center: immediate cancel (AppState) snaps straight to center.
  const dragging = transitionMobilePanel(initial, {
    type: "gesture.begin",
    origin: "agent",
  }).state;
  expect(dragging.gesture).toEqual({ startedRevision: 2 });

  const snapped = transitionMobilePanel(dragging, { type: "gesture.cancel", immediate: true });
  expect(snapped.snapTarget).toBe("agent");
  expect(snapped.animationTarget).toBeUndefined();
  expect(snapped.state.gesture).toBeNull();
  expect(snapped.state.motionTarget).toBe("agent");
  expect(snapped.state.target).toBe("agent");
  expect(canBeginMobilePanelGesture(snapped.state, "agent", 0)).toBe(true);

  // In-app finalize cancel: stale revision is ignored; matching revision animates back smoothly.
  const staleCancel = transitionMobilePanel(dragging, {
    type: "gesture.cancel",
    startedRevision: 1,
  });
  expect(staleCancel.state).toBe(dragging);

  const animatedCancel = transitionMobilePanel(dragging, {
    type: "gesture.cancel",
    startedRevision: 2,
  });
  expect(animatedCancel.animationTarget).toBe("agent");
  expect(animatedCancel.snapTarget).toBeUndefined();
  expect(animatedCancel.state.gesture).toBeNull();
  expect(animatedCancel.state.motionTarget).toBe("agent");

  // Mid-drag from settled agent-list -> snaps back to agent-list and allows subsequent gestures.
  const openSidebar = createMobilePanelMotionState({ target: "agent-list", revision: 3 });
  const closingDrag = transitionMobilePanel(openSidebar, {
    type: "gesture.begin",
    origin: "agent-list",
  }).state;
  const cancelledClose = transitionMobilePanel(closingDrag, {
    type: "gesture.cancel",
    immediate: true,
  });
  expect(cancelledClose.snapTarget).toBe("agent-list");
  expect(cancelledClose.state.gesture).toBeNull();
  expect(cancelledClose.state.motionTarget).toBe("agent-list");
  expect(canBeginMobilePanelGesture(cancelledClose.state, "agent-list", -1)).toBe(true);
});
