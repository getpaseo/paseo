import type { UsageReportEntry } from "@getpaseo/protocol/messages";
import { expect, test } from "../support/fixtures";
import { openModelPicker, seedModelProvider } from "../support/helpers/agent-profiles";
import { expectComposerVisible } from "../support/helpers/composer";
import { clickNewChat, gotoWorkspace } from "../support/helpers/launcher";
import { seedWorkspace } from "../support/helpers/seed-client";
import { installUsageReportsFixture } from "../support/helpers/usage-reports";

const ICON = '<svg viewBox="0 0 24 24"><circle cx="12" cy="12" r="8" fill="currentColor"/></svg>';

// A custom provider whose usage the host attributes to it alone.
const TEAM = {
  id: "mock-team",
  label: "Mock Team",
  models: [{ id: "team-fast", label: "Team fast", description: "Team quick pass" }],
};
const OTHER = {
  id: "mock-other",
  label: "Mock Other",
  models: [{ id: "other-fast", label: "Other fast", description: "Other quick pass" }],
};

function report(input: {
  account: string;
  providers: string[];
  windows: Array<{ id: string; label: string; shortLabel: string; usedPct: number }>;
}): UsageReportEntry {
  return {
    id: `claude:${input.account}`,
    account: { label: input.account },
    fetchedAt: "2026-01-01T00:00:00.000Z",
    sourceId: "claude",
    sourceLabel: "Claude",
    icon: ICON,
    providers: input.providers,
    report: {
      status: "available",
      planLabel: "Max",
      windows: input.windows.map((window) => ({ ...window, summary: true })),
    },
  };
}

const REPORTS = [
  report({
    account: "team",
    providers: [TEAM.id],
    windows: [
      { id: "five_hour", label: "Session", shortLabel: "5h", usedPct: 4 },
      { id: "weekly", label: "Weekly", shortLabel: "wk", usedPct: 83 },
    ],
  }),
];

test.describe("Model picker provider usage", () => {
  test("hovering a provider shows its accounts' usage; a provider without usage shows none", async ({
    page,
  }, testInfo) => {
    const team = await seedModelProvider(TEAM);
    const other = await seedModelProvider(OTHER);
    const workspace = await seedWorkspace({ repoPrefix: "model-picker-usage-" });
    await installUsageReportsFixture(page, { lists: [REPORTS] });

    try {
      await gotoWorkspace(page, workspace.workspaceId);
      await clickNewChat(page);
      await expectComposerVisible(page);
      await openModelPicker(page);

      const picker = page.getByTestId("combobox-desktop-container");
      const teamRow = picker.getByTestId(`model-provider-${TEAM.id}`);
      await expect(teamRow).toBeVisible({ timeout: 30_000 });
      const restingBox = await teamRow.boundingBox();

      await teamRow.hover();
      const card = page.getByTestId("provider-usage-card");
      await expect(card).toBeVisible();
      await expect(card.getByText("Claude", { exact: true })).toBeVisible();
      await expect(card.getByText("team", { exact: true })).toBeVisible();
      await expect(card.getByText("83% used")).toBeVisible();
      await expect(card.getByText("4% used")).toBeVisible();
      // The pointer can cross onto the card and stay there.
      await card.hover();
      await expect(card).toBeVisible();
      // The card sits beside the rail, outside the popover, so it never covers the model list.
      const cardBox = (await card.boundingBox())!;
      const pickerBox = (await picker.boundingBox())!;
      expect(cardBox.x + cardBox.width).toBeLessThanOrEqual(pickerBox.x + 1);
      await expect(card).toHaveCSS("opacity", "1");
      await page.screenshot({ path: testInfo.outputPath("provider-usage-hover.png") });
      // Hovering does not move or resize the row under the pointer.
      expect(await teamRow.boundingBox()).toEqual(restingBox);
      // On a mouse-driven layout the usage lives in the card, not the row.
      await expect(teamRow).not.toContainText("83%");

      await picker.getByTestId(`model-provider-${OTHER.id}`).hover();
      await expect(card).toHaveCount(0);
    } finally {
      await workspace.cleanup();
      await other.restore();
      await team.restore();
    }
  });

  test("a compact layout shows a provider's usage inline, since it cannot hover", async ({
    page,
  }, testInfo) => {
    const team = await seedModelProvider(TEAM);
    const other = await seedModelProvider(OTHER);
    const workspace = await seedWorkspace({ repoPrefix: "model-picker-usage-compact-" });
    await installUsageReportsFixture(page, { lists: [REPORTS] });

    try {
      await gotoWorkspace(page, workspace.workspaceId);
      await clickNewChat(page);
      await expectComposerVisible(page);
      await page.setViewportSize({ width: 390, height: 800 });
      await expectComposerVisible(page);
      await page.getByTestId("combined-model-selector").filter({ visible: true }).first().click();
      // Compact opens the agent settings sheet; its Model row opens the model page.
      await page.getByTestId("agent-controls-model").click();

      const detail = page.getByTestId(`model-provider-${TEAM.id}-detail`);
      await expect(detail).toHaveText("5h 4% · wk 83%", { timeout: 30_000 });
      await expect(page.getByTestId(`model-provider-${OTHER.id}-detail`)).toHaveCount(0);
      await page.screenshot({ path: testInfo.outputPath("provider-usage-compact.png") });
    } finally {
      await workspace.cleanup();
      await other.restore();
      await team.restore();
    }
  });
});
