import { copiedText, expect, recordClipboard, test, waitForHydration, type Page } from "./fixtures";

function sidebar(page: Page) {
  return page.getByRole("navigation", { name: /^(Docs|文档)$/ });
}

function productSwitcher(page: Page) {
  return page.getByRole("button", { name: /^(Product: |产品：)/ });
}

function product(page: Page, name: string) {
  return page.getByRole("menuitemradio", { name });
}

async function openDoc(page: Page, path: string) {
  await page.goto(path);
  await waitForHydration(page);
}

async function expectDoc(page: Page, path: string, heading: string) {
  await expect(page).toHaveURL(new RegExp(`${path}$`));
  // The heading starts with its "#" anchor.
  await expect(page.getByRole("heading", { level: 1 })).toHaveText(new RegExp(`${heading}$`));
}

test("reads one product's docs at a time and copies a page", async ({ page }) => {
  await recordClipboard(page);
  await openDoc(page, "/docs/cli");

  await test.step("shows Core's pages with the current one marked", async () => {
    await expect(productSwitcher(page)).toHaveAccessibleName("Product: Core");
    await expect(sidebar(page).getByRole("link", { name: "CLI reference" })).toHaveAttribute(
      "aria-current",
      "page",
    );
    await expect(sidebar(page).getByRole("link", { name: "Trigger YAML reference" })).toHaveCount(
      0,
    );
  });

  await test.step("works the product menu from the keyboard", async () => {
    await productSwitcher(page).press("Enter");
    await expect(page.getByRole("menuitemradio")).toHaveCount(4);
    await expect(product(page, "Core")).toBeFocused();
    await expect(product(page, "Core")).toHaveAttribute("aria-checked", "true");

    await page.keyboard.press("Escape");
    await expect(page.getByRole("menu")).toHaveCount(0);
    await expect(productSwitcher(page)).toBeFocused();
  });

  await test.step("opens another product at its first page with only its pages", async () => {
    await productSwitcher(page).click();
    await product(page, "Hub Agents triggered by events").click();

    await expectDoc(page, "/docs/hub", "Hub");
    await expect(productSwitcher(page)).toHaveAccessibleName("Product: Hub");
    await expect(sidebar(page).getByRole("link", { name: "Trigger YAML reference" })).toBeVisible();
    await expect(sidebar(page).getByRole("link", { name: "CLI reference" })).toHaveCount(0);
  });

  await test.step("names where a page sits above its title", async () => {
    await sidebar(page).getByRole("link", { name: "Webhooks" }).click();

    await expectDoc(page, "/docs/hub/triggers/webhooks", "Inbound webhooks");
    await expect(page.getByRole("main").getByRole("paragraph").first()).toHaveText("Hub/Triggers");
  });

  await test.step("copies the page as Markdown", async () => {
    await page.getByRole("button", { name: "Copy page" }).click();

    await expect(page.getByRole("button", { name: "Copied" })).toBeVisible();
    expect(await copiedText(page)).toContain("# Inbound webhooks");
  });

  await test.step("offers the Markdown file behind the chevron", async () => {
    const more = page.getByRole("button", { name: "More copy options" });
    await more.click();
    await expect(page.getByRole("menuitem", { name: "Copy as markdown" })).toBeFocused();
    await expect(page.getByRole("menuitem", { name: "View as markdown" })).toHaveAttribute(
      "href",
      "/docs/hub/triggers/webhooks.md",
    );

    await page.keyboard.press("Escape");
    await expect(page.getByRole("menu")).toHaveCount(0);
    await expect(more).toBeFocused();
  });

  await test.step("keeps the product when the language changes", async () => {
    await page.getByRole("button", { name: "Language: English" }).click();
    await page.getByRole("menuitemradio", { name: /简体中文/ }).click();

    await expect(page).toHaveURL(/\/zh-CN\/docs\/hub\/triggers\/webhooks$/);
    await expect(productSwitcher(page)).toHaveAccessibleName("产品：Hub");
    await expect(page.getByRole("main").getByRole("paragraph").first()).toHaveText("Hub/触发器");
    await expect(page.getByRole("button", { name: "复制页面" })).toBeVisible();
  });
});

test.describe("on a phone", () => {
  test.use({ viewport: { width: 390, height: 844 }, hasTouch: true });

  test("browses and switches products from the drawer", async ({ page }) => {
    const openMenu = page.getByRole("button", { name: "Open menu" });
    await openDoc(page, "/docs/cli");

    await test.step("switches product without leaving the drawer", async () => {
      await openMenu.tap();
      await expect(sidebar(page).getByRole("link", { name: "CLI reference" })).toBeInViewport();

      await productSwitcher(page).tap();
      await product(page, "Plugins Extend the app").tap();

      await expectDoc(page, "/docs/plugins", "Plugin quickstart");
      await expect(sidebar(page).getByRole("link", { name: "API reference" })).toBeVisible();
      // The menu fades out for 150 ms; reopening it mid-fade can leave the old one in the page.
      await expect(page.getByRole("menu")).toHaveCount(0);
    });

    await test.step("closes the product menu before the drawer on Escape", async () => {
      await productSwitcher(page).press("Enter");
      await page.keyboard.press("Escape");
      await expect(page.getByRole("menu")).toHaveCount(0);
      await expect(sidebar(page)).toBeVisible();

      await page.keyboard.press("Escape");
      await expect(sidebar(page)).toHaveCount(0);
      await expect(openMenu).toBeFocused();
    });

    await test.step("closes the drawer on the chosen page", async () => {
      await openMenu.tap();
      await sidebar(page).getByRole("link", { name: "Publishing" }).tap();

      await expect(page).toHaveURL(/\/docs\/plugins\/publishing$/);
      await expect(sidebar(page)).toHaveCount(0);
    });
  });
});

test.describe("on a short landscape phone", () => {
  test.use({ viewport: { width: 568, height: 320 }, hasTouch: true });

  test("reaches the last product in the menu", async ({ page }) => {
    await openDoc(page, "/docs/cli");

    await page.getByRole("button", { name: "Open menu" }).tap();
    await productSwitcher(page).tap();
    await expect(page.getByRole("menu")).toBeInViewport({ ratio: 1 });
    await product(page, "TypeScript SDK Drive Paseo from code").tap();

    await expect(page).toHaveURL(/\/docs\/sdk$/);
  });
});

test.describe("without JavaScript", () => {
  test.use({ javaScriptEnabled: false });

  test("links from one product's docs to the others", async ({ page }) => {
    await page.goto("/docs/cli");

    await page.getByRole("list", { name: "Products" }).getByRole("link", { name: "Hub" }).click();

    await expect(page).toHaveURL(/\/docs\/hub$/);
    await expect(sidebar(page).getByRole("link", { name: "Trigger YAML reference" })).toBeVisible();
  });
});
