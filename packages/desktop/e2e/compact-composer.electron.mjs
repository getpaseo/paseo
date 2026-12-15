import { expect } from "@playwright/test";

const prompt = "Reply with COMPACT_OK only.";

export async function runCompactComposerRegression(page) {
  const composer = page
    .getByRole("textbox", { name: "Message agent..." })
    .filter({ visible: true });
  await expect(page.getByRole("button", { name: /Switch tabs/ })).toBeVisible();

  await composer.fill(prompt);
  await composer.press("Shift+Enter");
  await expect(composer).toHaveValue(`${prompt}\n`);

  await composer.press("Enter");
  await expect(composer).toHaveValue("");
  await expect(page.getByTestId("user-message").filter({ hasText: prompt })).toBeVisible();
}
