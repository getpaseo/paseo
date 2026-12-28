import { expect, test } from "../support/fixtures";
import { gotoAppShell } from "../support/helpers/app";
import {
  expectFooterActionsInline,
  seedDockedSidebarWidth,
} from "../support/helpers/sidebar-footer-overflow";
import { seedSidebarFooterPreferences } from "../support/helpers/sidebar-nav-settings";

// Chromium's pointer bitmasks expose both inputs while the mouse is primary.
test.use({
  viewport: { width: 1280, height: 800 },
  launchOptions: {
    args: [
      "--blink-settings=primaryPointerType=4,availablePointerTypes=6,primaryHoverType=2,availableHoverTypes=3",
    ],
  },
});

test("a touchscreen laptop keeps sidebar actions visible with a fine primary pointer", async ({
  page,
}) => {
  // Eight pointer-sized actions fit in 248px where touch-sized ones would not; the Usage icon is
  // shown while the Usage item is off.
  await seedSidebarFooterPreferences(page, [{ key: "usage", visible: false }]);
  await seedDockedSidebarWidth(page, 248);
  await gotoAppShell(page);
  expect(
    await page.evaluate(() => ({
      finePrimary: matchMedia("(pointer: fine)").matches,
      touchScreen: matchMedia("(any-pointer: coarse)").matches,
    })),
  ).toEqual({ finePrimary: true, touchScreen: true });
  await expectFooterActionsInline(page, [
    "sidebar-add-project",
    "sidebar-usage-icon",
    "sidebar-hosts-trigger",
    "sidebar-schedules",
    "sidebar-archived",
    "sidebar-plugins",
    "sidebar-help",
    "sidebar-settings",
  ]);
});
