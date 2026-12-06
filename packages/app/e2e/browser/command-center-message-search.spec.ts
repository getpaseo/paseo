import { expect, test, type Page } from "../support/fixtures";
import { openAgentRoute, seedMockAgentWorkspace } from "../support/helpers/mock-agent";
import {
  openCommandCenterWithShortcut,
  selectCommandCenterTab,
} from "../support/helpers/command-center";

const NEEDLE = "orchid-launch-codename";
const TURN_COUNT = 45;
const NEEDLE_TURN = 3;

function highlightedTexts(page: Page) {
  return page.evaluate(() => {
    const texts: string[] = [];
    for (const [name, highlight] of CSS.highlights.entries()) {
      if (!name.startsWith("paseo-chat-find-")) continue;
      for (const range of highlight) texts.push(range.toString());
    }
    return texts;
  });
}

test("a message result opens its session on that message, without the find widget", async ({
  page,
}, testInfo) => {
  test.setTimeout(240_000);
  const target = await seedMockAgentWorkspace({
    repoPrefix: "message-search-target-",
    title: "Release checklist",
    featureValues: { mockAssistantResponse: "Done. The checklist item is handled." },
  });
  const other = await seedMockAgentWorkspace({
    repoPrefix: "message-search-other-",
    title: "Somewhere else",
    initialPrompt: "Unrelated work",
  });
  try {
    for (let index = 1; index <= TURN_COUNT; index++) {
      const prompt =
        index === NEEDLE_TURN
          ? `Pin the ${NEEDLE} before the store build`
          : `Checklist item ${index}`;
      await target.client.sendAgentMessage(target.agentId, prompt);
      await target.client.waitForFinish(target.agentId, 15_000);
    }
    await other.client.waitForFinish(other.agentId, 15_000);
    // Start in another session, as a user searching from wherever they are.
    await openAgentRoute(page, other);
    await expect(page.getByText("Unrelated work", { exact: true })).toBeVisible();

    await openCommandCenterWithShortcut(page);
    const panel = page.getByTestId("command-center-panel");
    await selectCommandCenterTab(panel, "Messages");
    await panel.getByTestId("command-center-input").fill(NEEDLE);
    const result = panel.getByTestId(`command-center-message-row-${target.agentId}`);
    await expect(result).toHaveCount(1);
    await expect(result.getByTestId("command-center-message-preview")).toHaveText(
      `Pin the ${NEEDLE} before the store build`,
    );
    await expect(result.getByTestId("command-center-message-subtitle")).toHaveText(
      /^Release checklist · /,
    );
    await page.screenshot({ path: testInfo.outputPath("message-search-results.png") });
    await result.click();

    await expect(panel).not.toBeVisible();
    await expect(page).toHaveURL(new RegExp(target.workspaceId));
    const landed = page.getByText(`Pin the ${NEEDLE} before the store build`, { exact: true });
    await expect(landed).toBeInViewport();
    // The session did not open at its end: the newest prompt is out of view.
    await expect(
      page.getByText(`Checklist item ${TURN_COUNT}`, { exact: true }),
    ).not.toBeInViewport();
    await expect.poll(() => highlightedTexts(page)).toEqual([NEEDLE]);
    await expect(page.getByRole("textbox", { name: "Find in pane", exact: true })).toHaveCount(0);
    await page.screenshot({ path: testInfo.outputPath("message-search-landed.png") });

    // The mark is brief; the message stays where the jump put it.
    await expect.poll(() => highlightedTexts(page), { timeout: 10_000 }).toEqual([]);
    await expect(landed).toBeInViewport();
    await expect(page.getByRole("textbox", { name: "Find in pane", exact: true })).toHaveCount(0);
  } finally {
    await other.cleanup();
    await target.cleanup();
  }
});
