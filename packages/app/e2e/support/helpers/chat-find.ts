import { expect, type Page } from "@playwright/test";

export function chatFindQuery(page: Page) {
  return page.getByRole("textbox", { name: "Find in pane", exact: true });
}

export function chatFindStatus(page: Page) {
  return page.getByRole("status", { name: "Find matches" });
}

export async function openChatFind(page: Page) {
  await page.getByTestId("assistant-message").filter({ visible: true }).last().click();
  await page.keyboard.press("ControlOrMeta+f");
  await expect(chatFindQuery(page)).toBeFocused();
}

export async function closeChatFind(page: Page) {
  await chatFindQuery(page).press("Escape");
  await expect(chatFindQuery(page)).toHaveCount(0);
  await expect
    .poll(() =>
      page.evaluate(() =>
        Array.from(CSS.highlights.keys()).filter((key) => key.startsWith("paseo-chat-find-")),
      ),
    )
    .toEqual([]);
}

/** The one match Chat Find marks, inside the visible part of the chat. */
export async function expectChatFindHighlight(page: Page, text: string) {
  await expect
    .poll(() =>
      page.evaluate(() => {
        const entries = Array.from(CSS.highlights.entries()).filter(([name]) =>
          name.startsWith("paseo-chat-find-"),
        );
        const texts: string[] = [];
        for (const [, highlight] of entries) {
          for (const range of highlight) texts.push(range.toString());
        }
        return texts;
      }),
    )
    .toEqual([text]);
  await expect
    .poll(() =>
      page.evaluate(() => {
        const entry = Array.from(CSS.highlights.entries()).find(([name]) =>
          name.startsWith("paseo-chat-find-"),
        );
        const range = entry && Array.from(entry[1])[0];
        if (!(range instanceof Range)) return false;
        const rect = range.getBoundingClientRect();
        const row = range.startContainer.parentElement?.closest(
          '[data-testid="agent-chat-scroll"]',
        );
        const viewport = row?.getBoundingClientRect();
        return (
          !!viewport && rect.height > 0 && rect.bottom > viewport.top && rect.top < viewport.bottom
        );
      }),
    )
    .toBe(true);
}

/** Nothing clips or covers the match: the point in its middle lands on the text holding it. */
export async function expectChatFindHighlightUncovered(page: Page) {
  await expect
    .poll(() =>
      page.evaluate(() => {
        const entry = Array.from(CSS.highlights.entries()).find(([name]) =>
          name.startsWith("paseo-chat-find-"),
        );
        const range = entry && Array.from(entry[1])[0];
        if (!(range instanceof Range)) return false;
        const rect = range.getBoundingClientRect();
        const hit = document.elementFromPoint(
          rect.left + rect.width / 2,
          rect.top + rect.height / 2,
        );
        return !!hit && !!range.startContainer.parentElement?.contains(hit);
      }),
    )
    .toBe(true);
}

/** The find bar floats over the chat, so a match it scrolls to lands below it. */
export async function expectChatFindHighlightBelowBar(page: Page) {
  const barBottom = async () => {
    const box = await chatFindQuery(page).boundingBox();
    return box ? box.y + box.height : Number.POSITIVE_INFINITY;
  };
  await expect
    .poll(async () => {
      const matchTop = await page.evaluate(() => {
        const entry = Array.from(CSS.highlights.entries()).find(([name]) =>
          name.startsWith("paseo-chat-find-"),
        );
        const range = entry && Array.from(entry[1])[0];
        return range instanceof Range ? range.getBoundingClientRect().top : 0;
      });
      return matchTop - (await barBottom());
    })
    .toBeGreaterThan(0);
}

/** A jump made with the find bar open comes to rest with the prompt's row under the bar. */
export async function expectPromptLandedBelowFindBar(page: Page, prompt: string) {
  const row = page
    .locator('[data-testid="agent-chat-scroll"]:visible')
    .first()
    .locator("[data-history-row-id]")
    .filter({ hasText: prompt });
  await expect
    .poll(async () => {
      const [bar, box] = await Promise.all([chatFindQuery(page).boundingBox(), row.boundingBox()]);
      if (!bar || !box) return false;
      const gap = box.y - (bar.y + bar.height);
      return gap > 0 && gap < 24;
    })
    .toBe(true);
}
