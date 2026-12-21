import { describe, expect, it } from "vitest";
import {
  createPanelPositionSink,
  PANEL_SLIDE_DURATION_MS,
  samplePanelPosition,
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

  it("drops a queued position that arrives after a newer inline one", () => {
    const { surface, calls } = createRecordingSurface();
    const apply = createPanelPositionSink(surface, () => {});

    apply({ seq: 3, from: 0, to: -1, startMs: 0 });
    apply({ seq: 2, from: -0.2, to: -0.2, startMs: 0 });
    apply({ seq: 3, from: 0, to: -1, startMs: 0 });

    expect(calls).toEqual(["slide -1"]);
  });
});
