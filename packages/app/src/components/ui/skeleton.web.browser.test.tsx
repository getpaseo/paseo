import React, { act, Profiler } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { SidebarAgentListSkeleton } from "@/components/sidebar-agent-list-skeleton";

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

it("drives production skeleton shapes on the compositor with zero extra React commits", async () => {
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
  expect(animations.length).toBeGreaterThan(0);
  const firstStartTime = animations[0].startTime;
  for (const animation of animations) {
    expect(animation.startTime).toBe(firstStartTime);
    expect(animation.playState).toBe("running");
  }

  const commitsAfterMount = commits;
  await waitAnimationFrames(6);
  expect(commits).toBe(commitsAfterMount);
});
