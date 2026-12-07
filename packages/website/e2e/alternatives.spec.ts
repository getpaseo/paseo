import { expect, test, type Page } from "./fixtures";

async function openClaudeDesktopComparison(page: Page, locale: "" | "/zh-CN" = ""): Promise<void> {
  await page.goto(`${locale}/alternatives/claude-desktop`);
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

test("shows documented capabilities in the Simplified Chinese comparison", async ({ page }) => {
  await openClaudeDesktopComparison(page, "/zh-CN");

  await expect
    .soft(claudeDesktopFeature(page, "Agent 编排"))
    .toHaveText("是（Code 标签页中的子 Agent 和跨会话消息）");
  await expect
    .soft(claudeDesktopFeature(page, "套餐用量"))
    .toHaveText("是（Code 标签页提示输入框下方的用量环）");
  await expect
    .soft(claudeDesktopFeature(page, "遥测"))
    .toHaveText("使用 Claude API 时，Claude Code 指标默认开启");
});
