import React, { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { StatusRing } from "@/components/status-ring";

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
const boxes: [testId: string, style: React.CSSProperties][] = [
  ["open", OPEN],
  ["closed", CLOSED],
];

/** The rotating quarter of the ring rendered in the box with the given test id. */
function rotator(testId: string): Element {
  const box = container.querySelector(`[data-testid="${testId}"]`)!;
  // The frame holds the track, the rotator and the centre dot, in that order.
  return box.firstElementChild!.children[1]!;
}

function playStates(): (string | undefined)[] {
  return boxes.map(([testId]) => rotator(testId).getAnimations()[0]?.playState);
}

it("a status ring turns only while it can be seen", async () => {
  await act(async () => {
    root.render(
      <>
        {boxes.map(([testId, style]) => (
          <div key={testId} data-testid={testId} style={style}>
            <StatusRing />
          </div>
        ))}
      </>,
    );
  });

  // Observer callbacks arrive with a rendered frame, which a test page gets only now and then.
  await expect.poll(() => playStates(), { timeout: 3000 }).toEqual(["running", "paused"]);
});

it("a ring resumes when its container opens", async () => {
  await act(async () => {
    root.render(
      <div data-testid="box" style={CLOSED}>
        <StatusRing />
      </div>,
    );
  });
  await expect
    .poll(() => rotator("box").getAnimations()[0]?.playState, { timeout: 3000 })
    .toBe("paused");

  await act(async () => {
    root.render(
      <div data-testid="box" style={OPEN}>
        <StatusRing />
      </div>,
    );
  });
  await expect
    .poll(() => rotator("box").getAnimations()[0]?.playState, { timeout: 3000 })
    .toBe("running");
});
