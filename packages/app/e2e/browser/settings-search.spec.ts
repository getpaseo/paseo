import { expect, test } from "../support/fixtures";
import { gotoAppShell, openSettings } from "../support/helpers/app";
import { openCommandCenter } from "../support/helpers/command-center";
import { getServerId } from "../support/helpers/server-id";
import {
  clickSettingsBackToWorkspace,
  goBackInSettings,
  openCompactSettings,
} from "../support/helpers/settings";
import {
  expectSettingHighlightGone,
  expectSettingRevealed,
  expectSettingsSearchResults,
  openSettingsSearchResult,
  readSettingsSearchResults,
  searchSettings,
  settingsSearchField,
} from "../support/helpers/settings-search";
import {
  buildNewWorkspaceRoute,
  buildSettingsHostSectionRoute,
  buildSettingsSectionRoute,
} from "@/utils/host-routes";
import { expectAppRoute } from "../support/helpers/route-assertions";

test.describe("Settings search", () => {
  test.use({ viewport: { width: 1000, height: 500 } });

  test("finds a setting from the sidebar and brings it into view", async ({ page }) => {
    await gotoAppShell(page);
    await openSettings(page);

    await searchSettings(page, "code size");
    await expectSettingsSearchResults(page, ["Code size, Appearance"]);
    await openSettingsSearchResult(page, "Code size, Appearance");
    await expectAppRoute(page, buildSettingsSectionRoute("appearance"));
    await expectSettingRevealed(page, "Code size");
    await expectSettingHighlightGone(page, "Code size");

    await test.step("the search stays for the next result, on the same page too", async () => {
      await expect(settingsSearchField(page)).toHaveValue("code size");
      await openSettingsSearchResult(page, "Code size, Appearance");
      await expectSettingRevealed(page, "Code size");
    });

    await test.step("an option finds its setting, and Enter opens the first result", async () => {
      await searchSettings(page, "steer");
      await expectSettingsSearchResults(page, ["Default send, Chat & panes"]);
      await settingsSearchField(page).press("Enter");
      await expectAppRoute(page, buildSettingsSectionRoute("chat"));
      await expectSettingRevealed(page, "Default send");
    });

    await test.step("a host setting opens on the active host", async () => {
      await searchSettings(page, "system prompt");
      await openSettingsSearchResult(page, "System prompt, Tools & prompts");
      await expectAppRoute(page, buildSettingsHostSectionRoute(getServerId(), "tools"));
      await expectSettingRevealed(page, "System prompt");
    });

    await test.step("a nested tool group expands its parent row and highlights the group", async () => {
      await searchSettings(page, "pr watching");
      await openSettingsSearchResult(page, "PR watching, Tools & prompts");
      await expectAppRoute(page, buildSettingsHostSectionRoute(getServerId(), "tools"));
      await expectSettingRevealed(page, "PR watching");
    });

    await test.step("no match says so, and Escape brings the pages back", async () => {
      await searchSettings(page, "zzzz");
      await expect(page.getByTestId("settings-search-empty")).toHaveText("No matches");
      await settingsSearchField(page).press("Escape");
      await expect(settingsSearchField(page)).toHaveValue("");
      await expect(page.getByTestId("settings-section-general")).toBeVisible();
    });

    await test.step("leaving Settings clears the search", async () => {
      await searchSettings(page, "font");
      await clickSettingsBackToWorkspace(page);
      await openSettings(page);
      await expect(settingsSearchField(page)).toHaveValue("");
    });
  });

  test("finds a setting from the Command Center, outside Settings and inside it", async ({
    page,
  }) => {
    await gotoAppShell(page);
    const panel = await openCommandCenter(page);
    await panel.getByTestId("command-center-input").fill("code size");
    await panel.getByRole("button", { name: /^Code size/ }).click();
    await expect(panel).not.toBeVisible();
    await expectAppRoute(page, buildSettingsSectionRoute("appearance"));
    await expectSettingRevealed(page, "Code size");

    await page.keyboard.press("ControlOrMeta+k");
    await panel.getByTestId("command-center-input").fill("vim");
    await panel.getByRole("button", { name: /^Vim keybindings/ }).click();
    await expectAppRoute(page, buildSettingsSectionRoute("chat"));
    await expectSettingRevealed(page, "Vim keybindings");
  });

  test("matches English names while the app is in another language", async ({ page }) => {
    await page.addInitScript(() =>
      localStorage.setItem("@paseo:app-settings", JSON.stringify({ language: "ko" })),
    );
    await page.goto(buildSettingsSectionRoute("general"));
    await searchSettings(page, "code size");
    await expectSettingsSearchResults(page, ["코드 크기, 모양"]);
    await openSettingsSearchResult(page, "코드 크기, 모양");
    await expectSettingRevealed(page, "코드 크기");
  });

  test("every listed setting is on the page its result opens", async ({ page }) => {
    test.setTimeout(180_000);
    await gotoAppShell(page);
    await openSettings(page);
    // One letter most labels hold, then the rest: every result is opened once.
    const opened = new Set<string>();
    for (const query of ["e", "a", "i", "o", "u"]) {
      await searchSettings(page, query);
      const names = await readSettingsSearchResults(page);
      const settings = names.filter((name) => name.includes(", ") && !opened.has(name));
      for (const name of settings) {
        opened.add(name);
        await openSettingsSearchResult(page, name);
        await expectSettingRevealed(page, name.slice(0, name.lastIndexOf(", ")));
      }
    }
    expect(opened.size).toBeGreaterThan(30);
  });
});

test.describe("Settings search on a phone", () => {
  test.use({ viewport: { width: 390, height: 844 } });

  test("finds a setting from the settings list, and Back returns to the results", async ({
    page,
  }) => {
    await gotoAppShell(page);
    await openCompactSettings(page, buildNewWorkspaceRoute({ serverId: getServerId() }));
    await searchSettings(page, "code size");
    await openSettingsSearchResult(page, "Code size, Appearance");
    await expectAppRoute(page, buildSettingsSectionRoute("appearance"));
    await expectSettingRevealed(page, "Code size");
    await goBackInSettings(page);
    await expect(settingsSearchField(page)).toHaveValue("code size");
  });

  test("shows the setting opened from the sidebar's Command Center", async ({ page }) => {
    await gotoAppShell(page);
    await page.getByRole("button", { name: "Open menu", exact: true }).first().click();
    const panel = await openCommandCenter(page);
    await panel.getByTestId("command-center-input").fill("code size");
    await panel.getByRole("button", { name: /^Code size/ }).click();
    await expectAppRoute(page, buildSettingsSectionRoute("appearance"));
    await expectSettingRevealed(page, "Code size");
    await expect(page.getByTestId("sidebar-search")).not.toBeInViewport();
  });
});
