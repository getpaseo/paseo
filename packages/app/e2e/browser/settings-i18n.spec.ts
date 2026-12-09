import type { Page } from "@playwright/test";
import { test, expect } from "../support/fixtures";
import { gotoAppShell, openSettings } from "../support/helpers/app";
import { openHostSection, openSettingsSection } from "../support/helpers/settings";
import { getServerId } from "../support/helpers/server-id";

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

async function selectRussian(page: Page): Promise<void> {
  await page.getByRole("button", { name: "System", exact: true }).click();
  await page.getByRole("menuitem", { name: "Русский - Russian", exact: true }).click();
  await expect(page.getByText("Язык", { exact: true }).first()).toBeVisible();
}

test("Russian settings describe terminal hooks and workspace archiving in Russian", async ({
  page,
}) => {
  const serverId = getServerId();
  await gotoAppShell(page);
  await openSettings(page);
  await openSettingsSection(page, "general");
  await selectRussian(page);

  await test.step("Terminal settings explain agent hooks", async () => {
    await openHostSection(page, serverId, "terminals");
    await expect(page.getByText("Агенты в терминале", { exact: true })).toBeVisible();
    await expect(
      page.getByRole("switch", { name: "Включить хуки для агентов в терминале" }),
    ).toBeVisible();
  });

  await test.step("Workspace settings explain automatic archiving", async () => {
    await openHostSection(page, serverId, "workspaces");
    await expect(
      page.getByRole("switch", { name: "Архивировать рабочие пространства после слияния PR" }),
    ).toBeVisible();
  });
});
