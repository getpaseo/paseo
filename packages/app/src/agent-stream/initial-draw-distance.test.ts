import { expect, it } from "vitest";
import { createInitialDrawDistanceExpansion } from "./initial-draw-distance";

function mountInitialBuffer() {
  let nextId = 0;
  const pending = new Map<number, () => void>();
  const expansions: number[] = [];
  const buffer = createInitialDrawDistanceExpansion(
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
    (distance) => expansions.push(distance),
  );
  function schedule() {
    return buffer.schedule(expansions.at(-1) ?? 100);
  }
  function advanceFrame() {
    const callbacks = [...pending.values()];
    pending.clear();
    for (const callback of callbacks) callback();
  }
  return { buffer: { ...buffer, schedule }, expansions, advanceFrame, pending };
}

it("waits two frames after each committed distance before growing the reserve", () => {
  const { buffer, expansions, advanceFrame } = mountInitialBuffer();
  for (const distance of [500, 1000, 2000]) {
    const cleanup = buffer.schedule();
    advanceFrame();
    expect(expansions).not.toContain(distance);
    advanceFrame();
    expect(expansions.at(-1)).toBe(distance);
    advanceFrame();
    cleanup();
  }
  expect(expansions).toEqual([500, 1000, 2000]);
});

it("pauses mid-expansion for the sidebar and drops pending frames on unmount", () => {
  const { buffer, expansions, advanceFrame, pending } = mountInitialBuffer();
  const first = buffer.schedule();
  advanceFrame();
  advanceFrame();
  first();
  const cover = buffer.schedule();
  advanceFrame();
  cover();
  advanceFrame();
  expect(expansions).toEqual([500]);
  const unmount = buffer.schedule();
  advanceFrame();
  advanceFrame();
  expect(expansions).toEqual([500, 1000]);
  unmount();
  const cleanup = buffer.schedule();
  advanceFrame();
  cleanup();
  expect(pending.size).toBe(0);
});

it.each([0, 1])(
  "leaves initial draw distance in place during a gesture after %i frames",
  (elapsed) => {
    const { buffer, expansions, advanceFrame } = mountInitialBuffer();
    buffer.schedule();
    if (elapsed === 1) advanceFrame();

    buffer.pauseForScroll();
    advanceFrame();
    advanceFrame();
    expect(expansions).toEqual([]);

    buffer.resumeAfterScroll();
    advanceFrame();
    expect(expansions).toEqual([]);
    advanceFrame();
    expect(expansions).toEqual([500]);
  },
);

it("cancels a covered reveal and schedules again when it is eligible", () => {
  const { buffer, expansions, advanceFrame } = mountInitialBuffer();
  const cancel = buffer.schedule();
  advanceFrame();
  cancel();
  advanceFrame();
  expect(expansions).toEqual([]);

  buffer.schedule();
  advanceFrame();
  advanceFrame();
  expect(expansions).toEqual([500]);
});

it("keeps a covered list at its initial draw distance when a gesture ends", () => {
  const { buffer, expansions, advanceFrame } = mountInitialBuffer();
  buffer.pauseForScroll();
  const cover = buffer.schedule();
  advanceFrame();
  advanceFrame();
  expect(expansions).toEqual([]);

  cover();
  buffer.resumeAfterScroll();
  advanceFrame();
  advanceFrame();
  expect(expansions).toEqual([]);
});
