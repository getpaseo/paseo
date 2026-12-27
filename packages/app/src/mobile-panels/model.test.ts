import {
  createWorkspaceSwitch,
  createWorkspaceSwitchCommand,
  type SwitchCoverCommand,
  type SwitchPresentation,
} from "./workspace-switch";
import { createManualAfterPaintScheduler } from "@/test/after-paint";
import {
  unstable_ImmediatePriority as ImmediatePriority,
  unstable_scheduleCallback as scheduleTask,
} from "scheduler";
import { describe, expect, it } from "vitest";
import type { MobilePanelView } from "@/stores/panel-store";
import {
  canBeginMobilePanelGesture,
  createMobilePanelMotionState,
  getMobilePanelFrame,
  getMobilePanelGesturePosition,
  getMobilePanelSlideStart,
  getOpeningMobilePanel,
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

  beginGesture(origin: MobilePanelView, destination: MobilePanelView) {
    this.dispatch({ type: "gesture.begin", origin, destination });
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
      destination: "agent-list",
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
      destination: "agent-list",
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
      destination: "agent-list",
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

    panels.beginGesture("agent", "agent-list").finishGesture("agent-list");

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

    panels.beginGesture("agent-list", "agent").cancelGesture();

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

    panels.beginGesture("agent", "agent-list").command("file-explorer").finishGesture("agent-list");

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

    panels.beginGesture("agent", "agent-list").command("agent").finishGesture("agent-list");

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

    panels.beginGesture("agent", "agent-list").finishGesture("agent-list").command("agent-list");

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
      destination: "agent-list",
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
    expect(getMobilePanelFrame(0, 400)).toEqual({
      leftBackdropOpacity: 0,
      leftTranslateX: 0,
      rightBackdropOpacity: 0,
      rightTranslateX: 0,
    });
    expect(getMobilePanelFrame(0.25, 400)).toEqual({
      leftBackdropOpacity: 0,
      leftTranslateX: 0,
      rightBackdropOpacity: 0.25,
      rightTranslateX: -100,
    });
    expect(getMobilePanelFrame(0.25, 800)).toEqual({
      leftBackdropOpacity: 0,
      leftTranslateX: 0,
      rightBackdropOpacity: 0.25,
      rightTranslateX: -200,
    });
    expect(getMobilePanelFrame(-0.5, 400)).toEqual({
      leftBackdropOpacity: 0.5,
      leftTranslateX: 200,
      rightBackdropOpacity: 0,
      rightTranslateX: 0,
    });
  });

  it("accepts an immediate close swipe while the sidebar is still sliding open", () => {
    const initial = createMobilePanelMotionState({ target: "agent", revision: 0 });
    const draggingOpen = transitionMobilePanel(initial, {
      type: "gesture.begin",
      origin: "agent",
      destination: "agent-list",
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
      destination: "agent",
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
      destination: "agent-list",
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
      destination: "agent",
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
      destination: "agent-list",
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
      destination: "agent",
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
      destination: "agent-list",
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
      destination: "agent-list",
    }).state;
    expect(dragging.gesture).not.toBeNull();
  });

  it("accepts an immediate retry swipe while a cancelled partial swipe is bouncing back", () => {
    const initial = createMobilePanelMotionState({ target: "agent", revision: 0 });
    const dragging = transitionMobilePanel(initial, {
      type: "gesture.begin",
      origin: "agent",
      destination: "agent-list",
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
      destination: "agent-list",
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
      destination: "agent",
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
      destination: "file-explorer",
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
    destination: "agent-list",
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
    destination: "agent-list",
  }).state;
  expect(dragging.gesture).toEqual({ startedRevision: 2, destination: "agent-list" });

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
    destination: "agent",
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

function waitForDeferredFinish(): Promise<void> {
  return new Promise((resolve) => {
    scheduleTask(ImmediatePriority, () => resolve());
  });
}

describe("mobile workspace switch", () => {
  function scenario() {
    const events: string[] = [];
    const presentations: SwitchPresentation[] = [];
    let shouldThrowPrepare = false;
    let shouldThrowNavigate = false;
    const controller = createWorkspaceSwitch({
      present: (state) => {
        presentations.push({ ...state });
        events.push(`present covering=${state.covering}`);
      },
      prepare: ({ serverId, workspaceId }) => {
        events.push(`prepare ${serverId}:${workspaceId}`);
        if (shouldThrowPrepare) throw new Error("prepare boom");
        return () => events.push(`release ${serverId}:${workspaceId}`);
      },
      navigate: ({ serverId, workspaceId }) => {
        events.push(`open ${serverId}:${workspaceId}`);
        if (shouldThrowNavigate) throw new Error("navigate boom");
      },
      afterPaint: createManualAfterPaintScheduler(),
    });
    const begin = (workspaceId: string, serverId = "local") =>
      controller.begin({ serverId, workspaceId }, () => events.push("close"));
    return {
      controller,
      events,
      presentations,
      begin,
      failPrepare: () => {
        shouldThrowPrepare = true;
      },
      failNavigate: () => {
        shouldThrowNavigate = true;
      },
    };
  }

  it("closes, prepares, opens immediately at t=0, and lifts once layout joins content", async () => {
    const { controller, events, begin } = scenario();
    const seenDestinations: Array<string | null> = [];
    const unsub = controller.subscribe(() => {
      seenDestinations.push(controller.getSnapshot()?.destination.workspaceId ?? null);
    });

    const firstId = begin("alpha");
    const secondId = begin("bravo");
    expect(secondId).toBeGreaterThan(firstId);
    expect(events).toEqual([
      "present covering=true",
      "close",
      "prepare local:alpha",
      "open local:alpha",
      "release local:alpha",
      "close",
      "prepare local:bravo",
      "open local:bravo",
    ]);
    expect(seenDestinations.at(-1)).toBe("bravo");
    expect(seenDestinations).toContain("alpha");
    expect(controller.getSnapshot()?.destination).toEqual({
      serverId: "local",
      workspaceId: "bravo",
    });

    // Only matching destination gets a scoped handle.
    expect(controller.getOpeningDestination("local", "alpha")).toBeNull();
    const bravoDest = controller.getOpeningDestination("local", "bravo");
    expect(bravoDest).not.toBeNull();
    expect(controller.getOpeningDestination("local", "bravo")).toBe(bravoDest);

    bravoDest!.present({ kind: "waiting", reason: "local" });
    expect(controller.getPresentation()).toEqual({ covering: true });

    // Root layout releases the history lease once but keeps the whole screen covered.
    bravoDest!.laidOut();
    bravoDest!.laidOut();
    expect(controller.getPresentation()).toEqual({ covering: true });
    expect(events.filter((e) => e === "release local:bravo")).toHaveLength(1);

    // Content this device can draw ends the attempt at once and defers JS presentation + emit.
    bravoDest!.present({ kind: "fallthrough", view: "chat" });
    expect(controller.getSnapshot()).toBeNull();
    expect(controller.getOpeningDestination("local", "bravo")).toBeNull();
    expect(controller.getPresentation()).toEqual({ covering: true });
    expect(seenDestinations.at(-1)).toBe("bravo");

    await waitForDeferredFinish();
    expect(events.at(-1)).toBe("present covering=false");
    expect(controller.getPresentation()).toEqual({ covering: false });
    expect(seenDestinations.at(-1)).toBeNull();
    unsub();
  });

  it("holds the cover for content that arrives before layout and lifts it on layout", async () => {
    const { controller, begin } = scenario();
    begin("draft-ws");
    const dest = controller.getOpeningDestination("local", "draft-ws")!;

    dest.present({ kind: "fallthrough", view: "draft" });
    expect(controller.getSnapshot()).not.toBeNull();
    expect(controller.getPresentation()).toEqual({ covering: true });

    dest.laidOut();
    expect(controller.getSnapshot()).toBeNull();
    await waitForDeferredFinish();
    expect(controller.getPresentation()).toEqual({ covering: false });
  });

  it.each(["chat", "empty", "draft", "other", "error", "recovery", "host-wait"] as const)(
    "lifts the cover when a laid out destination falls through to %s",
    async (view) => {
      const { controller, begin } = scenario();
      begin(`ws-${view}`);
      const dest = controller.getOpeningDestination("local", `ws-${view}`)!;
      dest.laidOut();
      expect(controller.getPresentation()).toEqual({ covering: true });
      dest.present({ kind: "fallthrough", view });
      expect(controller.getSnapshot()).toBeNull();
      await waitForDeferredFinish();
      expect(controller.getPresentation()).toEqual({ covering: false });
    },
  );

  it("assigns a unique attempt identity across rapid A -> B -> A so stale callbacks cannot hide a new wait", () => {
    const { controller, begin } = scenario();
    const id1 = begin("alpha");
    const alphaDest1 = controller.getOpeningDestination("local", "alpha")!;
    alphaDest1.laidOut();

    const id2 = begin("bravo");
    const id3 = begin("alpha");
    expect(id1).not.toBe(id2);
    expect(id2).not.toBe(id3);
    const alphaDest2 = controller.getOpeningDestination("local", "alpha")!;
    expect(alphaDest2.id).toBe(id3);

    // Late callback from first alpha visit must be ignored.
    alphaDest1.laidOut();
    alphaDest1.present({ kind: "fallthrough", view: "chat" });
    expect(controller.getSnapshot()?.id).toBe(id3);
    expect(controller.getPresentation()).toEqual({ covering: true });

    alphaDest2.laidOut();
    alphaDest2.present({ kind: "fallthrough", view: "chat" });
    expect(controller.getSnapshot()).toBeNull();
  });

  it("cancels an opening wait if another panel takes ownership", () => {
    const { begin, controller } = scenario();
    begin("bravo");
    controller.getOpeningDestination("local", "bravo")!.laidOut();
    expect(controller.getPresentation()).toEqual({ covering: true });
    controller.select({ target: "file-explorer", revision: 8 });
    expect(controller.getSnapshot()).toBeNull();
    expect(controller.getPresentation()).toEqual({ covering: false });
  });

  it("ignores agent selection updates while keeping the opening wait active", () => {
    const { begin, controller } = scenario();
    begin("bravo");
    controller.select({ target: "agent", revision: 2 });
    expect(controller.getSnapshot()?.destination).toEqual({
      serverId: "local",
      workspaceId: "bravo",
    });
    expect(controller.getPresentation()).toEqual({ covering: true });
  });

  it("cancels on external direct navigation without invalidating its own navigation", () => {
    const events: string[] = [];
    const controller = createWorkspaceSwitch({
      present: (state) => events.push(`present ${state.covering}`),
      prepare: ({ workspaceId }) => {
        events.push(`prepare ${workspaceId}`);
        return () => events.push(`release ${workspaceId}`);
      },
      navigate: ({ workspaceId }) => {
        // Simulates navigateToWorkspace firing its entry listener synchronously.
        controller.beforeExternalNavigation();
        events.push(`open ${workspaceId}`);
      },
      afterPaint: createManualAfterPaintScheduler(),
    });

    // Own navigation during begin does NOT self-invalidate.
    controller.begin({ serverId: "local", workspaceId: "bravo" }, () => events.push("close"));
    expect(controller.getSnapshot()?.destination).toEqual({
      serverId: "local",
      workspaceId: "bravo",
    });
    expect(events).toContain("open bravo");

    // External direct navigation during opening cancels cleanly.
    controller.beforeExternalNavigation();
    expect(controller.getSnapshot()).toBeNull();
    expect(controller.getPresentation()).toEqual({ covering: false });
  });

  it("clears the cover and history demand on rejected navigation or throw", () => {
    const { begin, controller } = scenario();
    begin("alpha");
    controller.routeAction(true);
    expect(controller.getSnapshot()).toBeNull();
    expect(controller.getPresentation()).toEqual({ covering: false });

    const prepFail = scenario();
    prepFail.failPrepare();
    expect(() => prepFail.begin("alpha")).toThrow("prepare boom");
    expect(prepFail.controller.getSnapshot()).toBeNull();
    expect(prepFail.controller.getPresentation()).toEqual({ covering: false });

    const navFail = scenario();
    navFail.failNavigate();
    expect(() => navFail.begin("alpha")).toThrow("navigate boom");
    expect(navFail.controller.getSnapshot()).toBeNull();
    expect(navFail.controller.getPresentation()).toEqual({ covering: false });
    expect(navFail.events.filter((e) => e === "release local:alpha")).toHaveLength(1);
  });

  it("routes eligible compact native taps through the switch immediately and ineligible/same/missing taps cleanly", () => {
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
      present: (p) => events.push(`present ${p.covering}`),
      prepare: ({ serverId, workspaceId }) => {
        events.push(`prepare ${serverId}:${workspaceId}`);
        return () => events.push(`release ${serverId}:${workspaceId}`);
      },
      navigate: ({ serverId, workspaceId }) => events.push(`navigate ${serverId}:${workspaceId}`),
      afterPaint: createManualAfterPaintScheduler(),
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

    // Cross-host equal workspaceId -> eligible switch opens immediately at t=0!
    command.openWorkspace({ serverId: "host-b", workspaceId: "ws-1" });
    expect(events).toEqual([
      "dismiss-kb",
      "present true",
      "close r=4",
      "prepare host-b:ws-1",
      "navigate host-b:ws-1",
    ]);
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

it("mounts compact explorer on demand via request or open swipe without idle pre-mount", () => {
  const overlay = { defer: true, isWorkspaceActive: true, requested: false, opening: false };
  expect(shouldMountExplorerContent(overlay)).toBe(false);
  expect(shouldMountExplorerContent({ ...overlay, opening: true })).toBe(true);
  expect(shouldMountExplorerContent({ ...overlay, requested: true })).toBe(true);
  expect(
    shouldMountExplorerContent({ ...overlay, isWorkspaceActive: false, requested: true }),
  ).toBe(false);
  expect(shouldMountExplorerContent({ ...overlay, isWorkspaceActive: false, opening: true })).toBe(
    false,
  );
  expect(shouldMountExplorerContent({ ...overlay, defer: false })).toBe(true);
  expect(shouldMountExplorerContent({ ...overlay, defer: false, isWorkspaceActive: false })).toBe(
    true,
  );
});

it("tracks the opening overlay panel across gestures, commands, cancellations, and snaps", () => {
  const idle = createMobilePanelMotionState({ target: "agent", revision: 0 });
  expect(getOpeningMobilePanel(idle)).toBeNull();

  // Right-edge open swipe immediately signals file-explorer while target is still agent.
  const swipingExplorer = transitionMobilePanel(idle, {
    type: "gesture.begin",
    origin: "agent",
    destination: "file-explorer",
  }).state;
  expect(getOpeningMobilePanel(swipingExplorer)).toBe("file-explorer");

  // Cancelling the swipe clears the opening signal back to null.
  const cancelledSwipe = transitionMobilePanel(swipingExplorer, {
    type: "gesture.cancel",
    startedRevision: 0,
  }).state;
  expect(getOpeningMobilePanel(cancelledSwipe)).toBeNull();

  // Releasing short of the threshold returns to agent and clears the opening signal.
  const returnedToCenter = transitionMobilePanel(swipingExplorer, {
    type: "gesture.finish",
    startedRevision: 0,
    success: true,
    target: "agent",
  }).state;
  expect(getOpeningMobilePanel(returnedToCenter)).toBeNull();

  // Viewport snap mid-swipe clears the opening signal.
  const snapped = transitionMobilePanel(swipingExplorer, {
    type: "viewport.snap",
    target: "agent",
    revision: 0,
  }).state;
  expect(getOpeningMobilePanel(snapped)).toBeNull();

  // Completing the swipe keeps file-explorer opening seamlessly before the JS store echo arrives.
  const finishedOpen = transitionMobilePanel(swipingExplorer, {
    type: "gesture.finish",
    startedRevision: 0,
    success: true,
    target: "file-explorer",
  }).state;
  expect(getOpeningMobilePanel(finishedOpen)).toBe("file-explorer");

  // Aborting the pending commit clears the opening signal.
  const abortedCommit = transitionMobilePanel(finishedOpen, {
    type: "commit.aborted",
    expectedRevision: 1,
  }).state;
  expect(getOpeningMobilePanel(abortedCommit)).toBeNull();

  // Closing swipe keeps file-explorer until finish commits back to agent.
  const closingSwipe = transitionMobilePanel(finishedOpen, {
    type: "gesture.begin",
    origin: "file-explorer",
    destination: "agent",
  }).state;
  expect(getOpeningMobilePanel(closingSwipe)).toBe("file-explorer");
  const closed = transitionMobilePanel(closingSwipe, {
    type: "gesture.finish",
    startedRevision: 1,
    success: true,
    target: "agent",
  }).state;
  expect(getOpeningMobilePanel(closed)).toBeNull();

  // Left sidebar swipe reports agent-list, never file-explorer.
  const swipingSidebar = transitionMobilePanel(idle, {
    type: "gesture.begin",
    origin: "agent",
    destination: "agent-list",
  }).state;
  expect(getOpeningMobilePanel(swipingSidebar)).toBe("agent-list");

  // Programmatic commands track opening panel symmetrically.
  const commandedOpen = transitionMobilePanel(idle, {
    type: "command",
    selection: { target: "file-explorer", revision: 1 },
  }).state;
  expect(getOpeningMobilePanel(commandedOpen)).toBe("file-explorer");
  const commandedClose = transitionMobilePanel(commandedOpen, {
    type: "command",
    selection: { target: "agent", revision: 2 },
  }).state;
  expect(getOpeningMobilePanel(commandedClose)).toBeNull();
});

function activityScenario() {
  let throwOnPrepare = false;
  const activity: boolean[] = [];
  const afterPaint = createManualAfterPaintScheduler();
  const controller = createWorkspaceSwitch({
    present() {},
    prepare() {
      if (throwOnPrepare) throw new Error("prepare failed");
      return () => {};
    },
    navigate() {},
    afterPaint,
  });
  controller.subscribeActivity(() => {
    activity.push(controller.isActive());
  });
  const begin = (workspaceId: string) =>
    controller.begin({ serverId: "srv", workspaceId }, () => {});
  return {
    controller,
    activity,
    afterPaint,
    begin,
    reveal(workspaceId: string) {
      const destination = controller.getOpeningDestination("srv", workspaceId)!;
      destination.laidOut();
      destination.present({ kind: "fallthrough", view: "chat" });
    },
    failPrepare() {
      throwOnPrepare = true;
    },
  };
}

it("notifies activity subscribers without flickering when replacing an active switch", () => {
  const { controller, activity, begin, failPrepare } = activityScenario();

  begin("ws-a");
  expect(activity).toEqual([true]);

  // Replacing an active switch stays active without emitting a false -> true flicker.
  begin("ws-b");
  expect(activity).toEqual([true]);

  controller.cancel();
  expect(activity).toEqual([true, false]);

  // If prepare throws during replacement, subscribers learn the switch went idle.
  begin("ws-a");
  failPrepare();
  expect(() => begin("ws-c")).toThrow("prepare failed");
  expect(activity).toEqual([true, false, true, false]);
});

it("lifts the cover at once and reports idle only after the revealed frame paints", async () => {
  const { controller, activity, afterPaint, begin, reveal } = activityScenario();
  begin("ws-a");

  reveal("ws-a");
  expect(controller.getSnapshot()).toBeNull();
  expect(controller.isActive()).toBe(true);
  expect(activity).toEqual([true]);

  await waitForDeferredFinish();
  expect(controller.getPresentation()).toEqual({ covering: false });
  expect(controller.isActive()).toBe(true);
  expect(activity).toEqual([true]);

  afterPaint.run();
  expect(controller.isActive()).toBe(false);
  expect(activity).toEqual([true, false]);
});

it("drops the pending idle report when the next switch starts before the paint", () => {
  const { controller, activity, afterPaint, begin, reveal } = activityScenario();
  begin("ws-a");
  reveal("ws-a");

  begin("ws-b");
  afterPaint.run();

  expect(afterPaint.scheduledCount()).toBe(0);
  expect(controller.isActive()).toBe(true);
  expect(activity).toEqual([true]);
});

it("reports idle at once when cancelled between the reveal and the paint", () => {
  const { controller, activity, afterPaint, begin, reveal } = activityScenario();
  begin("ws-a");
  reveal("ws-a");

  controller.cancel();

  expect(afterPaint.scheduledCount()).toBe(0);
  expect(activity).toEqual([true, false]);
});

describe("workspace switch native cover commands", () => {
  it("emits monotonic cover IDs across rapid double-taps, non-force uncover on ready content, and force uncover on abandon", async () => {
    const commands: SwitchCoverCommand[] = [];
    const presentations: SwitchPresentation[] = [];
    const controller = createWorkspaceSwitch({
      present: (next) => presentations.push(next),
      onCoverCommand: (command) => commands.push(command),
      prepare: () => () => {},
      navigate: () => {},
      afterPaint: createManualAfterPaintScheduler(),
    });

    const firstId = controller.begin({ serverId: "srv", workspaceId: "ws-1" }, () => {});
    expect(firstId).toBe(1);
    expect(commands).toEqual([{ kind: "cover", switchId: 1 }]);
    expect(presentations).toEqual([{ covering: true }]);

    // Local wait does not emit an uncover command.
    const firstDest = controller.getOpeningDestination("srv", "ws-1")!;
    firstDest.present({ kind: "waiting", reason: "local" });
    expect(commands).toEqual([{ kind: "cover", switchId: 1 }]);

    // Rapid second tap emits cover(2) without lifting or calling present() twice.
    const secondId = controller.begin({ serverId: "srv", workspaceId: "ws-2" }, () => {});
    expect(secondId).toBe(2);
    expect(commands).toEqual([
      { kind: "cover", switchId: 1 },
      { kind: "cover", switchId: 2 },
    ]);
    expect(presentations).toEqual([{ covering: true }]);

    // Stale first destination is ignored.
    firstDest.present({ kind: "fallthrough", view: "chat" });
    firstDest.laidOut();
    expect(commands).toEqual([
      { kind: "cover", switchId: 1 },
      { kind: "cover", switchId: 2 },
    ]);

    // Ready content on active destination requests a non-force mount-synchronized uncover
    // immediately (so native can arm liftRequestedSwitchId before CF mounts), while JS
    // presentation still waits for laidOut().
    const secondDest = controller.getOpeningDestination("srv", "ws-2")!;
    secondDest.present({ kind: "fallthrough", view: "chat" });
    expect(commands).toEqual([
      { kind: "cover", switchId: 1 },
      { kind: "cover", switchId: 2 },
      { kind: "uncover", switchId: 2, force: false },
    ]);
    expect(controller.getPresentation()).toEqual({ covering: true });

    // laidOut() arms native uncover synchronously while deferring JS presentation + emit.
    secondDest.laidOut();
    expect(commands).toEqual([
      { kind: "cover", switchId: 1 },
      { kind: "cover", switchId: 2 },
      { kind: "uncover", switchId: 2, force: false },
      { kind: "uncover", switchId: 2, force: false },
    ]);
    expect(controller.getPresentation()).toEqual({ covering: true });
    await waitForDeferredFinish();
    expect(controller.getPresentation()).toEqual({ covering: false });

    // Abandon / cancel / relinquish uses force: true so cover lifts without waiting for a mount.
    commands.length = 0;
    const thirdId = controller.begin({ serverId: "srv", workspaceId: "ws-3" }, () => {});
    expect(thirdId).toBe(3);
    controller.cancel();
    expect(commands).toEqual([
      { kind: "cover", switchId: 3 },
      { kind: "uncover", switchId: 3, force: true },
    ]);

    // Redundant cancel while already idle emits nothing.
    commands.length = 0;
    controller.cancel();
    expect(commands).toEqual([]);
  });

  it("cancels deferred finish cleanly on rapid replacement, replacement throw, cancel, external navigation, and panel switch", async () => {
    const closeNoop = () => {};
    const commands: SwitchCoverCommand[] = [];
    const presentations: SwitchPresentation[] = [];
    const snapshots: Array<string | null> = [];
    let throwPrepare = false;
    const afterPaint = createManualAfterPaintScheduler();
    const controller = createWorkspaceSwitch({
      present: (next) => presentations.push(next),
      onCoverCommand: (command) => commands.push(command),
      prepare: () => {
        if (throwPrepare) throw new Error("prepare boom");
        return () => {};
      },
      navigate: () => {},
      afterPaint,
    });
    controller.subscribe(() => {
      snapshots.push(controller.getSnapshot()?.destination.workspaceId ?? null);
    });

    // 1. Rapid replacement before deferred finish runs must never uncover switch 2.
    controller.begin({ serverId: "srv", workspaceId: "ws-1" }, () => {});
    const dest1 = controller.getOpeningDestination("srv", "ws-1")!;
    dest1.laidOut();
    dest1.present({ kind: "fallthrough", view: "chat" });
    expect(commands.at(-1)).toEqual({ kind: "uncover", switchId: 1, force: false });

    controller.begin({ serverId: "srv", workspaceId: "ws-2" }, () => {});
    await waitForDeferredFinish();
    expect(controller.getPresentation()).toEqual({ covering: true });
    expect(controller.getSnapshot()?.destination.workspaceId).toBe("ws-2");

    // 2. Replacement that throws before assigning active must still emit null to subscribers.
    const dest2 = controller.getOpeningDestination("srv", "ws-2")!;
    dest2.laidOut();
    dest2.present({ kind: "fallthrough", view: "chat" });
    snapshots.length = 0;
    throwPrepare = true;
    expect(() => controller.begin({ serverId: "srv", workspaceId: "ws-3" }, closeNoop)).toThrow(
      "prepare boom",
    );
    throwPrepare = false;
    expect(snapshots).toEqual([null]);
    expect(controller.getPresentation()).toEqual({ covering: false });
    expect(commands.at(-1)).toEqual({ kind: "uncover", switchId: 3, force: true });

    // 3. Cancel in the deferred finish gap forces uncover, emits null, and ends activity.
    controller.begin({ serverId: "srv", workspaceId: "ws-4" }, () => {});
    const dest4 = controller.getOpeningDestination("srv", "ws-4")!;
    dest4.laidOut();
    dest4.present({ kind: "fallthrough", view: "chat" });
    snapshots.length = 0;
    controller.cancel();
    expect(snapshots).toEqual([null]);
    expect(controller.getPresentation()).toEqual({ covering: false });
    expect(controller.isActive()).toBe(false);
    expect(commands.at(-1)).toEqual({ kind: "uncover", switchId: 4, force: true });

    // 4. External navigation and panel selection in the deferred finish gap abandon cleanly.
    controller.begin({ serverId: "srv", workspaceId: "ws-5" }, () => {});
    const dest5 = controller.getOpeningDestination("srv", "ws-5")!;
    dest5.laidOut();
    dest5.present({ kind: "fallthrough", view: "chat" });
    controller.beforeExternalNavigation();
    expect(controller.getPresentation()).toEqual({ covering: false });
    expect(controller.isActive()).toBe(false);

    controller.begin({ serverId: "srv", workspaceId: "ws-6" }, () => {});
    const dest6 = controller.getOpeningDestination("srv", "ws-6")!;
    dest6.laidOut();
    dest6.present({ kind: "fallthrough", view: "chat" });
    controller.select({ target: "file-explorer", revision: 9 });
    expect(controller.getPresentation()).toEqual({ covering: false });
    expect(controller.isActive()).toBe(false);

    // 5. If afterPaint fires before deferred finish and a subscriber starts a new switch,
    // activity stays true for the new switch.
    controller.begin({ serverId: "srv", workspaceId: "ws-7" }, () => {});
    const dest7 = controller.getOpeningDestination("srv", "ws-7")!;
    dest7.laidOut();
    dest7.present({ kind: "fallthrough", view: "chat" });
    let startedOnEmit = false;
    const stopRestart = controller.subscribe(() => {
      if (!startedOnEmit && controller.getSnapshot() === null) {
        startedOnEmit = true;
        controller.begin({ serverId: "srv", workspaceId: "ws-8" }, closeNoop);
      }
    });
    afterPaint.run();
    stopRestart();
    expect(controller.getSnapshot()?.destination.workspaceId).toBe("ws-8");
    expect(controller.isActive()).toBe(true);
    expect(controller.getPresentation()).toEqual({ covering: true });
    controller.cancel();
  });

  it("emits force uncover when begin throws before attempt assignment", () => {
    const commands: SwitchCoverCommand[] = [];
    const close = () => {};
    const controller = createWorkspaceSwitch({
      present() {},
      onCoverCommand: (command) => commands.push(command),
      prepare() {
        throw new Error("boom");
      },
      navigate() {},
      afterPaint: createManualAfterPaintScheduler(),
    });

    expect(() => controller.begin({ serverId: "srv", workspaceId: "ws-1" }, close)).toThrow("boom");
    expect(commands).toEqual([
      { kind: "cover", switchId: 1 },
      { kind: "uncover", switchId: 1, force: true },
    ]);
  });
});
