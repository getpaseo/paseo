import { expect, test } from "../support/fixtures";
import { gotoAppShell } from "../support/helpers/app";
import { seedWorkspace } from "../support/helpers/seed-client";
import { getServerId } from "../support/helpers/server-id";
import { openAgentRoute, seedMockAgentWorkspace } from "../support/helpers/mock-agent";
import { clickSettingsBackToWorkspace, openSettingsSection } from "../support/helpers/settings";

test("keeps the selected workspace visible when switching themes", async ({ page }, testInfo) => {
  const workspace = await seedWorkspace({
    repoPrefix: "theme-selected-workspace-",
    title: "Selected workspace",
  });

  try {
    const row = page.getByTestId(`sidebar-workspace-row-${getServerId()}:${workspace.workspaceId}`);
    const themePicker = page.getByRole("radiogroup", { name: "Theme" });

    await test.step("Check the theme picker defaults", async () => {
      await page.goto("/settings");
      await openSettingsSection(page, "appearance");

      await expect(themePicker.getByRole("radio", { name: "System", exact: true })).toBeChecked();
      await expect(themePicker.getByRole("radio").first()).toHaveAccessibleName("System");
      await expect(
        themePicker.getByRole("radio", { name: "Pure black", exact: true }),
      ).toBeVisible();
      await page.screenshot({
        path: testInfo.outputPath("appearance-theme-picker.png"),
        fullPage: true,
      });
    });

    for (const { name, preference, selectedColor, screenshot } of [
      {
        name: "Light",
        preference: "light",
        selectedColor: "rgb(212, 212, 213)",
        screenshot: "light-selected-workspace.png",
      },
      {
        name: "Pure black",
        preference: "pureBlack",
        selectedColor: "rgb(29, 29, 29)",
        screenshot: "pure-black-selected-workspace.png",
      },
    ]) {
      await test.step(`Start with ${name} saved and select the workspace`, async () => {
        await page.evaluate((theme) => {
          localStorage.setItem("@paseo:app-settings", JSON.stringify({ theme }));
        }, preference);

        await gotoAppShell(page);
        await expect(row).toBeVisible({ timeout: 30_000 });
        await row.click();
        await expect(row).toHaveAttribute("aria-selected", "true");
        await expect(row).toHaveCSS("background-color", selectedColor);
        await page.screenshot({ path: testInfo.outputPath(screenshot), fullPage: true });
      });
    }
  } finally {
    await workspace.cleanup();
  }
});

test("an existing System user keeps the teal dark side until they leave System", async ({
  page,
}, testInfo) => {
  await page.emulateMedia({ colorScheme: "dark" });
  await page.addInitScript(() => {
    if (sessionStorage.getItem("theme-seeded")) return;
    sessionStorage.setItem("theme-seeded", "1");
    localStorage.setItem("@paseo:app-settings", JSON.stringify({ theme: "auto" }));
  });
  await page.goto("/settings");
  await openSettingsSection(page, "appearance");

  const shell = page.getByTestId("wide-shell");
  const themePicker = page.getByRole("radiogroup", { name: "Theme" });
  const tile = (name: string) => themePicker.getByRole("radio", { name, exact: true });

  await expect(tile("System")).toHaveCount(1);
  await expect(tile("System")).toBeChecked();
  await expect(shell).toHaveCSS("background-color", "rgb(24, 27, 26)");
  await page.screenshot({ path: testInfo.outputPath("existing-user-dark-os.png") });

  await tile("System").click();
  await page.reload();
  await expect(tile("System")).toBeChecked();
  await expect(shell).toHaveCSS("background-color", "rgb(24, 27, 26)");

  await tile("Light").click();
  await expect(shell).toHaveCSS("background-color", "rgb(255, 255, 255)");
  await tile("System").click();
  await expect(tile("System")).toBeChecked();
  await expect(shell).toHaveCSS("background-color", "rgb(0, 0, 0)");

  await tile("Dark").click();
  await expect(shell).toHaveCSS("background-color", "rgb(24, 27, 26)");
});

test("applies the interface font size to settings text", async ({ page }) => {
  await page.addInitScript(() => {
    localStorage.setItem("@paseo:app-settings", JSON.stringify({ uiBaseFontSize: 21 }));
  });
  await page.goto("/settings");
  await expect(page.getByTestId("settings-sidebar")).toBeVisible();
  await openSettingsSection(page, "appearance");

  const sectionTitle = page.getByText("Theme", { exact: true }).first();
  await expect(sectionTitle).toHaveCSS("font-size", "18px");

  const interfaceSizeInput = page.getByLabel("Interface font size");
  const contentSizeInput = page.getByLabel("Content font size");
  await expect(interfaceSizeInput).toHaveValue("21");
  await expect(contentSizeInput).toHaveValue("21");
  await interfaceSizeInput.fill("12");
  await interfaceSizeInput.press("Tab");

  await expect(interfaceSizeInput).toHaveValue("12");
  await expect(contentSizeInput).toHaveValue("21");
  await expect(sectionTitle).toHaveCSS("font-size", "10px");
});

test("applies the content font size to an already-open chat", async ({ page }) => {
  const agent = await seedMockAgentWorkspace({ repoPrefix: "chat-font-size-", title: "Font size" });
  const prompt = "Existing message for the font size check";
  try {
    await agent.client.sendAgentMessage(agent.agentId, prompt);
    await agent.client.waitForFinish(agent.agentId, 30_000);
    await openAgentRoute(page, agent);

    const userText = page.getByText(prompt, { exact: true });
    const assistantText = page.getByTestId("assistant-message").first().locator("p").first();
    const initialSize = await test.step("Read both messages at the default size", async () => {
      await expect(userText).toBeVisible();
      await expect(assistantText).toBeVisible();
      return userText.evaluate((element) => getComputedStyle(element).fontSize);
    });
    const timeOrigin = await page.evaluate(() => performance.timeOrigin);

    await test.step("Increase Content font size and return to the same chat", async () => {
      await page.getByTestId("sidebar-settings").filter({ visible: true }).first().click();
      await openSettingsSection(page, "appearance");
      const size = page.getByRole("textbox", { name: "Content font size", exact: true });
      await size.fill("21");
      await size.press("Tab");
      await expect(size).toHaveValue("21");
      await clickSettingsBackToWorkspace(page);
    });

    await test.step("Read both messages at the new size without reloading", async () => {
      expect(await page.evaluate(() => performance.timeOrigin)).toBe(timeOrigin);
      await expect(assistantText).not.toHaveCSS("font-size", initialSize);
      const updatedSize = await assistantText.evaluate(
        (element) => getComputedStyle(element).fontSize,
      );
      await expect(userText).toHaveCSS("font-size", updatedSize);
    });
  } finally {
    await agent.cleanup();
  }
});

test("keeps agent tab menu labels whole at the largest interface font size", async ({
  page,
}, testInfo) => {
  test.setTimeout(120_000);
  await page.addInitScript(() => {
    localStorage.setItem("@paseo:app-settings", JSON.stringify({ uiBaseFontSize: 21 }));
  });
  const agent = await seedMockAgentWorkspace({
    repoPrefix: "tab-menu-font-size-",
    title: "Tab menu",
  });
  try {
    await openAgentRoute(page, agent);
    const tab = page.getByTestId(`workspace-tab-agent_${agent.agentId}`).first();
    await expect(tab).toBeVisible({ timeout: 30_000 });
    await tab.click({ button: "right" });

    const menu = page.getByTestId(`workspace-tab-context-agent_${agent.agentId}`);
    const item = page.getByTestId(
      `workspace-tab-context-agent_${agent.agentId}-copy-resume-command`,
    );
    const label = item.getByText("Copy resume command", { exact: true });
    await expect(label).toHaveCSS("font-size", "21px");
    await menu.screenshot({ path: testInfo.outputPath("agent-tab-menu-21px.png") });

    // A single-line label that ellipsizes has a scrollWidth wider than its clientWidth.
    const overflow = await label.evaluate((element) => element.scrollWidth - element.clientWidth);
    expect(overflow).toBeLessThanOrEqual(0);
  } finally {
    await agent.cleanup();
  }
});
