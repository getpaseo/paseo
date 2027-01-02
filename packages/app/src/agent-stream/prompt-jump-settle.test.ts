import { describe, expect, it } from "vitest";
import { createFakeFrames } from "@/test-utils/fake-frames";
import {
  createPromptJumpSettleController,
  PROMPT_JUMP_TOP_INSET_PX,
  type PromptJumpSettleViewport,
} from "./prompt-jump-settle";

interface FakeViewport extends PromptJumpSettleViewport {
  emitUserIntent(): void;
  setTargetTop(itemId: string, top: number | null): void;
  scrollWrites(): number[];
  requestedTargets(): string[];
}

function createFakeViewport(input?: {
  clientHeight?: number;
  scrollHeight?: number;
  scrollTop?: number;
}): FakeViewport {
  const targets = new Map<string, number>();
  const requestedTargets: string[] = [];
  const scrollWrites: number[] = [];
  const userIntentListeners = new Set<() => void>();
  const clientHeight = input?.clientHeight ?? 100;
  const scrollHeight = input?.scrollHeight ?? 1_000;
  const maxScrollTop = scrollHeight - clientHeight;
  let scrollTop = input?.scrollTop ?? 100;
  return {
    measureDistance(itemId) {
      requestedTargets.push(itemId);
      const top = targets.get(itemId);
      return top === undefined ? null : top - PROMPT_JUMP_TOP_INSET_PX;
    },
    scrollTowardTarget(_itemId, distance) {
      const previousScrollTop = scrollTop;
      scrollTop = Math.max(0, Math.min(scrollTop + distance, maxScrollTop));
      const appliedDelta = scrollTop - previousScrollTop;
      for (const [itemId, top] of targets) {
        targets.set(itemId, top - appliedDelta);
      }
      scrollWrites.push(scrollTop);
    },
    isAtScrollEnd() {
      return scrollTop >= maxScrollTop;
    },
    subscribeToUserIntent(listener) {
      userIntentListeners.add(listener);
      return () => userIntentListeners.delete(listener);
    },
    emitUserIntent() {
      for (const listener of userIntentListeners) listener();
    },
    setTargetTop(itemId, top) {
      if (top === null) {
        targets.delete(itemId);
      } else {
        targets.set(itemId, top);
      }
    },
    scrollWrites() {
      return scrollWrites;
    },
    requestedTargets() {
      return requestedTargets;
    },
  };
}

function createController(viewport: FakeViewport, frames: ReturnType<typeof createFakeFrames>) {
  return createPromptJumpSettleController({
    viewport,
    requestFrame: frames.requestFrame,
    cancelFrame: frames.cancelFrame,
  });
}

describe("prompt jump settle", () => {
  it("re-pins the target when geometry shifts between frames", () => {
    const frames = createFakeFrames();
    const viewport = createFakeViewport();
    const controller = createController(viewport, frames);
    viewport.setTargetTop("target", 48);

    controller.start("target");
    frames.runNextFrame();
    viewport.setTargetTop("target", 28);
    frames.runNextFrame();

    expect(viewport.scrollWrites()).toEqual([140, 160]);
  });

  it("succeeds after two consecutive in-position frames", () => {
    const frames = createFakeFrames();
    const viewport = createFakeViewport();
    const controller = createController(viewport, frames);
    viewport.setTargetTop("target", 8);

    controller.start("target");
    frames.runNextFrame();
    frames.runNextFrame();

    expect(controller.isActive()).toBe(false);
  });

  it("succeeds when the target remains below the top at maximum scroll", () => {
    const frames = createFakeFrames();
    const viewport = createFakeViewport({ clientHeight: 100, scrollHeight: 220, scrollTop: 100 });
    const controller = createController(viewport, frames);
    viewport.setTargetTop("target", 50);

    controller.start("target");
    frames.runNextFrame();

    expect({ active: controller.isActive(), writes: viewport.scrollWrites() }).toEqual({
      active: false,
      writes: [120],
    });
  });

  it("aborts on user intent", () => {
    const frames = createFakeFrames();
    const viewport = createFakeViewport();
    const controller = createController(viewport, frames);

    controller.start("target");
    viewport.emitUserIntent();

    expect({ active: controller.isActive(), frames: frames.pendingCount() }).toEqual({
      active: false,
      frames: 0,
    });
  });

  it("expires after its frame budget", () => {
    const frames = createFakeFrames();
    const viewport = createFakeViewport();
    const controller = createController(viewport, frames);

    controller.start("missing");
    for (let frame = 0; frame < 24; frame += 1) frames.runNextFrame();

    expect(controller.isActive()).toBe(false);
  });

  it("cancels the previous target when a newer jump starts", () => {
    const frames = createFakeFrames();
    const viewport = createFakeViewport();
    const controller = createController(viewport, frames);
    viewport.setTargetTop("new", 8);

    controller.start("old");
    controller.start("new");
    frames.runNextFrame();

    expect(viewport.requestedTargets()).toEqual(["new"]);
  });

  it("waits without spending the frame budget while a prior scroll is still pending", () => {
    const frames = createFakeFrames();
    let pending = true;
    const viewport: FakeViewport = {
      ...createFakeViewport(),
      isScrollPending: () => pending,
    };
    const controller = createController(viewport, frames);
    viewport.setTargetTop("target", 8);

    controller.start("target");
    for (let frame = 0; frame < 30; frame += 1) frames.runNextFrame();

    expect(controller.isActive()).toBe(true);
    expect(viewport.requestedTargets()).toEqual([]);

    pending = false;
    frames.runNextFrame();
    frames.runNextFrame();

    expect(controller.isActive()).toBe(false);
    expect(viewport.requestedTargets()).toEqual(["target", "target"]);
  });

  it("reports active transitions without bouncing when a newer jump supersedes an active one", () => {
    const frames = createFakeFrames();
    const viewport = createFakeViewport();
    const transitions: boolean[] = [];
    const controller = createPromptJumpSettleController({
      viewport,
      requestFrame: frames.requestFrame,
      cancelFrame: frames.cancelFrame,
      onActiveChange: (active) => transitions.push(active),
    });
    viewport.setTargetTop("second", 8);

    controller.start("first");
    controller.start("second");
    frames.runNextFrame();
    frames.runNextFrame();
    controller.cancel();

    expect(transitions).toEqual([true, false]);
  });

  it("finishes and releases active state if isScrollPending stays true past the pending-frame cap", () => {
    const frames = createFakeFrames();
    const transitions: boolean[] = [];
    const viewport: FakeViewport = {
      ...createFakeViewport(),
      isScrollPending: () => true,
    };
    const controller = createPromptJumpSettleController({
      viewport,
      requestFrame: frames.requestFrame,
      cancelFrame: frames.cancelFrame,
      onActiveChange: (active) => transitions.push(active),
    });

    controller.start("target");
    let ran = 0;
    while (frames.pendingCount() > 0 && ran < 200) {
      frames.runNextFrame();
      ran += 1;
    }

    expect(controller.isActive()).toBe(false);
    expect(frames.pendingCount()).toBe(0);
    expect(ran).toBeLessThan(200);
    expect(transitions).toEqual([true, false]);
    expect(viewport.requestedTargets()).toEqual([]);
  });
});
