import { expect, test } from "../support/fixtures";
import { openAgentRoute, seedMockAgentWorkspace } from "../support/helpers/mock-agent";

test("inline code wraps after Chinese punctuation without splitting settings", async ({ page }) => {
  const agent = await seedMockAgentWorkspace({
    repoPrefix: "inline-code-wrap-",
    title: "Inline code wrapping",
    initialPrompt: "Show the settings.",
    featureValues: {
      mockAssistantResponse:
        "- **Check A**：`config.json` 已落盘，`WORKER_NODES=3`、`NUM_GPUS=16`、`BATCH_SIZE=960`、`NUM_STEPS=70`、`PRECISION_BF16=1`、`CACHE_RECOMPUTE=0`、`MAX_OFFLOAD_LAYERS=40`",
    },
  });
  try {
    await agent.client.waitForAgentUpsert(
      agent.agentId,
      (snapshot) => snapshot.status === "idle",
      30_000,
    );
    await openAgentRoute(page, agent);
    const item = page.getByRole("listitem").filter({ hasText: "MAX_OFFLOAD_LAYERS" });
    await expect(item).toBeVisible();
    await page.evaluate(() => document.fonts.ready);
    const layout = await item.evaluate((row) => {
      row.style.width = "640px";
      const code = Array.from(row.querySelectorAll("code"));
      return {
        overflow: row.scrollWidth - row.clientWidth,
        fragments: code.map((token) => token.getClientRects().length),
        firstLine: code[0].offsetTop === code[1].offsetTop,
      };
    });
    expect(layout).toEqual({ overflow: 0, fragments: Array(8).fill(1), firstLine: true });
  } finally {
    await agent.cleanup();
  }
});
