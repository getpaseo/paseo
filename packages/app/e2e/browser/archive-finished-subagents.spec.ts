import { PARENT_AGENT_ID_LABEL } from "@getpaseo/protocol/agent-labels";
import { expect } from "@playwright/test";
import { test } from "../support/fixtures";
import { openAgentRoute } from "../support/helpers/mock-agent";
import { seedWorkspace, type SeededWorkspace } from "../support/helpers/seed-client";
import {
  archiveFinishedSubagents,
  archiveSubagentRowOnHover,
  createProviderSubagentArchiveWorkspace,
  expectArchiveFinishedRetry,
  expectManagedSubagentArchived,
  expectManagedSubagentUnarchived,
  expectSubagentRowGone,
  expectSubagentRowsInOrder,
  expectSubagentRowVisible,
  expectSubagentsTrackClosed,
  expectSubagentsWorkingSummary,
  expectZeroArchiveProgressTicker,
  holdManagedSubagentArchiveRequest,
  openSubagentsTrack,
  rejectNextManagedSubagentArchiveRequest,
  seedParentWithSubagent,
  seedSubagent,
  seedSubagentFanOut,
} from "../support/helpers/subagents";

test.describe("Archive finished subagents", () => {
  let workspace: SeededWorkspace;

  test.beforeAll(async () => {
    workspace = await seedWorkspace({ repoPrefix: "archive-finished-subagents-" });
  });

  test.afterAll(async () => {
    await workspace?.cleanup();
  });

  for (const width of [1280, 390]) {
    test(`shows running children before finished history at width ${width}`, async ({ page }) => {
      const finishedTitles = Array.from(
        { length: 12 },
        (_, index) => `Finished child ${index + 1}`,
      );
      const runningTitles = ["Running child 1", "Running child 2"];
      await page.setViewportSize({ width, height: 900 });
      const agents = await seedSubagentFanOut(workspace, {
        parentTitle: "Subagent ordering",
        finishedTitles,
        runningTitles,
      });

      await openAgentRoute(page, { workspaceId: agents.workspaceId, agentId: agents.parent.id });
      await expectSubagentsWorkingSummary(page, runningTitles.length);
      await openSubagentsTrack(page);
      await expectSubagentRowsInOrder(page, {
        leadingTitles: runningTitles,
        finishedTitles,
      });
    });
  }

  test("archives a finished managed child in one frame without a progress ticker and closes the popover", async ({
    page,
  }) => {
    const agents = await seedParentWithSubagent(workspace, {
      parentTitle: "Archive parent",
      childTitle: "Finished child",
    });
    await workspace.client.waitForAgentUpsert(
      agents.child.id,
      (snapshot) => snapshot.status === "idle",
    );

    const archiveGate = await holdManagedSubagentArchiveRequest(page, agents.child.id);
    await openAgentRoute(page, { workspaceId: agents.workspaceId, agentId: agents.parent.id });
    await openSubagentsTrack(page);
    await expectSubagentRowVisible(page, agents.child.id);

    await archiveFinishedSubagents(page);
    await archiveGate.waitForRequest();

    await expectZeroArchiveProgressTicker(page);
    await expectSubagentsTrackClosed(page);
    await expectSubagentRowGone(page, agents.child.id);
    await expectManagedSubagentUnarchived(workspace, agents.child.id);

    archiveGate.release();
    await expectManagedSubagentArchived(workspace, agents.child.id);
  });

  test("keeps an idle child whose own subagent is still running", async ({ page }) => {
    const agents = await seedParentWithSubagent(workspace, {
      parentTitle: "Nested parent",
      childTitle: "Idle child",
    });
    const sibling = await seedSubagent(workspace, {
      parentId: agents.parent.id,
      title: "Finished sibling",
    });
    await openAgentRoute(page, { workspaceId: agents.workspaceId, agentId: agents.parent.id });
    await expect(page.getByTestId("subagents-track-header")).toHaveAttribute(
      "aria-label",
      "2 subagents",
    );
    const grandchild = await workspace.client.createAgent({
      provider: "mock",
      cwd: workspace.repoPath,
      workspaceId: workspace.workspaceId,
      title: "Running grandchild",
      modeId: "load-test",
      model: "five-minute-stream",
      initialPrompt: "stay running",
      labels: { [PARENT_AGENT_ID_LABEL]: agents.child.id },
    });
    await workspace.client.waitForAgentUpsert(
      grandchild.id,
      (snapshot) => snapshot.status === "running",
    );

    await expect(page.getByTestId("subagents-track-header")).toHaveAttribute(
      "aria-label",
      "1 waiting",
    );
    await openSubagentsTrack(page);
    await archiveFinishedSubagents(page);
    await expectManagedSubagentArchived(workspace, sibling.id);
    await expectManagedSubagentUnarchived(workspace, agents.child.id);
    await expectManagedSubagentUnarchived(workspace, grandchild.id);

    await workspace.client.cancelAgent(grandchild.id);
    await workspace.client.waitForAgentUpsert(
      grandchild.id,
      (snapshot) => snapshot.status === "idle",
    );
    await expect(page.getByTestId("subagents-track-header")).toHaveAttribute(
      "aria-label",
      "1 subagent",
    );
    await openSubagentsTrack(page);
    await archiveFinishedSubagents(page);
    await expectManagedSubagentArchived(workspace, agents.child.id);
  });

  test("restores a failed child with an error toast and retries the archive", async ({ page }) => {
    const agents = await seedParentWithSubagent(workspace, {
      parentTitle: "Retry parent",
      childTitle: "Retry child",
    });
    await workspace.client.waitForAgentUpsert(
      agents.child.id,
      (snapshot) => snapshot.status === "idle",
    );

    const rejection = await rejectNextManagedSubagentArchiveRequest(page, agents.child.id);
    await openAgentRoute(page, { workspaceId: agents.workspaceId, agentId: agents.parent.id });
    await openSubagentsTrack(page);
    await expectSubagentRowVisible(page, agents.child.id);

    await archiveFinishedSubagents(page);
    await rejection.waitForRejection();

    await expect(page.getByText("Archive rejected for test")).toBeVisible({ timeout: 10_000 });
    await openSubagentsTrack(page);
    await expectSubagentRowVisible(page, agents.child.id);
    await expectArchiveFinishedRetry(page, 1, 1);

    await archiveFinishedSubagents(page);

    await expectSubagentRowGone(page, agents.child.id);
    await expectManagedSubagentArchived(workspace, agents.child.id);
  });
});

test.describe("Provider subagent archival journeys", () => {
  test("clears mixed Paseo and provider finished rows across reload and second client, and restores when provider resumes running", async ({
    page,
  }) => {
    test.setTimeout(90_000);
    const ctx = await createProviderSubagentArchiveWorkspace(page);
    const secondPage = await page.context().newPage();
    try {
      const paseoChild = await seedSubagent(ctx.workspace, {
        parentId: ctx.parentAgentId,
        title: "Finished Paseo child",
      });
      await ctx.workspace.client.waitForAgentUpsert(
        paseoChild.id,
        (snapshot) => snapshot.status === "idle",
      );

      await ctx.sendPrompt("spawn-mixed");
      await openAgentRoute(secondPage, {
        workspaceId: ctx.workspace.workspaceId,
        agentId: ctx.parentAgentId,
      });

      await test.step("verify mixed Paseo + provider rows on both clients", async () => {
        await openSubagentsTrack(page);
        await expect(page.getByRole("menuitem", { name: "Finished Paseo child" })).toBeVisible();
        await expect(page.getByRole("menuitem", { name: "Finished provider child" })).toBeVisible();
        await expect(page.getByRole("menuitem", { name: "Running provider child" })).toBeVisible();

        await openSubagentsTrack(secondPage);
        await expect(
          secondPage.getByRole("menuitem", { name: "Finished provider child" }),
        ).toBeVisible();
        await expect(
          secondPage.getByRole("menuitem", { name: "Finished Paseo child" }),
        ).toBeVisible();
      });

      await test.step("Archive finished clears both finished rows with zero ticker and syncs to second client", async () => {
        await archiveFinishedSubagents(page);
        await expectZeroArchiveProgressTicker(page);

        await expect(page.getByRole("menuitem", { name: "Finished Paseo child" })).toHaveCount(0);
        await expect(page.getByRole("menuitem", { name: "Finished provider child" })).toHaveCount(
          0,
        );
        await expect(page.getByRole("menuitem", { name: "Running provider child" })).toBeVisible();

        await expect(
          secondPage.getByRole("menuitem", { name: "Finished Paseo child" }),
        ).toHaveCount(0);
        await expect(
          secondPage.getByRole("menuitem", { name: "Finished provider child" }),
        ).toHaveCount(0);
        await expect(
          secondPage.getByRole("menuitem", { name: "Running provider child" }),
        ).toBeVisible();
      });

      await test.step("both archived rows stay gone after full page reload", async () => {
        await page.reload();
        await openSubagentsTrack(page);
        await expect(page.getByRole("menuitem", { name: "Finished Paseo child" })).toHaveCount(0);
        await expect(page.getByRole("menuitem", { name: "Finished provider child" })).toHaveCount(
          0,
        );
        await expect(page.getByRole("menuitem", { name: "Running provider child" })).toBeVisible();
      });

      await test.step("provider resuming archived child as running makes it reappear in the track", async () => {
        await ctx.sendPrompt("resume-finished");
        await expect(page.getByRole("menuitem", { name: "Finished provider child" })).toBeVisible({
          timeout: 15_000,
        });
      });
    } finally {
      await secondPage.close();
      await ctx.cleanup();
    }
  });

  test("per-row hover Archive hides provider child durably while open tab stays readable across reload, and nested track supports Archive finished", async ({
    page,
  }) => {
    test.setTimeout(90_000);
    const ctx = await createProviderSubagentArchiveWorkspace(page);
    try {
      await ctx.sendPrompt("spawn-nested");
      const parentSubagentRow = page.getByRole("menuitem", { name: "Parent provider child" });

      await test.step("open nested provider subagent and archive its finished grandchild via nested track", async () => {
        await openSubagentsTrack(page);
        await expect(parentSubagentRow).toBeVisible();
        await parentSubagentRow.click();

        const panel = page.getByTestId("provider-subagent-panel");
        await expect(panel).toBeVisible();
        await expect(panel).toContainText("Parent provider child transcript");

        await panel.getByTestId("subagents-track-header").click();
        await expect(
          page.getByRole("menuitem", { name: "Nested finished grandchild" }),
        ).toBeVisible();
        await archiveFinishedSubagents(page);
        await expect(
          page.getByRole("menuitem", { name: "Nested finished grandchild" }),
        ).toHaveCount(0);
        await expect(panel.getByTestId("subagents-track-header")).toHaveCount(0);
      });

      await test.step("per-row hover Archive hides parent provider child without confirm dialog while its open tab stays readable", async () => {
        let dialogOpened = false;
        const onDialog = () => {
          dialogOpened = true;
        };
        page.once("dialog", onDialog);

        await page.getByTestId("parent-agent-callout-open").click();
        await openSubagentsTrack(page);

        const rowTestId = await parentSubagentRow.getAttribute("data-testid");
        if (!rowTestId) throw new Error("Missing subagents track row testID");
        const childId = rowTestId.replace("subagents-track-row-", "");
        await archiveSubagentRowOnHover(page, childId);

        expect(dialogOpened).toBe(false);
        await expectSubagentRowGone(page, childId);

        await page.getByRole("button", { name: "Parent provider child" }).click();
        const panel = page.getByTestId("provider-subagent-panel");
        await expect(panel).toContainText("Parent provider child transcript");
      });

      await test.step("archived provider subagent tab hydrates its title and transcript after reload while track remains clear", async () => {
        await page.reload();
        await expect(page.getByRole("button", { name: "Parent provider child" })).toBeVisible({
          timeout: 30_000,
        });
        const panel = page.getByTestId("provider-subagent-panel");
        await expect(panel).toContainText("Parent provider child transcript");
        await expect(panel.getByTestId("subagents-track-header")).toHaveCount(0);

        await page.getByTestId("parent-agent-callout-open").click();
        await expect(page.getByTestId("subagents-track-header")).toHaveCount(0);
      });
    } finally {
      await ctx.cleanup();
    }
  });
});
