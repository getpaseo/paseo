import React, { act, Profiler } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { SidebarAgentListSkeleton } from "@/components/sidebar-agent-list-skeleton";
import { INDICATOR_STEP_MS } from "@/components/indicator-motion/steps";
import { PrActivitySkeleton } from "@/git/pull-request-panel/activity-skeleton";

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

function waitNextIndicatorStep(): Promise<void> {
  const initialTime = Number(document.timeline.currentTime ?? 0);
  return new Promise((resolve) => {
    function step() {
      const elapsed = Number(document.timeline.currentTime ?? 0) - initialTime;
      if (elapsed >= INDICATOR_STEP_MS) {
        resolve();
        return;
      }
      requestAnimationFrame(step);
    }
    requestAnimationFrame(step);
  });
}

function collectLeafAnimations(rootElement: Element): Animation[] {
  const leaves = [...rootElement.querySelectorAll("div")].filter(
    (element) => element.childElementCount === 0,
  );
  expect(leaves.length).toBeGreaterThanOrEqual(2);
  const animations: Animation[] = [];
  for (const leaf of leaves) {
    const running = leaf.getAnimations();
    expect(running).toHaveLength(1);
    expect(running[0].playState).toBe("running");
    animations.push(running[0]);
  }
  return animations;
}

it("drives production skeletons on the compositor with shared phase and zero extra React commits", async () => {
  const container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
  act(() => {
    root!.render(
      <Profiler id="production-skeletons" onRender={recordCommit}>
        <SidebarAgentListSkeleton />
      </Profiler>,
    );
  });

  const sidebarRoot = container.querySelector('[data-testid="sidebar-agent-list-skeleton"]');
  expect(sidebarRoot).not.toBeNull();
  const sidebarAnimations = collectLeafAnimations(sidebarRoot!);
  const sharedStartTime = sidebarAnimations[0].startTime;
  for (const animation of sidebarAnimations) {
    expect(animation.startTime).toBe(sharedStartTime);
  }

  // Wait at least one full indicator step on document.timeline so an unshared loop would drift steps even on >60Hz displays.
  await waitNextIndicatorStep();
  act(() => {
    root!.render(
      <Profiler id="production-skeletons" onRender={recordCommit}>
        <SidebarAgentListSkeleton />
        <PrActivitySkeleton />
      </Profiler>,
    );
  });

  const activityRoot = container.querySelector('[data-testid="pr-pane-activity-skeleton"]');
  expect(activityRoot).not.toBeNull();
  const activityAnimations = collectLeafAnimations(activityRoot!);
  for (const animation of activityAnimations) {
    expect(animation.startTime).toBe(sharedStartTime);
  }

  const commitsAfterMount = commits;
  await waitNextIndicatorStep();
  expect(commits).toBe(commitsAfterMount);
});
