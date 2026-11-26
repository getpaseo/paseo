import React, { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { StatusRing } from "@/components/status-ring";
import { STATUS_RING_PERIOD_MS } from "@/components/status-ring/geometry";

// App sources compile against the classic JSX runtime, which expects React on the global.
beforeEach(() => vi.stubGlobal("React", React));

let root: Root;
let container: HTMLDivElement;

beforeEach(() => {
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
});

afterEach(() => {
  act(() => root.unmount());
  container.remove();
});

const OPEN: React.CSSProperties = { width: 20, height: 20 };
const CLOSED: React.CSSProperties = { width: 0, height: 0, overflow: "hidden" };

/** The rotating quarter of the ring rendered in the box with the given test id. */
function rotator(testId: string): Element {
  const box = container.querySelector(`[data-testid="${testId}"]`)!;
  // The frame holds the track, the rotator and the centre dot, in that order.
  return box.firstElementChild!.children[1]!;
}

/** "running", "paused", or undefined when the ring has no animation at all. */
function playState(testId: string): string | undefined {
  return rotator(testId).getAnimations()[0]?.playState;
}

it("a status ring turns only while it can be seen", async () => {
  await act(async () => {
    root.render(
      <>
        <div data-testid="open" style={OPEN}>
          <StatusRing />
        </div>
        <div data-testid="closed" style={CLOSED}>
          <StatusRing />
        </div>
      </>,
    );
  });

  // Observer callbacks arrive with a rendered frame, which a test page gets only now and then.
  await expect.poll(() => playState("open"), { timeout: 3000 }).toBe("running");
  expect(playState("closed")).toBeUndefined();
});

it("a ring starts turning when its container opens, and stops when it closes", async () => {
  await act(async () => {
    root.render(
      <div data-testid="box" style={CLOSED}>
        <StatusRing />
      </div>,
    );
  });
  await expect.poll(() => playState("box"), { timeout: 3000 }).toBeUndefined();

  await act(async () => {
    root.render(
      <div data-testid="box" style={OPEN}>
        <StatusRing />
      </div>,
    );
  });
  await expect.poll(() => playState("box"), { timeout: 3000 }).toBe("running");

  await act(async () => {
    root.render(
      <div data-testid="box" style={CLOSED}>
        <StatusRing />
      </div>,
    );
  });
  await expect.poll(() => playState("box"), { timeout: 3000 }).toBeUndefined();
});

it("a ring mounted mid-flight lands in phase with the rings already turning", async () => {
  await act(async () => {
    root.render(
      <div data-testid="first" style={OPEN}>
        <StatusRing />
      </div>,
    );
  });
  await expect.poll(() => playState("first"), { timeout: 3000 }).toBe("running");

  await act(async () => {
    root.render(
      <>
        <div data-testid="first" style={OPEN}>
          <StatusRing />
        </div>
        <div data-testid="second" style={OPEN}>
          <StatusRing />
        </div>
      </>,
    );
  });
  await expect.poll(() => playState("second"), { timeout: 3000 }).toBe("running");

  // The angle follows the animation's local time: its current time without the delay.
  const angleOf = (testId: string) => {
    const animation = rotator(testId).getAnimations()[0]!;
    const local =
      (animation.currentTime as number) - (animation.effect!.getComputedTiming().delay as number);
    return ((local % STATUS_RING_PERIOD_MS) + STATUS_RING_PERIOD_MS) % STATUS_RING_PERIOD_MS;
  };
  const first = angleOf("first");
  const second = angleOf("second");
  // Both read in the same tick, so only rounding separates their places in the period.
  const distance = Math.abs(second - first);
  expect(Math.min(distance, STATUS_RING_PERIOD_MS - distance)).toBeLessThan(20);
  expect(second).not.toBe(first);
});
