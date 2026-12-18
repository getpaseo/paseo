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

  const leaves = [...container.querySelectorAll("div")].filter(
    (element) => element.childElementCount === 0,
  );
  expect(leaves).toHaveLength(36);
  const firstAnimations = leaves[0].getAnimations();
  expect(firstAnimations).toHaveLength(1);
  const firstStartTime = firstAnimations[0].startTime;
  for (const leaf of leaves) {
    const animations = leaf.getAnimations();
    expect(animations).toHaveLength(1);
    expect(animations[0].startTime).toBe(firstStartTime);
    expect(animations[0].playState).toBe("running");
  }

  const commitsAfterMount = commits;
  await waitAnimationFrames(6);
  expect(commits).toBe(commitsAfterMount);
});
