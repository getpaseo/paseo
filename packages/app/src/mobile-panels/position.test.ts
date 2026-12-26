import { describe, expect, it } from "vitest";
import {
  arrivePanelPosition,
  createPanelPositionSink,
  PANEL_SLIDE_DURATION_MS,
  samplePanelPosition,
  type PanelPosition,
  type PanelPositionSurface,
} from "./position";

function createRecordingSurface() {
  const calls: string[] = [];
  const finishes: (() => void)[] = [];
  const surface: PanelPositionSurface = {
    set: (position) => calls.push(`set ${position}`),
    slide: (to, onFinished) => {
      calls.push(`slide ${to}`);
      finishes.push(onFinished);
    },
  };
  return { surface, calls, finishes };
}

describe("panel position", () => {
  it("derives a slide's live position from its curve, and rests at its ends", () => {
    const slide = { seq: 1, from: 0, to: -1, startMs: 1_000 };
    const midway = samplePanelPosition(slide, 1_000 + PANEL_SLIDE_DURATION_MS / 2);

    expect(samplePanelPosition(slide, 1_000)).toBe(0);
    // The curve eases out: halfway through the time, the drawer is most of the way there.
    expect(midway).toBeLessThan(-0.7);
    expect(midway).toBeGreaterThan(-0.9);
    expect(samplePanelPosition(slide, 1_000 + PANEL_SLIDE_DURATION_MS * 3)).toBe(-1);
  });

  it("sets held positions, slides moving ones and reports the slide that finished", () => {
    const { surface, calls, finishes } = createRecordingSurface();
    const arrived: number[] = [];
    const apply = createPanelPositionSink(surface, (seq) => arrived.push(seq));

    apply({ seq: 1, from: -0.4, to: -0.4, startMs: 0 });
    apply({ seq: 2, from: -0.4, to: -1, startMs: 0 });
    finishes[0]();

    expect(calls).toEqual(["set -0.4", "slide -1"]);
    expect(arrived).toEqual([2]);
  });

  it("rests only the current slide when a replaced one reports completion late", () => {
    const { surface, finishes } = createRecordingSurface();
    let position: PanelPosition = { seq: 1, from: 0, to: -1, startMs: 0 };
    const apply = createPanelPositionSink(surface, (seq) => {
      position = arrivePanelPosition(position, seq);
    });
    apply(position);
    position = { seq: 2, from: -0.5, to: 0, startMs: 0 };
    apply(position);

    finishes[0]();
    expect(position).toEqual({ seq: 2, from: -0.5, to: 0, startMs: 0 });

    finishes[1]();
    expect(position).toEqual({ seq: 2, from: 0, to: 0, startMs: 0 });
  });

  it("drops a queued position that arrives after a newer inline one", () => {
    const { surface, calls } = createRecordingSurface();
    const apply = createPanelPositionSink(surface, () => {});

    apply({ seq: 3, from: 0, to: -1, startMs: 0 });
    apply({ seq: 2, from: -0.2, to: -0.2, startMs: 0 });
    apply({ seq: 3, from: 0, to: -1, startMs: 0 });

    expect(calls).toEqual(["slide -1"]);
  });

  it("skips redundant held sets at the current position while still stopping in-flight slides", () => {
    const { surface, calls, finishes } = createRecordingSurface();
    const apply = createPanelPositionSink(surface, () => {}, 0);

    // Already held at initialPosition (0) -> skipped.
    apply({ seq: 1, from: 0, to: 0, startMs: 0 });
    expect(calls).toEqual([]);

    // Moving to a new held position writes once, then skips duplicates.
    apply({ seq: 2, from: -0.5, to: -0.5, startMs: 0 });
    apply({ seq: 3, from: -0.5, to: -0.5, startMs: 0 });
    expect(calls).toEqual(["set -0.5"]);

    // Snapping to the slide's target while still in flight must call set to stop the animation.
    apply({ seq: 4, from: -0.5, to: -1, startMs: 0 });
    apply({ seq: 5, from: -1, to: -1, startMs: 0 });
    expect(calls).toEqual(["set -0.5", "slide -1", "set -1"]);

    // A stale slide completion firing after seq 5 must not corrupt the held position.
    finishes[0]();
    apply({ seq: 6, from: -1, to: -1, startMs: 0 });
    expect(calls).toEqual(["set -0.5", "slide -1", "set -1"]);

    // Once a slide finishes naturally at its destination, a redundant held set at that anchor skips.
    apply({ seq: 7, from: -1, to: 0, startMs: 0 });
    finishes[1]();
    apply({ seq: 8, from: 0, to: 0, startMs: 0 });
    expect(calls).toEqual(["set -0.5", "slide -1", "set -1", "slide 0"]);
  });
});
