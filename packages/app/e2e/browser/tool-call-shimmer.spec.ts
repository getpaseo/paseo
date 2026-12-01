import type { Locator } from "@playwright/test";
import { test, expect } from "../support/fixtures";
import { gateSecondToolCall } from "../support/helpers/tool-call-gate";
import { expectComposerVisible } from "../support/helpers/composer";
import { openAgentRoute, seedMockAgentWorkspace } from "../support/helpers/mock-agent";

interface ShimmerEvidence {
  durationMs: number;
  endPx: number;
  label: string;
  renderedWidth: number;
  startPx: number;
}

// The band is the shimmer's moving window; its animation carries the sweep it was measured for.
async function readShimmerEvidence(badge: Locator): Promise<ShimmerEvidence> {
  return badge
    .getByTestId("label-shimmer")
    .first()
    .evaluate((shimmer) => {
      const effect = shimmer.firstElementChild?.getAnimations()[0]?.effect;
      if (!(effect instanceof KeyframeEffect)) {
        throw new Error("Expected a running shimmer inside the badge");
      }
      const [startPx, endPx] = effect
        .getKeyframes()
        .map((keyframe) => new DOMMatrix(String(keyframe.transform)).m41);
      return {
        durationMs: Number(effect.getComputedTiming().duration),
        endPx,
        label: shimmer.textContent ?? "",
        renderedWidth: shimmer.getBoundingClientRect().width,
        startPx,
      };
    });
}

test("measures an overview heading that becomes loading after its idle mount", async ({
  page,
}, testInfo) => {
  test.setTimeout(120_000);
  await page.addInitScript(() => {
    localStorage.setItem(
      "@paseo:app-settings",
      JSON.stringify({ chatDisplay: "collapseToolCalls" }),
    );
  });
  const agent = await seedMockAgentWorkspace({
    repoPrefix: "tool-call-shimmer-",
    title: "Tool-call shimmer",
    model: "ten-second-stream",
  });

  try {
    const gate = await gateSecondToolCall(page, agent.agentId);
    await openAgentRoute(page, {
      workspaceId: agent.workspaceId,
      agentId: agent.agentId,
    });
    await expectComposerVisible(page);
    await agent.client.sendAgentMessage(agent.agentId, "Prove the overview shimmer lifecycle.");

    await gate.waitForFirstCompleted();
    const group = page.getByTestId("tool-call-group").first();
    await expect(group).toBeVisible();
    const idleGroupHandle = await group.elementHandle();
    if (!idleGroupHandle) {
      throw new Error("Expected the idle tool-call group to be mounted");
    }
    await expect(group.getByTestId("label-shimmer")).toHaveCount(0);

    await gate.waitForSecondRunning();
    gate.releaseSecondRunning();
    await expect(group.getByTestId("label-shimmer")).not.toHaveCount(0);
    const sameGroupNode = await group.evaluate(
      (node, previous) => node === previous,
      idleGroupHandle,
    );

    await group.click();
    const runningChild = page.getByTestId("tool-call-badge").last();
    await expect(runningChild).toBeVisible();
    const header = await readShimmerEvidence(group);
    const child = await readShimmerEvidence(runningChild);
    const evidence = { sameGroupNode, header, child };
    await testInfo.attach("tool-call-shimmer-evidence", {
      body: JSON.stringify(evidence, null, 2),
      contentType: "application/json",
    });

    expect(sameGroupNode).toBe(true);
    expect(child.endPx).toBeGreaterThan(0);
    expect(
      header.endPx,
      `The retained header rendered ${header.renderedWidth}px wide but its shimmer still ends at ${header.endPx}px`,
    ).toBeGreaterThan(0);
  } finally {
    await agent.cleanup();
  }
});
