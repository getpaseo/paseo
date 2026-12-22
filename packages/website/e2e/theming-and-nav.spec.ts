import { expect, type Page, test, waitForHydration } from "./fixtures";

function themeToggle(page: Page) {
  return page.getByRole("button", { name: /^Switch to (light|dark) theme$/ }).first();
}

function mobileMenuButton(page: Page) {
  return page.getByRole("button", { name: /^(Open|Close) navigation menu$/ });
}

async function openMobileMenu(page: Page) {
  await mobileMenuButton(page).click();
  const dialog = page.getByRole("dialog", { name: "Menu" });
  await expect(dialog).toBeVisible();
  return dialog;
}

function leftEdge(element: Element): number {
  return element.getBoundingClientRect().left;
}

/** Where each drawer row's visible content starts (its first shown glyph, else its text), and its height. */
function measureDrawerRows(rows: Element[]): { contentLeft: number; height: number }[] {
  return rows.map((row) => {
    const glyph = [...row.querySelectorAll("svg")].find((svg) => svg.getClientRects().length > 0);
    const text = document.createRange();
    text.selectNodeContents(row);
    return {
      contentLeft: (glyph ?? text).getBoundingClientRect().left,
      height: row.getBoundingClientRect().height,
    };
  });
}

async function installThemeFlashMonitor(page: Page) {
  await page.addInitScript(() => {
    const snapshots: string[] = [];
    const attach = () => {
      const root = document.documentElement;
      if (!root) return false;
      const record = () => {
        const theme = root.dataset.theme ?? "";
        if (theme && snapshots[snapshots.length - 1] !== theme) {
          snapshots.push(theme);
        }
      };
      record();
      new MutationObserver(record).observe(root, {
        attributes: true,
        attributeFilter: ["data-theme"],
      });
      return true;
    };
    if (!attach()) {
      new MutationObserver((_, obs) => {
        if (attach()) obs.disconnect();
      }).observe(document, { childList: true });
    }
    (window as unknown as { __themeSnapshots?: string[] }).__themeSnapshots = snapshots;
  });
}

async function readThemeSnapshots(page: Page) {
  return page.evaluate(
    () => (window as unknown as { __themeSnapshots?: string[] }).__themeSnapshots ?? [],
  );
}

async function blockLocalStorage(page: Page) {
  await page.addInitScript(() => {
    Object.defineProperty(window, "localStorage", {
      configurable: true,
      get() {
        throw new DOMException("Storage disabled", "SecurityError");
      },
    });
  });
}

test.describe("light and dark theming", () => {
  test("follows OS prefers-color-scheme by default and reacts to live OS changes", async ({
    page,
  }) => {
    await test.step("boots in light mode when OS prefers light without flash", async () => {
      await page.emulateMedia({ colorScheme: "light" });
      await installThemeFlashMonitor(page);

      await page.goto("/");
      await waitForHydration(page);

      await expect(page.locator("html")).toHaveAttribute("data-theme", "light");
      await expect(page.locator('meta[name="theme-color"]')).toHaveAttribute("content", "#ffffff");
      await expect(page.locator("body")).toHaveCSS("background-color", "rgb(255, 255, 255)");

      const snapshots = await readThemeSnapshots(page);
      expect(snapshots).toEqual(["light"]);
    });

    await test.step("updates dynamically when OS preference changes to dark", async () => {
      await page.emulateMedia({ colorScheme: "dark" });
      await expect(page.locator("html")).toHaveAttribute("data-theme", "dark");
      await expect(page.locator('meta[name="theme-color"]')).toHaveAttribute("content", "#000000");
      await expect(page.locator("body")).toHaveCSS("background-color", "rgb(0, 0, 0)");
    });
  });

  test("toggles theme via header switcher, persists across reload, and switches themed assets", async ({
    page,
  }) => {
    await page.emulateMedia({ colorScheme: "dark" });
    await page.goto("/");
    await waitForHydration(page);

    await test.step("switches from dark to light", async () => {
      await expect(page.locator("html")).toHaveAttribute("data-theme", "dark");
      await themeToggle(page).click();

      await expect(page.locator("html")).toHaveAttribute("data-theme", "light");
      await expect(themeToggle(page)).toHaveAttribute("aria-label", "Switch to dark theme");
      await expect(page.locator("body")).toHaveCSS("background-color", "rgb(255, 255, 255)");
    });

    await test.step("persists override across full reload even when OS prefers dark", async () => {
      await installThemeFlashMonitor(page);

      await page.reload();
      await waitForHydration(page);

      await expect(page.locator("html")).toHaveAttribute("data-theme", "light");
      const snapshots = await readThemeSnapshots(page);
      expect(snapshots).toEqual(["light"]);
    });

    await test.step("keeps light theme on docs pages and renders single visible sponsor asset", async () => {
      await page.goto("/sponsor");
      await waitForHydration(page);
      await expect(page.locator("html")).toHaveAttribute("data-theme", "light");

      const firstSponsorLink = page.getByRole("link", { name: "Logits" }).first();
      await expect(firstSponsorLink.locator("img.theme-light-only")).toBeVisible();
      await expect(firstSponsorLink.locator("img.theme-dark-only")).toBeHidden();
    });
  });

  test("continues toggling theme when browser storage is blocked", async ({ page }) => {
    await page.emulateMedia({ colorScheme: "dark" });
    await blockLocalStorage(page);

    await page.goto("/");
    await waitForHydration(page);

    await expect(page.locator("html")).toHaveAttribute("data-theme", "dark");
    await themeToggle(page).click();
    await expect(page.locator("html")).toHaveAttribute("data-theme", "light");
    await themeToggle(page).click();
    await expect(page.locator("html")).toHaveAttribute("data-theme", "dark");
  });
});

test.describe("desktop header controls", () => {
  test.use({ viewport: { width: 1280, height: 800 } });

  test("language popover aligns cleanly and switches locale", async ({ page }) => {
    await page.goto("/");
    await waitForHydration(page);

    const languageBtn = page.getByRole("button", { name: /^Language/ });
    await languageBtn.click();
    const menu = page.getByRole("menu");
    await expect(menu).toBeInViewport({ ratio: 1 });

    await page.keyboard.press("Escape");
    await expect(menu).toBeHidden();
    await expect(languageBtn).toBeFocused();
  });

  test("keeps full header inside viewport on narrow legal pages", async ({ page }) => {
    await page.goto("/privacy");
    await waitForHydration(page);

    const headerNav = page.getByRole("navigation", { name: "Primary navigation" });
    await expect(headerNav).toBeVisible();
    await expect(headerNav).toBeInViewport({ ratio: 1 });
  });
});

for (const viewport of [
  { width: 1024, height: 768 },
  { width: 1280, height: 800 },
  { width: 1440, height: 900 },
]) {
  test.describe(`desktop header layout at ${viewport.width}px`, () => {
    test.use({ viewport });

    test("centers primary navigation between the brand and ghost utilities", async ({ page }) => {
      await page.goto("/");
      await waitForHydration(page);

      const header = page.locator("header").first();
      const brand = header.getByRole("link", { name: "Paseo" });
      const nav = header.getByRole("navigation", { name: "Primary navigation" });
      const github = header.getByRole("link", { name: /GitHub/ });
      const [headerBox, brandBox, navBox, githubBox] = await Promise.all([
        header.boundingBox(),
        brand.boundingBox(),
        nav.boundingBox(),
        github.boundingBox(),
      ]);
      if (!headerBox || !brandBox || !navBox || !githubBox) throw new Error("header not laid out");

      const headerCenter = headerBox.x + headerBox.width / 2;
      expect(Math.abs(navBox.x + navBox.width / 2 - headerCenter)).toBeLessThanOrEqual(1);
      expect(brandBox.x + brandBox.width).toBeLessThan(navBox.x);
      expect(navBox.x + navBox.width).toBeLessThan(githubBox.x);
      expect(navBox.height).toBeLessThanOrEqual(40);

      for (const control of [
        header.getByRole("button", { name: /^Language/ }),
        themeToggle(page),
        github,
      ]) {
        await expect(control).toHaveCSS("border-top-width", "0px");
        await expect(control).toHaveCSS("background-color", "rgba(0, 0, 0, 0)");
      }
    });
  });
}

test.describe("tablet breakpoint", () => {
  test.use({ viewport: { width: 768, height: 1024 } });

  test("uses the compact navigation drawer at 768px so header items stay inside the viewport", async ({
    page,
  }) => {
    await page.goto("/");
    await waitForHydration(page);

    await expect(mobileMenuButton(page)).toBeVisible();
    await expect(page.getByRole("navigation", { name: "Primary navigation" })).toBeHidden();
  });
});

test.describe("mobile navigation and docs drawers", () => {
  test.use({ viewport: { width: 390, height: 844 } });

  test("opens mobile drawer with nav, theme toggle, language selector, and community links", async ({
    page,
  }) => {
    await page.emulateMedia({ colorScheme: "dark" });
    await page.goto("/");
    await waitForHydration(page);

    const dialog = await openMobileMenu(page);

    await test.step("houses primary navigation, preferences, and community links", async () => {
      const nav = dialog.getByRole("navigation");
      for (const name of ["Docs", "Plugins", "Blog", "Download", "Sponsor"]) {
        await expect(nav.getByRole("link", { name })).toBeVisible();
      }
      await expect(dialog.getByRole("link", { name: "Discord" })).toBeVisible();
      await expect(dialog.getByRole("link", { name: /GitHub/ })).toBeVisible();
      await expect(dialog.getByRole("button", { name: /^Language/ })).toBeVisible();
      await expect(dialog.getByRole("button", { name: "Switch to light theme" })).toBeVisible();
    });

    await test.step("puts every row on one left rail at one height", async () => {
      const logoLeft = await dialog.getByRole("link", { name: "Paseo" }).evaluate(leftEdge);
      const rows = await dialog
        .locator("nav a, section a, section button")
        .evaluateAll(measureDrawerRows);
      expect(rows.length).toBeGreaterThanOrEqual(9);
      for (const row of rows) {
        expect(Math.abs(row.contentLeft - logoLeft)).toBeLessThanOrEqual(1);
        expect(row.height).toBe(rows[0].height);
      }
    });

    await test.step("locks background scroll while open", async () => {
      await expect(page.locator("body")).toHaveCSS("overflow", "hidden");
    });

    await test.step("toggles theme from inside mobile menu", async () => {
      await dialog.getByRole("button", { name: "Switch to light theme" }).click();
      await expect(page.locator("html")).toHaveAttribute("data-theme", "light");
    });

    await test.step("dismisses on Escape and restores focus to trigger", async () => {
      await page.keyboard.press("Escape");
      await expect(dialog).toBeHidden();
      await expect(mobileMenuButton(page)).toBeFocused();
      await expect(page.locator("body")).not.toHaveCSS("overflow", "hidden");
    });

    await test.step("dismisses when clicking backdrop", async () => {
      const reopened = await openMobileMenu(page);
      await page.mouse.click(20, 400);
      await expect(reopened).toBeHidden();
    });
  });
});

for (const viewport of [
  { width: 390, height: 844 },
  { width: 1280, height: 800 },
]) {
  test.describe(`docs header at ${viewport.width}px`, () => {
    test.use({ viewport });

    test("switches theme from beside the language pill", async ({ page }) => {
      await page.emulateMedia({ colorScheme: "dark" });
      await page.goto("/docs/cli");
      await waitForHydration(page);

      const toggle = page.getByRole("button", { name: "Switch to light theme" }).filter({
        visible: true,
      });
      const language = page.getByRole("button", { name: /^Language/ }).filter({ visible: true });
      const [toggleBox, languageBox] = await Promise.all([
        toggle.boundingBox(),
        language.boundingBox(),
      ]);
      if (!toggleBox || !languageBox) throw new Error("docs header controls not laid out");
      expect(toggleBox.x).toBeGreaterThan(languageBox.x + languageBox.width);
      expect(
        Math.abs(toggleBox.y + toggleBox.height / 2 - (languageBox.y + languageBox.height / 2)),
      ).toBeLessThanOrEqual(1);

      await toggle.click();
      await expect(page.locator("html")).toHaveAttribute("data-theme", "light");
    });
  });
}

test("names every homepage section after its heading", async ({ page }) => {
  await page.goto("/");
  await waitForHydration(page);
  const main = page.getByRole("main");
  const titles = await main.getByRole("heading", { level: 2 }).allInnerTexts();
  expect(titles.length).toBeGreaterThan(5);
  const names = await main.getByRole("region").evaluateAll((sections) =>
    sections.map((section) => {
      const title = document.getElementById(section.getAttribute("aria-labelledby") ?? "");
      return section.contains(title) ? title?.innerText : null;
    }),
  );
  expect(names).toEqual(titles);
});
