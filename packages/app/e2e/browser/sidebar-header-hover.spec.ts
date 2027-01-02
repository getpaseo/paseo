import { expect } from "@playwright/test";
import { test } from "../support/fixtures";
import { gotoAppShell } from "../support/helpers/app";

test("sidebar header row feedback preserves colors, pointer activation, and keyboard activation", async ({
  page,
}) => {
  await page.setViewportSize({ width: 1440, height: 1000 });
  await gotoAppShell(page);
  await page.getByTestId("sidebar-settings").filter({ visible: true }).first().click();
  const button = page.getByTestId("settings-back-to-workspace");
  await expect(button).toBeVisible();

  const colors = () =>
    button.evaluate((element) => {
      const row = element.parentElement!;
      const content = element.nextElementSibling!;
      const label = content.lastElementChild!;
      const icon = content.querySelector("svg")!;
      return {
        fill: getComputedStyle(row).backgroundColor,
        pressFill: getComputedStyle(element).backgroundColor,
        label: getComputedStyle(label).color,
        icon: getComputedStyle(icon).stroke,
      };
    });

  await page.mouse.move(900, 350);
  const resting = await colors();
  await button.evaluate((element) => {
    let count = 0;
    const observer = new MutationObserver((changes) => {
      count += changes.length;
    });
    observer.observe(element.parentElement!, { attributes: true, subtree: true });
    Reflect.set(window, "__paseoNavHoverMutations", () => {
      observer.disconnect();
      return count;
    });
  });

  for (let index = 0; index < 8; index++) {
    await button.hover();
    await expect.poll(async () => (await colors()).fill).not.toBe(resting.fill);
    await expect.poll(async () => (await colors()).label).not.toBe(resting.label);
    await expect.poll(async () => (await colors()).icon).not.toBe(resting.icon);
    await page.mouse.move(900, 350);
    await expect.poll(colors).toEqual(resting);
  }
  const mutations = await page.evaluate(() => Reflect.get(window, "__paseoNavHoverMutations")());
  console.log(
    JSON.stringify({ action: "settings-back-hover", cycles: 8, attributeMutations: mutations }),
  );

  expect(mutations).toBe(0);

  await button.hover();
  const hover = await colors();
  await page.mouse.down();
  await expect.poll(async () => (await colors()).pressFill).not.toBe(hover.pressFill);
  await page.mouse.up();
  await expect(page).not.toHaveURL(/\/settings/);

  await page.getByTestId("sidebar-settings").filter({ visible: true }).first().click();
  await button.focus();
  await page.keyboard.press("Enter");
  await expect(page).not.toHaveURL(/\/settings/);
});
