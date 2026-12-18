import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { View } from "react-native";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { SkeletonPulse, useSkeletonPulse } from "./skeleton.web";

let root: Root | null = null;

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
});

afterEach(() => {
  act(() => root?.unmount());
  root = null;
  document.body.innerHTML = "";
  vi.unstubAllGlobals();
});

function waitAnimationFrames(count: number): Promise<void> {
  return new Promise((resolve) => {
    let remaining = count;
    function step() {
      remaining -= 1;
      if (remaining <= 0) {
        resolve();
        return;
      }
      requestAnimationFrame(step);
    }
    requestAnimationFrame(step);
  });
}

const WIDE_SKELETON_STYLE = { width: 80, height: 12 };
const NARROW_SKELETON_STYLE = { width: 40, height: 12 };

it("drives skeleton pulse on the compositor with shared phase and zero extra React renders", async () => {
  let renderCount = 0;

  function SampleSkeleton() {
    renderCount += 1;
    const pulse = useSkeletonPulse();
    return (
      <View>
        <SkeletonPulse pulse={pulse} style={WIDE_SKELETON_STYLE} />
        <SkeletonPulse pulse={pulse} style={NARROW_SKELETON_STYLE} />
      </View>
    );
  }

  const container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
  act(() => {
    root!.render(<SampleSkeleton />);
  });

  const leaves = [...container.querySelectorAll("div")].filter(
    (element) => element.childElementCount === 0,
  );
  expect(leaves).toHaveLength(2);
  const animations = leaves.flatMap((element) => element.getAnimations());
  expect(animations).toHaveLength(2);
  expect(animations[0].startTime).toBe(animations[1].startTime);
  expect(animations[0].playState).toBe("running");

  const initialRenders = renderCount;
  await waitAnimationFrames(5);
  expect(renderCount).toBe(initialRenders);
});
