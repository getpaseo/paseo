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

test("moving the mouse during a touch resize keeps the sidebar under the finger", async ({
  page,
}) => {
  await seedDockedSidebarWidth(page, 320);
  await gotoAppShell(page);
  const handle = page.getByTestId("left-sidebar-resize-handle");
  await expect(handle).toHaveCSS("cursor", "col-resize");
  const edge = () => handle.evaluate((el) => el.getBoundingClientRect().right);
  const session = await page.context().newCDPSession(page);
  const drag = async (distance: number, duringDrag?: () => Promise<unknown>) => {
    const x = (await edge()) - 4;
    const y = await handle.evaluate((el) => el.getBoundingClientRect().y + el.clientHeight / 2);
    await session.send("Input.dispatchTouchEvent", { type: "touchStart", touchPoints: [{ x, y }] });
    for (let step = 1; step <= 6; step++) {
      if (step === 3) await duringDrag?.();
      await session.send("Input.dispatchTouchEvent", {
        type: "touchMove",
        touchPoints: [{ x: x + (distance * step) / 6, y }],
      });
    }
    await session.send("Input.dispatchTouchEvent", { type: "touchEnd", touchPoints: [] });
  };

  await drag(60);
  await expect.poll(edge).toBe(380);
  await expect(handle).not.toHaveCSS("cursor", "col-resize");
  await drag(-60, () => page.mouse.move(600, 200));
  await expect.poll(edge).toBe(320);
  await page.mouse.move(317, 100);
  await expect(handle).toHaveCSS("cursor", "col-resize");

  await session.send("Emulation.setTouchEmulationEnabled", { enabled: true });
  await expect(handle).not.toHaveCSS("cursor", "col-resize");
  await drag(60, () => session.send("Emulation.setTouchEmulationEnabled", { enabled: false }));
  await expect.poll(edge).toBe(380);
});
