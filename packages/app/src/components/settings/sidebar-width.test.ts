import { expect, it } from "vitest";
import { settingsSidebarWidth } from "./sidebar-width";
it("shares the preferred sidebar width without squeezing the settings detail", () => {
  expect(settingsSidebarWidth(340, 940)).toBe(340);
  expect(settingsSidebarWidth(340, 640)).toBe(240);
  expect(settingsSidebarWidth(340, 600)).toBe(200);
  expect(settingsSidebarWidth(900, 1440)).toBe(600);
});
