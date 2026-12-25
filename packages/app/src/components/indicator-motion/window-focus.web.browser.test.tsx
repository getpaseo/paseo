import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, expect, it, vi } from "vitest";
import { StatusRing } from "@/components/status-ring/index.web";

let root: Root | null = null;

afterEach(() => {
  act(() => root?.unmount());
  root = null;
  document.body.innerHTML = "";
  vi.restoreAllMocks();
});

function setWindowFocus(focused: boolean) {
  vi.spyOn(document, "hasFocus").mockReturnValue(focused);
  act(() => {
    window.dispatchEvent(new Event(focused ? "focus" : "blur"));
  });
}

function runningLoops(container: HTMLElement): Animation[] {
  return container.getAnimations({ subtree: true }).filter((loop) => loop.playState === "running");
}

it("holds a visible ring while the window does not have focus", () => {
  setWindowFocus(true);
  const container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
  act(() => root!.render(<StatusRing />));
  expect(runningLoops(container)).toHaveLength(1);

  setWindowFocus(false);
  expect(document.visibilityState).toBe("visible");
  expect(runningLoops(container)).toHaveLength(0);

  setWindowFocus(true);
  expect(runningLoops(container)).toHaveLength(1);
});
