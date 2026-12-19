import type { Locator, Page } from "@playwright/test";
import { expect, test } from "../support/fixtures";
import { addProjectFlow } from "../support/helpers/add-project-flow";
import { gotoAppShell } from "../support/helpers/app";
import {
  chooseFooterOverflowAction,
  expectFooterLine,
  expectFooterMenusInsideViewport,
  expectFooterNeverClipped,
  expectFooterOverflowActions,
  footerOverflowMenu,
  openFooterOverflow,
  seedDockedSidebarWidth,
  watchFooterClipping,
} from "../support/helpers/sidebar-footer-overflow";
import {
  addOfflineHostsAndReload,
  expectHostsSettingsOpen,
  manageHostsButton,
} from "../support/helpers/hosts";
import { seedSidebarFooterPreferences } from "../support/helpers/sidebar-nav-settings";
import { openCompactSidebar } from "../support/helpers/usage-sidebar-item";
import {
  expectPhoneMoreRows,
  openPhoneHostsPicker,
  openPhoneMoreSheet,
} from "../support/helpers/phone-sidebar";

// These lines hold all seven actions: the Usage icon is in the line while the Usage item is off.
test.beforeEach(async ({ page }) => {
  await seedSidebarFooterPreferences(page, [{ key: "usage", visible: false }]);
});

const TOUCH_CONTROL = 44;
const MIN_SIDEBAR_WIDTH = 200;
const ALL_INLINE = [
  "sidebar-add-project",
  "sidebar-usage-icon",
  "sidebar-hosts-trigger",
  "sidebar-schedules",
  "sidebar-archived",
  "sidebar-help",
  "sidebar-settings",
];
// Seven 44pt buttons and the row's padding need 324pt; 200pt holds three and the caret.
const NARROW_TOUCH_LINE = [
  "sidebar-add-project",
  "sidebar-hosts-trigger",
  "sidebar-footer-overflow",
  "sidebar-settings",
];

test.describe("Sidebar footer on a touch screen", () => {
  test.use({ viewport: { width: 1280, height: 800 }, hasTouch: true });

  test("a narrow docked sidebar moves the actions it can't fit behind a caret", async ({
    page,
  }) => {
    await seedDockedSidebarWidth(page, MIN_SIDEBAR_WIDTH);
    await watchFooterClipping(page);
    await gotoAppShell(page);
    await expectFooterLine(page, { testIDs: NARROW_TOUCH_LINE, controlSize: TOUCH_CONTROL });
    await expectFooterNeverClipped(page);

    await test.step("Help opens as a page of the overflow menu", async () => {
      await openFooterOverflow(page);
      await expectFooterOverflowActions(page, [
        "Usage",
        "Schedules",
        "Archived",
        "Help and support",
      ]);
      await chooseFooterOverflowAction(page, "Help and support");
      await expect(page.getByRole("menuitem", { name: "What's new" })).toBeVisible();
      await expect(page.getByTestId("sidebar-help-menu")).toHaveCount(0);
      await page.keyboard.press("Escape");
      await expect(footerOverflowMenu(page)).toBeHidden();
    });

    await test.step("Usage opens from the overflow menu", async () => {
      await openFooterOverflow(page);
      await chooseFooterOverflowAction(page, "Usage");
      await expect(footerOverflowMenu(page)).toBeHidden();
      await expect(page.getByTestId("usage-modal")).toBeVisible();
      await page.keyboard.press("Escape");
      await expect(page.getByTestId("usage-modal")).toBeHidden();
    });

    await test.step("Add project and Settings shortcuts still work", async () => {
      await page.keyboard.press("Control+o");
      await expect(addProjectFlow(page)).toBeVisible();
      await page.keyboard.press("Escape");
      await expect(addProjectFlow(page)).toBeHidden();
      await page.keyboard.press("Control+,");
      await expect(page).toHaveURL(/\/settings\/general$/);
    });
  });

  test("a wide-enough sidebar keeps all seven actions inline", async ({ page }) => {
    await seedDockedSidebarWidth(page, 326);
    await gotoAppShell(page);
    await expectFooterLine(page, { testIDs: ALL_INLINE, controlSize: TOUCH_CONTROL });
  });
});

// A phone has no footer line: its actions are rows of the More sheet.
test.describe("More sheet on a phone narrower than the footer line", () => {
  test.use({ viewport: { width: 220, height: 800 }, hasTouch: true });

  test("the More sheet reaches every footer action inside the viewport", async ({ page }) => {
    await gotoAppShell(page);
    await openCompactSidebar(page);
    await openPhoneMoreSheet(page);
    await expectPhoneMoreRows(page, [
      "Usage",
      "Archived",
      "Schedules",
      "Add project",
      "Help and support",
    ]);
    await expectFooterMenusInsideViewport(page);
  });
});

test.describe("Hosts from More on a short, narrow phone", () => {
  test.use({ viewport: { width: 180, height: 360 }, hasTouch: true });

  test("the Hosts picker scrolls to its last host, Add host and Manage hosts", async ({ page }) => {
    await gotoAppShell(page);
    await addOfflineHostsAndReload(
      page,
      Array.from({ length: 10 }, (_, index) => ({
        serverId: `overflow-host-${index}`,
        label: `Overflow host ${index}`,
      })),
    );
    await openCompactSidebar(page);
    await openPhoneHostsPicker(page);
    const addHost = page.getByTestId("sidebar-host-add");
    await addHost.scrollIntoViewIfNeeded();
    await expect(page.getByTestId("sidebar-host-row-overflow-host-9")).toBeVisible();
    await expect(addHost).toBeInViewport();
    await expectInsideViewportWidth(page, page.locator('[data-testid^="sidebar-host-row-"]'));
    await addHost.click();
    await expect(page.getByText("Add connection", { exact: true })).toBeVisible();
    await page.keyboard.press("Escape");
    await expect(page.getByText("Add connection", { exact: true })).toBeHidden();

    await openPhoneHostsPicker(page);
    await manageHostsButton(page).click();
    await expectHostsSettingsOpen(page);
  });
});

/** Every one of `rows` lies within the viewport's width. */
async function expectInsideViewportWidth(page: Page, rows: Locator): Promise<void> {
  const viewport = page.viewportSize()!;
  await expect(rows.first()).toBeVisible();
  const boxes = await rows.evaluateAll((elements) =>
    elements.map((element) => {
      const { x, width } = element.getBoundingClientRect();
      return { x, width };
    }),
  );
  for (const box of boxes) {
    expect(box.x).toBeGreaterThanOrEqual(0);
    expect(box.x + box.width).toBeLessThanOrEqual(viewport.width);
  }
}
