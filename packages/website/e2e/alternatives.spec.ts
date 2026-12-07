import { expect, test, type Page } from "./fixtures";

async function openClaudeDesktopComparison(page: Page): Promise<void> {
  await page.goto("/alternatives/claude-desktop");
}

function claudeDesktopFeature(page: Page, feature: string) {
  return page
    .getByRole("table")
    .filter({ has: page.getByRole("columnheader", { name: "Claude Desktop", exact: true }) })
    .getByRole("row")
    .filter({ has: page.getByRole("cell", { name: feature, exact: true }) })
    .getByRole("cell")
    .nth(2);
}

test("shows documented capabilities in the Claude Desktop comparison", async ({ page }) => {
  await openClaudeDesktopComparison(page);

  await expect
    .soft(claudeDesktopFeature(page, "Agent orchestration"))
    .toHaveText("Yes (Code tab subagents and messaging between sessions)");
  await expect
    .soft(claudeDesktopFeature(page, "Plan usage"))
    .toHaveText("Yes (usage ring below the Code tab prompt)");
  await expect
    .soft(claudeDesktopFeature(page, "Telemetry"))
    .toHaveText("Claude Code metrics are on by default with the Claude API");
});
