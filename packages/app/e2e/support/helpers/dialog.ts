import type { Page } from "@playwright/test";

/** Answers the one question `ask` raises and resolves with what it said. */
export async function answerDialog(
  page: Page,
  decision: "accept" | "dismiss",
  ask: () => Promise<unknown>,
): Promise<string> {
  const asked = page.waitForEvent("dialog").then(async (dialog) => {
    const message = dialog.message();
    await dialog[decision]();
    return message;
  });
  await ask();
  return asked;
}
