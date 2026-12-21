import {
  createWorkspaceSwitch,
  createWorkspaceSwitchCommand,
  type SwitchPresentation,
} from "./workspace-switch";
import { describe, expect, it } from "vitest";
import type { MobilePanelView } from "@/stores/panel-store";
import {
  canBeginMobilePanelGesture,
  createMobilePanelMotionState,
  getMobilePanelFrame,
  getMobilePanelGesturePosition,
  getMobilePanelSlideStart,
  shouldMountExplorerContent,
  isMobilePanelActive,
  isMobilePanelGestureCurrent,
  isMobilePanelOverlayInteractive,
  resolveMobilePanelGestureTarget,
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
    expect(panels.commits).toEqual([{ origin: "agent", target: "agent-list", startedRevision: 0 }]);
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
    expect(
      canBeginMobilePanelGesture({
        state: active,
        origin: "agent",
        destination: "agent-list",
        position: 0,
      }),
    ).toBe(false);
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

  it("accepts an immediate close swipe while the sidebar is still sliding open", () => {
    const initial = createMobilePanelMotionState({ target: "agent", revision: 0 });
    const draggingOpen = transitionMobilePanel(initial, {
      type: "gesture.begin",
      origin: "agent",
    }).state;
    const releasedOpen = transitionMobilePanel(draggingOpen, {
      type: "gesture.finish",
      startedRevision: 0,
      success: true,
      target: "agent-list",
    });
    const opening = transitionMobilePanel(releasedOpen.state, {
      type: "command",
      selection: { target: "agent-list", revision: 1 },
    }).state;

    // Drawer is halfway open (-0.55) and has not settled yet.
    expect(
      canBeginMobilePanelGesture({
        state: opening,
        origin: "agent-list",
        destination: "agent",
        position: -0.55,
      }),
    ).toBe(true);

    const reversing = transitionMobilePanel(opening, {
      type: "gesture.begin",
      origin: "agent-list",
    }).state;
    expect(reversing.gesture).not.toBeNull();
    expect(isMobilePanelGestureCurrent(reversing, 1)).toBe(true);

    const finishedClose = transitionMobilePanel(reversing, {
      type: "gesture.finish",
      startedRevision: 1,
      success: true,
      target: "agent",
    });
    expect(finishedClose.animationTarget).toBe("agent");
    expect(finishedClose.commit).toMatchObject({ startedRevision: 1, target: "agent" });

    const commandedClose = transitionMobilePanel(finishedClose.state, {
      type: "command",
      selection: { target: "agent", revision: 2 },
    }).state;
    const settled = transitionMobilePanel(commandedClose, {
      type: "position.changed",
      position: 0,
    }).state;
    expect(settled.settledTarget).toBe("agent");
    expect(settled.settledRevision).toBe(2);
  });

  it("accepts an immediate close swipe even before the opening swipe's JS command echoes back", () => {
    const initial = createMobilePanelMotionState({ target: "agent", revision: 0 });
    const draggingOpen = transitionMobilePanel(initial, {
      type: "gesture.begin",
      origin: "agent",
    }).state;
    const releasedOpen = transitionMobilePanel(draggingOpen, {
      type: "gesture.finish",
      startedRevision: 0,
      success: true,
      target: "agent-list",
    }).state;

    // Immediately reverse before revision 1 echoes from JS.
    expect(
      canBeginMobilePanelGesture({
        state: releasedOpen,
        origin: "agent-list",
        destination: "agent",
        position: -0.45,
      }),
    ).toBe(true);
    const reversing = transitionMobilePanel(releasedOpen, {
      type: "gesture.begin",
      origin: "agent-list",
    }).state;
    expect(reversing.gesture).not.toBeNull();
    const closeStartedRevision = reversing.gesture!.startedRevision;
    expect(isMobilePanelGestureCurrent(reversing, closeStartedRevision)).toBe(true);

    // Delayed echo of the opening swipe arrives mid-drag; it must NOT cancel the close drag.
    const echoDuringDrag = transitionMobilePanel(reversing, {
      type: "command",
      selection: { target: "agent-list", revision: 1 },
    });
    expect(echoDuringDrag.animationTarget).toBeUndefined();
    expect(echoDuringDrag.state.gesture).not.toBeNull();
    expect(isMobilePanelGestureCurrent(echoDuringDrag.state, closeStartedRevision)).toBe(true);

    const finishedClose = transitionMobilePanel(echoDuringDrag.state, {
      type: "gesture.finish",
      startedRevision: closeStartedRevision,
      success: true,
      target: "agent",
    });
    expect(finishedClose.animationTarget).toBe("agent");
    expect(finishedClose.commit).toMatchObject({ startedRevision: 1, target: "agent" });
  });

  it("handles rapid open -> close -> open swipes even when runOnUISync delivers revision 2 before revision 1", () => {
    const initial = createMobilePanelMotionState({ target: "agent", revision: 0 });
    const openDrag = transitionMobilePanel(initial, {
      type: "gesture.begin",
      origin: "agent",
    }).state;
    const openFinish = transitionMobilePanel(openDrag, {
      type: "gesture.finish",
      startedRevision: 0,
      success: true,
      target: "agent-list",
    });
    expect(openFinish.commit).toMatchObject({ startedRevision: 0, target: "agent-list" });

    // Immediate close before revision 1 echoes back.
    const closeDrag = transitionMobilePanel(openFinish.state, {
      type: "gesture.begin",
      origin: "agent-list",
    }).state;
    expect(closeDrag.gesture).not.toBeNull();
    const closeFinish = transitionMobilePanel(closeDrag, {
      type: "gesture.finish",
      startedRevision: closeDrag.gesture!.startedRevision,
      success: true,
      target: "agent",
    });
    expect(closeFinish.commit).toMatchObject({ startedRevision: 1, target: "agent" });

    // Immediate reopen before revision 1 or 2 echoes back.
    expect(
      canBeginMobilePanelGesture({
        state: closeFinish.state,
        origin: "agent",
        destination: "agent-list",
        position: -0.35,
      }),
    ).toBe(true);
    const reopenDrag = transitionMobilePanel(closeFinish.state, {
      type: "gesture.begin",
      origin: "agent",
    }).state;
    expect(reopenDrag.gesture).not.toBeNull();

    // Native runOnUISync for target="agent" (rev 2) arrives before scheduleOnUI for rev 1.
    const rev2Echo = transitionMobilePanel(reopenDrag, {
      type: "command",
      selection: { target: "agent", revision: 2 },
    });
    expect(rev2Echo.animationTarget).toBeUndefined();
    expect(rev2Echo.state.gesture).not.toBeNull();

    // Delayed rev 1 arrives after rev 2 and is ignored as stale.
    const staleRev1 = transitionMobilePanel(rev2Echo.state, {
      type: "command",
      selection: { target: "agent-list", revision: 1 },
    });
    expect(staleRev1.state).toBe(rev2Echo.state);

    const reopenFinish = transitionMobilePanel(rev2Echo.state, {
      type: "gesture.finish",
      startedRevision: rev2Echo.state.gesture!.startedRevision,
      success: true,
      target: "agent-list",
    });
    expect(reopenFinish.commit).toMatchObject({ startedRevision: 2, target: "agent-list" });

    const rev3Echo = transitionMobilePanel(reopenFinish.state, {
      type: "command",
      selection: { target: "agent-list", revision: 3 },
    });
    expect(rev3Echo.animationTarget).toBeUndefined();

    const settled = transitionMobilePanel(rev3Echo.state, {
      type: "position.changed",
      position: -1,
    }).state;
    expect(settled.settledTarget).toBe("agent-list");
    expect(settled.settledRevision).toBe(3);
  });

  it("accepts an immediate reopen swipe while the sidebar is still sliding closed", () => {
    const open = createMobilePanelMotionState({ target: "agent-list", revision: 1 });
    const closing = transitionMobilePanel(open, {
      type: "command",
      selection: { target: "agent", revision: 2 },
    }).state;

    expect(
      canBeginMobilePanelGesture({
        state: closing,
        origin: "agent",
        destination: "agent-list",
        position: -0.4,
      }),
    ).toBe(true);
    const dragging = transitionMobilePanel(closing, {
      type: "gesture.begin",
      origin: "agent",
    }).state;
    expect(dragging.gesture).not.toBeNull();
  });

  it("accepts an immediate retry swipe while a cancelled partial swipe is bouncing back", () => {
    const initial = createMobilePanelMotionState({ target: "agent", revision: 0 });
    const dragging = transitionMobilePanel(initial, {
      type: "gesture.begin",
      origin: "agent",
    }).state;
    const bouncingBack = transitionMobilePanel(dragging, {
      type: "gesture.finish",
      startedRevision: 0,
      success: true,
      target: "agent",
    }).state;

    expect(
      canBeginMobilePanelGesture({
        state: bouncingBack,
        origin: "agent",
        destination: "agent-list",
        position: -0.15,
      }),
    ).toBe(true);
  });

  it("blocks opening the opposite drawer while the other drawer is still closing", () => {
    const openLeft = createMobilePanelMotionState({ target: "agent-list", revision: 1 });
    const closingLeft = transitionMobilePanel(openLeft, {
      type: "command",
      selection: { target: "agent", revision: 2 },
    }).state;
    expect(
      canBeginMobilePanelGesture({
        state: closingLeft,
        origin: "agent",
        destination: "agent-list",
        position: -0.4,
      }),
    ).toBe(true);
    expect(
      canBeginMobilePanelGesture({
        state: closingLeft,
        origin: "agent",
        destination: "file-explorer",
        position: -0.4,
      }),
    ).toBe(false);

    const openRight = createMobilePanelMotionState({ target: "file-explorer", revision: 3 });
    const closingRight = transitionMobilePanel(openRight, {
      type: "command",
      selection: { target: "agent", revision: 4 },
    }).state;
    expect(
      canBeginMobilePanelGesture({
        state: closingRight,
        origin: "agent",
        destination: "file-explorer",
        position: 0.4,
      }),
    ).toBe(true);
    expect(
      canBeginMobilePanelGesture({
        state: closingRight,
        origin: "agent",
        destination: "agent-list",
        position: 0.4,
      }),
    ).toBe(false);
  });

  it("lets an external command interrupt a mid-slide reverse drag and clear pending commits", () => {
    const initial = createMobilePanelMotionState({ target: "agent", revision: 0 });
    const openDrag = transitionMobilePanel(initial, {
      type: "gesture.begin",
      origin: "agent",
    }).state;
    const openFinish = transitionMobilePanel(openDrag, {
      type: "gesture.finish",
      startedRevision: 0,
      success: true,
      target: "agent-list",
    }).state;
    const closeDrag = transitionMobilePanel(openFinish, {
      type: "gesture.begin",
      origin: "agent-list",
    }).state;

    const interrupted = transitionMobilePanel(closeDrag, {
      type: "command",
      selection: { target: "file-explorer", revision: 1 },
    });
    expect(interrupted.animationTarget).toBe("file-explorer");
    expect(interrupted.state.gesture).toBeNull();
    expect(interrupted.state.pendingCommits).toEqual([]);
    expect(interrupted.state.motionTarget).toBe("file-explorer");
  });

  it("reverts motion cleanly if a pending gesture commit is aborted on JS", () => {
    const initial = createMobilePanelMotionState({ target: "agent", revision: 0 });
    const dragging = transitionMobilePanel(initial, {
      type: "gesture.begin",
      origin: "agent",
    }).state;
    const finished = transitionMobilePanel(dragging, {
      type: "gesture.finish",
      startedRevision: 0,
      success: true,
      target: "file-explorer",
    }).state;

    const aborted = transitionMobilePanel(finished, {
      type: "commit.aborted",
      expectedRevision: 1,
    });
    expect(aborted.animationTarget).toBe("agent");
    expect(aborted.state.motionTarget).toBe("agent");
    expect(aborted.state.pendingCommits).toEqual([]);
  });

  it("gates overlay interactivity on UI-thread motionTarget rather than settledTarget", () => {
    const initial = createMobilePanelMotionState({ target: "agent", revision: 0 });
    const opening = transitionMobilePanel(initial, {
      type: "command",
      selection: { target: "agent-list", revision: 1 },
    }).state;
    expect(isMobilePanelOverlayInteractive(opening, "agent-list")).toBe(true);
    expect(isMobilePanelOverlayInteractive(opening, "file-explorer")).toBe(false);

    const closing = transitionMobilePanel(opening, {
      type: "command",
      selection: { target: "agent", revision: 2 },
    }).state;
    expect(isMobilePanelOverlayInteractive(closing, "agent-list")).toBe(false);
  });

  it("projects mid-slide gesture positions without jumping and clamps to the active side", () => {
    expect(
      getMobilePanelGesturePosition({
        origin: "agent-list",
        destination: "agent",
        startPosition: -0.6,
        translationX: -80,
        width: 400,
      }),
    ).toBeCloseTo(-0.4, 5);
    expect(
      getMobilePanelGesturePosition({
        origin: "agent",
        destination: "agent-list",
        startPosition: -0.3,
        translationX: -200,
        width: 400,
      }),
    ).toBe(0);
    expect(
      getMobilePanelGesturePosition({
        origin: "agent",
        destination: "file-explorer",
        startPosition: 0.3,
        translationX: 200,
        width: 400,
      }),
    ).toBe(0);
  });

  it("resolves release targets consistently from settled anchors and mid-slide catches", () => {
    // Caught mid-open at -0.45 and dragged left 80px to -0.25 -> closes cleanly.
    expect(
      resolveMobilePanelGestureTarget({
        origin: "agent-list",
        destination: "agent",
        position: -0.25,
        translationX: -80,
        velocityX: -200,
        width: 400,
      }),
    ).toBe("agent");
    // Caught mid-open and pushed back right to -0.75 -> stays open.
    expect(
      resolveMobilePanelGestureTarget({
        origin: "agent-list",
        destination: "agent",
        position: -0.75,
        translationX: 120,
        velocityX: 200,
        width: 400,
      }),
    ).toBe("agent-list");
    // Caught mid-close at -0.55 and swiped right to -0.75 -> reopens.
    expect(
      resolveMobilePanelGestureTarget({
        origin: "agent",
        destination: "agent-list",
        position: -0.75,
        translationX: 80,
        velocityX: 200,
        width: 400,
      }),
    ).toBe("agent-list");
    // Opposite flick overrides slow drag distance.
    expect(
      resolveMobilePanelGestureTarget({
        origin: "agent",
        destination: "agent-list",
        position: -0.6,
        translationX: 240,
        velocityX: -650,
        width: 400,
      }),
    ).toBe("agent");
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
    pendingCommits: [],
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
    pendingCommits: [],
  });
  expect(
    canBeginMobilePanelGesture({
      state: snapped.state,
      origin: "agent-list",
      destination: "agent",
      position: -1,
    }),
  ).toBe(true);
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
      pendingCommits: [],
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
  expect(
    canBeginMobilePanelGesture({
      state: snapped.state,
      origin: "agent",
      destination: "agent-list",
      position: 0,
    }),
  ).toBe(true);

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

  // Mid-drag after a pending commit -> snaps to the pending target and preserves the pending echo.
  const openFinished = transitionMobilePanel(dragging, {
    type: "gesture.finish",
    startedRevision: 2,
    success: true,
    target: "agent-list",
  }).state;
  const reverseDragging = transitionMobilePanel(openFinished, {
    type: "gesture.begin",
    origin: "agent-list",
  }).state;
  const cancelledReverse = transitionMobilePanel(reverseDragging, {
    type: "gesture.cancel",
    immediate: true,
  });
  expect(cancelledReverse.snapTarget).toBe("agent-list");
  expect(cancelledReverse.state.gesture).toBeNull();
  expect(cancelledReverse.state.motionTarget).toBe("agent-list");
  expect(cancelledReverse.state.pendingCommits).toEqual([{ revision: 3, target: "agent-list" }]);
});

describe("mobile panel slide start", () => {
  it("slides from where the drawer is, and snaps under reduced motion", () => {
    const slide = { position: -0.4, target: "agent-list" as const };

    expect(getMobilePanelSlideStart({ ...slide, reducedMotion: false })).toBe(-0.4);
    expect(getMobilePanelSlideStart({ ...slide, reducedMotion: true })).toBe(-1);
  });
});

describe("mobile workspace switch", () => {
  function scenario() {
    const events: string[] = [];
    const presentations: SwitchPresentation[] = [];
    let exists = true;
    let shouldThrowPrepare = false;
    let shouldThrowNavigate = false;
    const controller = createWorkspaceSwitch({
      present: (state) => {
        presentations.push({ ...state });
        events.push(`present mask=${state.mask} indicator=${state.indicator}`);
      },
      prepare: ({ serverId, workspaceId }) => {
        events.push(`prepare ${serverId}:${workspaceId}`);
        if (shouldThrowPrepare) throw new Error("prepare boom");
        return () => events.push(`release ${serverId}:${workspaceId}`);
      },
      exists: () => exists,
      navigate: ({ serverId, workspaceId }) => {
        events.push(`open ${serverId}:${workspaceId}`);
        if (shouldThrowNavigate) throw new Error("navigate boom");
      },
    });
    const begin = (workspaceId: string, revision = 5, serverId = "local") =>
      controller.begin({ serverId, workspaceId }, () => revision);
    return {
      controller,
      events,
      presentations,
      begin,
      remove: () => {
        exists = false;
      },
      failPrepare: () => {
        shouldThrowPrepare = true;
      },
      failNavigate: () => {
        shouldThrowNavigate = true;
      },
    };
  }

  it("starts history now, opens only the last row on matching settlement, and joins layout with usable content", () => {
    const { controller, events, begin } = scenario();
    const notifications: number[] = [];
    const unsub = controller.subscribe(() => notifications.push(notifications.length + 1));

    const firstId = begin("alpha", 5);
    const secondId = begin("bravo", 6);
    expect(secondId).toBeGreaterThan(firstId);
    // Outgoing destinations never re-render during closing.
    expect(notifications).toEqual([]);
    expect(controller.getOpeningDestination("local", "bravo")).toBeNull();
    expect(controller.isCovering()).toBe(true);

    // Stale revision does not open.
    controller.settle({ target: "agent", revision: 5 });
    expect(events).toEqual([
      "present mask=true indicator=true",
      "prepare local:alpha",
      "release local:alpha",
      "prepare local:bravo",
    ]);

    // Matching revision opens exactly once even on duplicate settlement.
    controller.settle({ target: "agent", revision: 6 });
    controller.settle({ target: "agent", revision: 6 });
    expect(events.slice(4)).toEqual(["open local:bravo"]);
    expect(notifications).toHaveLength(1);
    expect(controller.getSnapshot()?.destination).toEqual({
      serverId: "local",
      workspaceId: "bravo",
    });

    // Only matching destination gets a scoped handle.
    expect(controller.getOpeningDestination("local", "alpha")).toBeNull();
    const bravoDest = controller.getOpeningDestination("local", "bravo");
    expect(bravoDest).not.toBeNull();
    expect(controller.getOpeningDestination("local", "bravo")).toBe(bravoDest);

    // Waiting stages keep mask+indicator until root layout.
    bravoDest!.present({ kind: "waiting", reason: "workspace" });
    expect(controller.getPresentation()).toEqual({ mask: true, indicator: true });

    // Root layout lifts mask, releases history lease once, keeps indicator spinning, and hands off Back.
    bravoDest!.laidOut();
    bravoDest!.laidOut();
    expect(controller.getPresentation()).toEqual({ mask: false, indicator: true });
    expect(controller.isCovering()).toBe(false);
    expect(events.filter((e) => e === "release local:bravo")).toHaveLength(1);

    // Subsequent agent/sync/placement waits keep indicator visible without remounting/flashing.
    bravoDest!.present({ kind: "waiting", reason: "agent" });
    bravoDest!.present({ kind: "waiting", reason: "sync" });
    bravoDest!.present({ kind: "waiting", reason: "placement" });
    expect(controller.getPresentation()).toEqual({ mask: false, indicator: true });

    // Committed usable content clears indicator cleanly and ends the switch.
    bravoDest!.present({ kind: "usable", view: "chat" });
    expect(controller.getSnapshot()).toBeNull();
    expect(controller.getPresentation()).toEqual({ mask: false, indicator: false });
    expect(controller.getOpeningDestination("local", "bravo")).toBeNull();
    expect(notifications).toHaveLength(2);
    unsub();
  });

  it("joins usable-before-layout without clearing cover early and clears immediately on layout", () => {
    const { controller, begin } = scenario();
    begin("draft-ws", 5);
    controller.settle({ target: "agent", revision: 5 });
    const dest = controller.getOpeningDestination("local", "draft-ws")!;

    dest.present({ kind: "usable", view: "draft" });
    expect(controller.getSnapshot()).not.toBeNull();
    expect(controller.getPresentation()).toEqual({ mask: true, indicator: true });

    dest.laidOut();
    expect(controller.getSnapshot()).toBeNull();
    expect(controller.getPresentation()).toEqual({ mask: false, indicator: false });
  });

  it.each(["chat", "empty", "draft", "other", "error", "recovery"] as const)(
    "ends the persistent wait cleanly when destination commits usable view %s",
    (view) => {
      const { controller, begin } = scenario();
      begin(`ws-${view}`, 5);
      controller.settle({ target: "agent", revision: 5 });
      const dest = controller.getOpeningDestination("local", `ws-${view}`)!;
      dest.laidOut();
      expect(controller.getPresentation()).toEqual({ mask: false, indicator: true });
      dest.present({ kind: "usable", view });
      expect(controller.getSnapshot()).toBeNull();
      expect(controller.getPresentation()).toEqual({ mask: false, indicator: false });
    },
  );

  it("assigns a unique attempt identity across rapid A -> B -> A so stale callbacks cannot hide a new wait", () => {
    const { controller, begin } = scenario();
    const id1 = begin("alpha", 1);
    controller.settle({ target: "agent", revision: 1 });
    const alphaDest1 = controller.getOpeningDestination("local", "alpha")!;
    alphaDest1.laidOut();

    const id2 = begin("bravo", 2);
    const id3 = begin("alpha", 3);
    expect(id1).not.toBe(id2);
    expect(id2).not.toBe(id3);
    controller.settle({ target: "agent", revision: 3 });
    const alphaDest2 = controller.getOpeningDestination("local", "alpha")!;
    expect(alphaDest2.id).toBe(id3);

    // Late callback from first alpha visit must be ignored.
    alphaDest1.laidOut();
    alphaDest1.present({ kind: "usable", view: "chat" });
    expect(controller.getSnapshot()?.id).toBe(id3);
    expect(controller.getPresentation()).toEqual({ mask: true, indicator: true });

    alphaDest2.laidOut();
    alphaDest2.present({ kind: "usable", view: "chat" });
    expect(controller.getSnapshot()).toBeNull();
  });

  it("drops a workspace that disappears before settlement", () => {
    const { begin, controller, remove, events } = scenario();
    begin("alpha", 5);
    remove();
    controller.settle({ target: "agent", revision: 5 });
    expect(controller.getSnapshot()).toBeNull();
    expect(controller.getPresentation()).toEqual({ mask: false, indicator: false });
    expect(events).toEqual([
      "present mask=true indicator=true",
      "prepare local:alpha",
      "release local:alpha",
      "present mask=false indicator=false",
    ]);
  });

  it("drops a switch when a newer panel selection supersedes it during closing or opening", () => {
    const { begin, controller, events } = scenario();
    begin("alpha", 5);
    controller.select({ target: "agent-list", revision: 6 });
    controller.settle({ target: "agent", revision: 5 });
    expect(controller.getSnapshot()).toBeNull();
    expect(events).toEqual([
      "present mask=true indicator=true",
      "prepare local:alpha",
      "release local:alpha",
      "present mask=false indicator=false",
    ]);

    // Opening wait is also cancelled if another panel (sidebar/explorer) takes ownership.
    begin("bravo", 7);
    controller.settle({ target: "agent", revision: 7 });
    controller.getOpeningDestination("local", "bravo")!.laidOut();
    expect(controller.getPresentation()).toEqual({ mask: false, indicator: true });
    controller.select({ target: "file-explorer", revision: 8 });
    expect(controller.getSnapshot()).toBeNull();
    expect(controller.getPresentation()).toEqual({ mask: false, indicator: false });
  });

  it("cancels on external direct navigation without invalidating its own navigation", () => {
    const events: string[] = [];
    const controller = createWorkspaceSwitch({
      present: (state) => events.push(`present ${state.mask}/${state.indicator}`),
      prepare: ({ workspaceId }) => {
        events.push(`prepare ${workspaceId}`);
        return () => events.push(`release ${workspaceId}`);
      },
      exists: () => true,
      navigate: ({ workspaceId }) => {
        // Simulates navigateToWorkspace firing its entry listener synchronously.
        controller.beforeExternalNavigation();
        events.push(`open ${workspaceId}`);
      },
    });

    // Own navigation during settle does NOT self-invalidate.
    controller.begin({ serverId: "local", workspaceId: "bravo" }, () => 5);
    controller.settle({ target: "agent", revision: 5 });
    expect(controller.getSnapshot()?.stage).toBe("opening");
    expect(events).toContain("open bravo");

    // External direct navigation during opening cancels cleanly.
    controller.beforeExternalNavigation();
    expect(controller.getSnapshot()).toBeNull();
    expect(controller.getPresentation()).toEqual({ mask: false, indicator: false });

    // External direct navigation during closing cancels pending close before settle.
    controller.begin({ serverId: "local", workspaceId: "charlie" }, () => 6);
    controller.beforeExternalNavigation();
    controller.settle({ target: "agent", revision: 6 });
    expect(controller.getSnapshot()).toBeNull();
    expect(events).not.toContain("open charlie");
  });

  it("clears mask, indicator, and history demand on rejected navigation or throw", () => {
    const { begin, controller } = scenario();
    begin("alpha", 5);
    controller.settle({ target: "agent", revision: 5 });
    controller.routeAction(true);
    expect(controller.getSnapshot()).toBeNull();
    expect(controller.getPresentation()).toEqual({ mask: false, indicator: false });

    const prepFail = scenario();
    prepFail.failPrepare();
    expect(() => prepFail.begin("alpha", 5)).toThrow("prepare boom");
    expect(prepFail.controller.getSnapshot()).toBeNull();
    expect(prepFail.controller.getPresentation()).toEqual({ mask: false, indicator: false });

    const navFail = scenario();
    navFail.failNavigate();
    navFail.begin("alpha", 5);
    expect(() => navFail.controller.settle({ target: "agent", revision: 5 })).toThrow(
      "navigate boom",
    );
    expect(navFail.controller.getSnapshot()).toBeNull();
    expect(navFail.controller.getPresentation()).toEqual({ mask: false, indicator: false });
  });

  it("routes eligible compact native taps through the switch and ineligible/same/missing taps cleanly", () => {
    const events: string[] = [];
    let compactNative = true;
    let focused: { serverId: string; workspaceId: string } | null = {
      serverId: "host-a",
      workspaceId: "ws-1",
    };
    let settled: { target: "agent" | "agent-list" | "file-explorer"; revision: number } = {
      target: "agent-list",
      revision: 1,
    };
    const existing = new Set(["host-a:ws-1", "host-a:ws-2", "host-b:ws-1"]);
    const controller = createWorkspaceSwitch({
      present: (p) => events.push(`present ${p.mask}/${p.indicator}`),
      prepare: ({ serverId, workspaceId }) => {
        events.push(`prepare ${serverId}:${workspaceId}`);
        return () => events.push(`release ${serverId}:${workspaceId}`);
      },
      exists: ({ serverId, workspaceId }) => existing.has(`${serverId}:${workspaceId}`),
      navigate: ({ serverId, workspaceId }) => events.push(`navigate ${serverId}:${workspaceId}`),
    });

    let rev = 1;
    const command = createWorkspaceSwitchCommand({
      isCompactNative: () => compactNative,
      getController: () => controller,
      getFocusedWorkspace: () => focused,
      getSettledPanel: () => settled,
      dismissKeyboard: () => events.push("dismiss-kb"),
      closeWorkspaceSidebar: () => {
        rev += 1;
        events.push(`close r=${rev}`);
        return rev;
      },
      workspaceExists: ({ serverId, workspaceId }) => existing.has(`${serverId}:${workspaceId}`),
      navigateToWorkspace: ({ serverId, workspaceId }) =>
        events.push(`direct ${serverId}:${workspaceId}`),
    });

    // Missing serverId -> no-op.
    command.openWorkspace({ serverId: "", workspaceId: "ws-2" });
    expect(events).toEqual([]);

    // Same workspace -> dismiss keyboard, cancel, close only (no cover/prepare/navigate).
    command.openWorkspace({ serverId: "host-a", workspaceId: "ws-1" });
    expect(events).toEqual(["dismiss-kb", "close r=2"]);
    expect(controller.getSnapshot()).toBeNull();
    events.length = 0;

    // Missing descriptor -> dismiss keyboard, cancel, close only.
    command.openWorkspace({ serverId: "host-a", workspaceId: "ws-missing" });
    expect(events).toEqual(["dismiss-kb", "close r=3"]);
    expect(controller.getSnapshot()).toBeNull();
    events.length = 0;

    // Cross-host equal workspaceId -> eligible switch!
    command.openWorkspace({ serverId: "host-b", workspaceId: "ws-1" });
    expect(events).toEqual(["dismiss-kb", "present true/true", "close r=4", "prepare host-b:ws-1"]);
    controller.cancel();
    events.length = 0;

    // Non-compact / web -> direct fallback.
    compactNative = false;
    command.openWorkspace({ serverId: "host-a", workspaceId: "ws-2" });
    expect(events).toEqual(["direct host-a:ws-2"]);
    events.length = 0;

    // No focused workspace (e.g. Settings) -> direct fallback.
    compactNative = true;
    focused = null;
    command.openWorkspace({ serverId: "host-a", workspaceId: "ws-2" });
    expect(events).toEqual(["direct host-a:ws-2"]);
    events.length = 0;

    // Unsettled list -> direct fallback.
    focused = { serverId: "host-a", workspaceId: "ws-1" };
    settled = { target: "agent", revision: 4 };
    command.openWorkspace({ serverId: "host-a", workspaceId: "ws-2" });
    expect(events).toEqual(["direct host-a:ws-2"]);
  });
});

it("prepares the first compact explorer swipe without waiting for a settled open", () => {
  const overlay = { defer: true, requested: false, previewReady: false };
  expect(shouldMountExplorerContent(overlay)).toBe(false);
  expect(shouldMountExplorerContent({ ...overlay, previewReady: true })).toBe(true);
  expect(shouldMountExplorerContent({ ...overlay, requested: true })).toBe(true);
  expect(shouldMountExplorerContent({ ...overlay, defer: false })).toBe(true);
});

it("notifies activity subscribers across closing transitions without waking opening subscribers", () => {
  let revision = 0;
  let throwOnPrepare = false;
  const activity: boolean[] = [];
  const opening: number[] = [];

  const controller = createWorkspaceSwitch({
    present() {},
    prepare() {
      if (throwOnPrepare) throw new Error("prepare failed");
      return () => {};
    },
    exists: () => true,
    navigate() {},
  });

  const stopActivity = controller.subscribeActivity(() => {
    activity.push(controller.getSnapshot() !== null);
  });
  const stopOpening = controller.subscribe(() => {
    opening.push(controller.getSnapshot()?.stage === "opening" ? 1 : 0);
  });

  controller.begin({ serverId: "srv", workspaceId: "ws-a" }, () => ++revision);
  expect(activity).toEqual([true]);
  expect(opening).toEqual([]);

  // Replacing an active switch stays active without emitting a false -> true flicker.
  controller.begin({ serverId: "srv", workspaceId: "ws-b" }, () => ++revision);
  expect(activity).toEqual([true]);
  expect(opening).toEqual([]);

  // Cancelling during closing notifies activity subscribers only.
  controller.cancel();
  expect(activity).toEqual([true, false]);
  expect(opening).toEqual([]);

  // If prepare throws during replacement, subscribers learn the switch went idle.
  controller.begin({ serverId: "srv", workspaceId: "ws-a" }, () => ++revision);
  throwOnPrepare = true;
  expect(() =>
    controller.begin({ serverId: "srv", workspaceId: "ws-c" }, () => ++revision),
  ).toThrow("prepare failed");
  expect(activity).toEqual([true, false, true, false]);

  stopActivity();
  stopOpening();
});
