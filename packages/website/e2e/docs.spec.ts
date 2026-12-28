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

test("reads one product's docs at a time, deep-links collapsible reference entries, and copies a page", async ({
  page,
}) => {
  await recordClipboard(page);
  await openDoc(page, "/docs/cli");

  await test.step("shows Paseo's pages with the current one marked", async () => {
    await expect(productSwitcher(page)).toHaveAccessibleName("Product: Paseo");
    await expect(sidebar(page).getByRole("link", { name: "The CLI" })).toHaveAttribute(
      "aria-current",
      "page",
    );
    await expect(sidebar(page).getByRole("link", { name: "Plugin quickstart" })).toBeVisible();
    await expect(
      sidebar(page).getByRole("link", { name: "TypeScript SDK", exact: true }),
    ).toBeVisible();
    await expect(
      sidebar(page).getByRole("link", { name: "TypeScript SDK API", exact: true }),
    ).toBeVisible();
    await expect(sidebar(page).getByRole("link", { name: "Trigger YAML reference" })).toHaveCount(
      0,
    );
  });

  await test.step("works the 2-product menu from the keyboard", async () => {
    await productSwitcher(page).press("Enter");
    await expect(page.getByRole("menuitemradio")).toHaveCount(2);
    await expect(product(page, "Paseo")).toBeFocused();
    await expect(product(page, "Paseo")).toHaveAttribute("aria-checked", "true");

    await page.keyboard.press("Escape");
    await expect(page.getByRole("menu")).toHaveCount(0);
    await expect(productSwitcher(page)).toBeFocused();
  });

  await test.step("auto-expands collapsible CLI and MCP reference entries on hash navigation and copies anchor links", async () => {
    await openDoc(page, "/docs/reference/cli#paseo-schedule");
    const entry = page.locator("details#paseo-schedule");
    await expect(entry).toHaveAttribute("open", "");
    await expect(entry).toContainText("--no-archive-on-finish");

    const stateBefore = await page.evaluate(() => window.history.state);
    const anchor = entry.getByRole("link", { name: "Link to this section" });
    await anchor.click();
    await expect(entry).toHaveAttribute("open", "");
    expect(await copiedText(page)).toContain("/docs/reference/cli#paseo-schedule");
    expect(await page.evaluate(() => window.history.state)).toEqual(stateBefore);

    await openDoc(page, "/docs/reference/mcp#create_schedule");
    const mcpEntry = page.locator("details#create_schedule");
    await expect(mcpEntry).toHaveAttribute("open", "");
    await expect(mcpEntry).toContainText("archiveOnFinish");
  });

  await test.step("keeps the right outline, omits empty eyebrow on opening pages, and redirects legacy paths and fragments", async () => {
    await openDoc(page, "/docs");
    await expectDoc(page, "/docs", "What is Paseo");
    await expect(page.getByRole("navigation", { name: "On this page" })).toBeVisible();
    // No eyebrow paragraph (empty or otherwise) precedes the H1 on unheaded opening pages.
    await expect(page.getByRole("main").locator("p:empty")).toHaveCount(0);
    await expect(page.getByRole("main").locator("h1, p").first()).toHaveRole("heading");

    // Legacy URLs and fragments redirect cleanly in both English and Simplified Chinese.
    const response = await page.goto("/docs/connectivity");
    expect(response?.status()).toBe(200);
    await expect(page).toHaveURL(/\/docs\/server\/remote-access$/);

    await openDoc(page, "/docs/cli?source=guide#running-agents");
    await expect(page).toHaveURL(/\/docs\/reference\/cli\?source=guide#paseo-run$/);
    await expect(page.locator("details#paseo-run")).toHaveAttribute("open", "");

    await openDoc(page, "/zh-CN/docs/cli#running-agents");
    await expect(page).toHaveURL(/\/zh-CN\/docs\/reference\/cli#paseo-run$/);
    await expect(page.locator("details#paseo-run")).toHaveAttribute("open", "");

    await openDoc(page, "/docs/browser-tools#interacting");
    await expect(page).toHaveURL(/\/docs\/reference\/mcp#browser-tools$/);
  });

  await test.step("opens Hub at its first page with only Hub pages", async () => {
    await productSwitcher(page).click();
    await product(page, "Hub Agents triggered by events").click();

    await expectDoc(page, "/docs/hub", "Hub");
    await expect(productSwitcher(page)).toHaveAccessibleName("Product: Hub");
    await expect(sidebar(page).getByRole("link", { name: "Trigger YAML reference" })).toBeVisible();
    await expect(sidebar(page).getByRole("link", { name: "CLI commands" })).toHaveCount(0);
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
      await expect(sidebar(page).getByRole("link", { name: "The CLI" })).toBeInViewport();

      await productSwitcher(page).tap();
      await product(page, "Hub Agents triggered by events").tap();

      await expectDoc(page, "/docs/hub", "Hub");
      await expect(
        sidebar(page).getByRole("link", { name: "Trigger YAML reference" }),
      ).toBeVisible();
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
      await sidebar(page).getByRole("link", { name: "Quickstart" }).tap();

      await expect(page).toHaveURL(/\/docs\/hub\/quickstart$/);
      await expect(sidebar(page)).toHaveCount(0);
    });

    await test.step("keeps deep-linked reference entries visible below the sticky mobile header", async () => {
      await openDoc(page, "/docs/reference/cli#paseo-schedule");
      const entry = page.locator("details#paseo-schedule");
      await expect(entry).toHaveAttribute("open", "");
      const headerBox = await page.locator("header").first().boundingBox();
      const summaryBox = await entry.locator("summary").boundingBox();
      expect(headerBox).not.toBeNull();
      expect(summaryBox).not.toBeNull();
      expect(summaryBox!.y).toBeGreaterThanOrEqual(headerBox!.y + headerBox!.height - 1);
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
    await product(page, "Hub Agents triggered by events").tap();

    await expect(page).toHaveURL(/\/docs\/hub$/);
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
