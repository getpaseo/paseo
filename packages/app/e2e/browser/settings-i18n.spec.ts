import { test, expect } from "../support/fixtures";
import { gotoAppShell, openSettings } from "../support/helpers/app";
import { openSettingsSection } from "../support/helpers/settings";

test("Settings language selector switches General labels", async ({ page }) => {
  test.setTimeout(120_000);

  await gotoAppShell(page);
  await openSettings(page);
  await openSettingsSection(page, "general");

  await expect(page.getByText("Language", { exact: true }).first()).toBeVisible();

  await page.getByRole("button", { name: "System", exact: true }).click();
  await page.getByRole("menuitem", { name: "简体中文 - Simplified Chinese", exact: true }).click();

  await expect(page.getByText("语言", { exact: true }).first()).toBeVisible();

  await page.getByRole("button", { name: "简体中文", exact: true }).click();
  await page.getByRole("menuitem", { name: "English - 英语", exact: true }).click();

  await expect(page.getByText("Language", { exact: true }).first()).toBeVisible();
});

test("Settings language selector switches to Korean", async ({ page }) => {
  test.setTimeout(120_000);

  await gotoAppShell(page);
  await openSettings(page);
  await openSettingsSection(page, "general");

  await page.getByRole("button", { name: "System", exact: true }).click();
  await page.getByRole("menuitem", { name: "한국어 - Korean", exact: true }).click();

  await expect(page.getByText("언어", { exact: true }).first()).toBeVisible();

  await page.getByRole("button", { name: "한국어", exact: true }).click();
  await page.getByRole("menuitem", { name: "English - 영어", exact: true }).click();

  await expect(page.getByText("Language", { exact: true }).first()).toBeVisible();
});

test.describe("Korean schedule creation", () => {
  test.use({ locale: "ko-KR", timezoneId: "Asia/Seoul" });

  test("shows the selected cadence in Korean and preserves the cron expression", async ({
    page,
  }) => {
    await gotoAppShell(page);
    await page.getByTestId("sidebar-schedules").click();
    const create = page.getByTestId("schedules-empty-new");
    await expect(create).toHaveText("새 예약");
    await create.click();
    await page.getByTestId("schedule-cadence-preset-trigger").click();
    await page.getByText("평일 오전 9시", { exact: true }).click();
    await expect(page.getByTestId("cadence-cron-expression")).toHaveValue("0 9 * * 1-5");
    await expect(page.getByText("평일 09:00 (Asia/Seoul)", { exact: true })).toBeVisible();
    await expect(page.getByTestId("schedule-form-submit")).toHaveText("예약 만들기");
  });
});
