import { expect } from "@playwright/test";
import { expectComposerText } from "./support/composer.mjs";

const prompt = "Reply with COMPACT_OK only.";

export async function runCompactComposerRegression(page) {
  const composer = page
    .getByRole("textbox", { name: "Message agent..." })
    .filter({ visible: true });
  await expect(page.getByRole("button", { name: /Switch tabs/ })).toBeVisible();

  await composer.fill(prompt);
  await composer.press("Shift+Enter");
  await expectComposerText(composer, `${prompt}\n`);

  await composer.press("Enter");
  await expectComposerText(composer, "");
  await expect(page.getByTestId("user-message").filter({ hasText: prompt })).toBeVisible();
}
