import { expect, it } from "vitest";
import {
  createInitialDrawDistanceExpansion,
  type DrawDistanceStage,
} from "./initial-draw-distance";

function mountDrawDistanceController(options?: { initialStage?: DrawDistanceStage }) {
  let nextId = 0;
  const pending = new Map<number, () => void>();
  const stages: DrawDistanceStage[] = [];
  const controller = createInitialDrawDistanceExpansion(
    {
      requestFrame(callback) {
        const id = ++nextId;
        pending.set(id, callback);
        return id;
      },
      cancelFrame(id) {
        pending.delete(id);
      },
    },
    (stage) => stages.push(stage),
    options,
  );
  function advanceFrame() {
    const callbacks = [...pending.values()];
    pending.clear();
    for (const callback of callbacks) callback();
  }
  return { controller, stages, advanceFrame, pendingCount: () => pending.size };
}

it("expands from initial to idle after two frame callbacks once eligible", () => {
  const { controller, stages, advanceFrame } = mountDrawDistanceController();
  controller.schedule();
  advanceFrame();
  expect(stages).toEqual([]);
  advanceFrame();
  expect(stages).toEqual(["idle"]);
});

it("promotes immediately to scroll on drag from idle and stays in scroll after drag ends", () => {
  const { controller, stages, advanceFrame } = mountDrawDistanceController();
  controller.schedule();
  advanceFrame();
  advanceFrame();
  expect(stages).toEqual(["idle"]);

  controller.beginScroll();
  expect(stages).toEqual(["idle", "scroll"]);

  controller.endScroll();
  advanceFrame();
  advanceFrame();
  expect(stages).toEqual(["idle", "scroll"]);
});

it.each([0, 1])(
  "promotes directly from initial to scroll on drag after %i idle frames without emitting idle",
  (elapsed) => {
    const { controller, stages, advanceFrame } = mountDrawDistanceController();
    controller.schedule();
    if (elapsed === 1) advanceFrame();

    controller.beginScroll();
    expect(stages).toEqual(["scroll"]);

    advanceFrame();
    advanceFrame();
    expect(stages).toEqual(["scroll"]);

    controller.endScroll();
    advanceFrame();
    advanceFrame();
    expect(stages).toEqual(["scroll"]);
  },
);

it("collapses idle reserve to initial when sidebar opens and restores idle when it closes", () => {
  const { controller, stages, advanceFrame } = mountDrawDistanceController();
  const stop = controller.schedule();
  advanceFrame();
  advanceFrame();
  expect(stages).toEqual(["idle"]);

  stop();
  controller.collapse();
  expect(stages).toEqual(["idle", "initial"]);

  // Stays collapsed while sidebar remains open.
  advanceFrame();
  advanceFrame();
  expect(stages).toEqual(["idle", "initial"]);

  // Sidebar closes without switching: restores idle reserve after two frames.
  controller.schedule();
  advanceFrame();
  expect(stages).toEqual(["idle", "initial"]);
  advanceFrame();
  expect(stages).toEqual(["idle", "initial", "idle"]);
});

it("collapses scroll reserve to initial when sidebar opens and restores idle when it closes", () => {
  const { controller, stages, advanceFrame } = mountDrawDistanceController();
  const stop = controller.schedule();
  advanceFrame();
  advanceFrame();
  controller.beginScroll();
  controller.endScroll();
  expect(stages).toEqual(["idle", "scroll"]);

  stop();
  controller.collapse();
  expect(stages).toEqual(["idle", "scroll", "initial"]);

  controller.schedule();
  advanceFrame();
  advanceFrame();
  expect(stages).toEqual(["idle", "scroll", "initial", "idle"]);
});

it("starts at idle without scheduling extra expansion frames, promotes on scroll, and still collapses for sidebar", () => {
  const { controller, stages, advanceFrame, pendingCount } = mountDrawDistanceController({
    initialStage: "idle",
  });

  const stop = controller.schedule();
  expect(pendingCount()).toBe(0);
  expect(stages).toEqual([]);

  controller.beginScroll();
  expect(stages).toEqual(["scroll"]);

  stop();
  controller.collapse();
  expect(stages).toEqual(["scroll", "initial"]);

  controller.endScroll();
  controller.schedule();
  expect(pendingCount()).toBe(1);
  advanceFrame();
  advanceFrame();
  expect(stages).toEqual(["scroll", "initial", "idle"]);
});

it("cancels a pending idle expansion when collapsing before it fires without emitting a redundant stage", () => {
  const { controller, stages, advanceFrame } = mountDrawDistanceController();
  const stop = controller.schedule();
  advanceFrame();
  stop();
  controller.collapse();
  advanceFrame();
  expect(stages).toEqual([]);

  controller.schedule();
  advanceFrame();
  advanceFrame();
  expect(stages).toEqual(["idle"]);
});

it("keeps an ineligible list at initial during a scroll and promotes once it becomes eligible while scrolling", () => {
  const { controller, stages, advanceFrame } = mountDrawDistanceController();
  controller.beginScroll();
  expect(stages).toEqual([]);
  advanceFrame();
  advanceFrame();
  expect(stages).toEqual([]);

  const stop = controller.schedule();
  expect(stages).toEqual(["scroll"]);

  stop();
  controller.collapse();
  controller.endScroll();
  advanceFrame();
  advanceFrame();
  expect(stages).toEqual(["scroll", "initial"]);
});
