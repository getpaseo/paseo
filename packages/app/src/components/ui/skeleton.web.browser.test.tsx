import React, { act, Profiler } from "react";
import { createRoot, type Root } from "react-dom/client";
import { View, type ViewStyle } from "react-native";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { SidebarAgentListSkeleton } from "@/components/sidebar-agent-list-skeleton";
import { SkeletonPulse, useSkeletonPulse } from "./skeleton.web";

const SHAPE_STYLE_A: ViewStyle = { width: 80, height: 12 };
const SHAPE_STYLE_B: ViewStyle = { width: 40, height: 12 };

let root: Root | null = null;
let commits = 0;

function recordCommit() {
  commits += 1;
}

beforeEach(() => {
  commits = 0;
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

function PairedSkeletonShapes({ showSecond }: { showSecond: boolean }) {
  const pulse = useSkeletonPulse();
  return (
    <View>
      <View testID="skeleton-shape-a">
        <SkeletonPulse pulse={pulse} style={SHAPE_STYLE_A} />
      </View>
      {showSecond ? (
        <View testID="skeleton-shape-b">
          <SkeletonPulse pulse={pulse} style={SHAPE_STYLE_B} />
        </View>
      ) : null}
    </View>
  );
}

it("drives paired SkeletonPulse targets on the compositor in lockstep without React commits", async () => {
  const container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
  act(() => {
    root!.render(
      <Profiler id="paired-skeleton" onRender={recordCommit}>
        <PairedSkeletonShapes showSecond={false} />
      </Profiler>,
    );
  });

  const shapeA = container.querySelector('[data-testid="skeleton-shape-a"] > div');
  expect(shapeA).not.toBeNull();
  const animationsA = shapeA!.getAnimations();
  expect(animationsA).toHaveLength(1);
  expect(animationsA[0].playState).toBe("running");

  // Mount the second shape after several frames so an unshared ("own") loop would start at a later step.
  await waitAnimationFrames(3);
  act(() => {
    root!.render(
      <Profiler id="paired-skeleton" onRender={recordCommit}>
        <PairedSkeletonShapes showSecond />
      </Profiler>,
    );
  });

  const shapeB = container.querySelector('[data-testid="skeleton-shape-b"] > div');
  expect(shapeB).not.toBeNull();
  const animationsB = shapeB!.getAnimations();
  expect(animationsB).toHaveLength(1);
  expect(animationsB[0].playState).toBe("running");
  expect(animationsB[0].startTime).toBe(animationsA[0].startTime);

  const commitsAfterMount = commits;
  await waitAnimationFrames(6);
  expect(commits).toBe(commitsAfterMount);
});

it("drives production SidebarAgentListSkeleton without extra React commits", async () => {
  const container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
  act(() => {
    root!.render(
      <Profiler id="sidebar-skeleton" onRender={recordCommit}>
        <SidebarAgentListSkeleton />
      </Profiler>,
    );
  });

  const animations = [...container.querySelectorAll("div")].flatMap((element) =>
    element.getAnimations(),
  );
  expect(animations.length).toBeGreaterThanOrEqual(2);
  for (const animation of animations) {
    expect(animation.playState).toBe("running");
  }

  const commitsAfterMount = commits;
  await waitAnimationFrames(6);
  expect(commits).toBe(commitsAfterMount);
});
