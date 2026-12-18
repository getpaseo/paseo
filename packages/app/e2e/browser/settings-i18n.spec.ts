import type { Page } from "@playwright/test";
import { test, expect } from "../support/fixtures";
import { gotoAppShell, openSettings } from "../support/helpers/app";
import { seedWorkspace } from "../support/helpers/seed-client";
import {
  clickSettingsBackToWorkspace,
  openHostSection,
  openSettingsSection,
} from "../support/helpers/settings";
import { getServerId } from "../support/helpers/server-id";
import { runCommandCenterItem } from "../support/helpers/command-center";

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

  await clickSettingsBackToWorkspace(page);
  await expect(page.getByRole("button", { name: "예약", exact: true })).toBeVisible();
  await runCommandCenterItem(page, "예약");
  await expect(page).toHaveURL(/\/schedules/);

  await openSettings(page);
  await page.getByRole("button", { name: "한국어", exact: true }).click();
  await page.getByRole("menuitem", { name: "English - 영어", exact: true }).click();

  await expect(page.getByText("Language", { exact: true }).first()).toBeVisible();
});

test("Settings language selector translates the sidebar Workspaces header to French", async ({
  page,
}) => {
  test.setTimeout(120_000);
  const workspace = await seedWorkspace({ repoPrefix: "settings-i18n-fr-" });

  try {
    await gotoAppShell(page);
    const workspacesTitle = page.getByTestId("sidebar-workspaces-section-header-title");
    await expect(workspacesTitle).toHaveText("Workspaces", { timeout: 30_000 });

    await openSettings(page);
    await openSettingsSection(page, "general");
    await page.getByRole("button", { name: "System", exact: true }).click();
    await page.getByRole("menuitem", { name: "Français - French", exact: true }).click();
    await expect(page.getByRole("navigation", { name: "Paramètres" })).toBeVisible();

    await gotoAppShell(page);
    await expect(workspacesTitle).toHaveText("Espaces de travail", { timeout: 30_000 });
    const displayPreferences = page.getByLabel("Préférences d’affichage", { exact: true });
    await expect(displayPreferences).toBeVisible();
    await displayPreferences.hover();
    await expect(page.getByRole("tooltip")).toHaveText("Préférences d’affichage");
  } finally {
    await workspace.cleanup();
  }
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
    await expect(
      page
        .getByTestId("host-page-terminal-agent-hooks-card")
        .getByText("Хуки будут добавлены в файлы конфигурации агентов."),
    ).toBeVisible();
  });

  await test.step("Workspace settings explain automatic archiving", async () => {
    await openHostSection(page, serverId, "workspaces");
    await expect(
      page.getByRole("switch", { name: "Архивировать рабочие пространства после слияния PR" }),
    ).toBeVisible();
    await expect(
      page
        .getByTestId("host-page-auto-archive-merged-workspaces-card")
        .getByText("без незафиксированных изменений"),
    ).toBeVisible();
  });
});
