import { expect, type Locator, type Page } from "@playwright/test";
import { test } from "../support/fixtures";
import { openAgentRoute, seedMockAgentWorkspace } from "../support/helpers/mock-agent";
import {
  chooseQuestionOption,
  expectQuestionOptionSelected,
  expectQuestionPrimaryActionEnabled,
  waitForQuestionPrompt,
} from "../support/helpers/questions";

const VIEWPORTS = [
  { name: "desktop 1280x720", width: 1280, height: 720 },
  { name: "125% zoom 1024x576", width: 1024, height: 576 },
  { name: "phone 375x667", width: 375, height: 667 },
];

async function expectInsideChat(page: Page, target: Locator, what: string) {
  const chat = await page
    .locator('[data-testid="agent-chat-scroll"]:visible')
    .first()
    .boundingBox();
  const box = await target.boundingBox();
  if (!chat || !box) throw new Error(`${what} or the chat area is not rendered`);
  expect(box.y, `${what} starts below the top of the chat`).toBeGreaterThanOrEqual(chat.y - 1);
  expect(box.y + box.height, `${what} ends above the bottom of the chat`).toBeLessThanOrEqual(
    chat.y + chat.height + 1,
  );
}

test.describe("Question card in a short chat", () => {
  for (const viewport of VIEWPORTS) {
    test(`keeps the question and its buttons on screen at ${viewport.name}`, async ({ page }) => {
      test.setTimeout(180_000);
      await page.setViewportSize({
        width: viewport.width,
        height: viewport.height,
      });
      const session = await seedMockAgentWorkspace({
        repoPrefix: "question-card-viewport-",
        title: "Question card viewport e2e",
        initialPrompt: "Emit synthetic questions with long previews.",
      });
      try {
        await openAgentRoute(page, session);
        await waitForQuestionPrompt(page, 120_000);
        const card = page.getByTestId("question-form-card").first();
        await expectInsideChat(
          page,
          card.getByTestId("question-form-current-question"),
          "the question",
        );
        await expectInsideChat(page, card.getByTestId("question-form-dismiss"), "Dismiss");
        await expectInsideChat(page, card.getByTestId("question-form-primary-action"), "Submit");

        // The last option sits below the fold of the card body, and answering it still works.
        await chooseQuestionOption(page, "Single page");
        await expectQuestionOptionSelected(page, "Single page");
        await expectQuestionPrimaryActionEnabled(page, "Submit");
        await expectInsideChat(page, card.getByTestId("question-form-primary-action"), "Submit");
      } finally {
        await session.cleanup();
      }
    });
  }
});
