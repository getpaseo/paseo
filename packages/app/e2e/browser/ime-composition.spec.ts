import { expect, test } from "../support/fixtures";
import { gotoAppShell } from "../support/helpers/app";
import { openCommandCenter } from "../support/helpers/command-center";
import { composerLocator, expectComposerDraft } from "../support/helpers/composer";
import { openFileExplorer } from "../support/helpers/file-explorer";
import { attachIme } from "../support/helpers/ime";
import { gotoWorkspace } from "../support/helpers/launcher";
import { openAgentRoute, seedMockAgentWorkspace } from "../support/helpers/mock-agent";
import { seedWorkspace } from "../support/helpers/seed-client";
import { openWorkspaceSidebarKebab } from "../support/helpers/sidebar";

// Keys that confirm or cancel an IME candidate belong to the text field. Neither Chromium's
// shape (isComposing) nor WebKit's (keyCode 229) may submit, select, or dismiss anything.

test.describe("IME composition", () => {
  test.describe.configure({ timeout: 180_000 });

  test("composer keeps a Japanese candidate through Enter and commits it", async ({
    page,
  }, testInfo) => {
    const agent = await seedMockAgentWorkspace({
      repoPrefix: "ime-composer-",
      title: "IME composer",
    });
    try {
      await openAgentRoute(page, agent);
      const composer = composerLocator(page);
      await composer.click();
      const ime = await attachIme(page);

      await ime.compose("にほん");
      await ime.pressCandidateKey("Enter", "chromium");
      await ime.pressCandidateKey("Enter", "webkit");
      await expectComposerDraft(page, "にほん");

      await ime.commit("日本");
      await expectComposerDraft(page, "日本");
      await expect(composer).toBeFocused();
      await page.screenshot({ path: testInfo.outputPath("composer-ime.png") });
    } finally {
      await agent.cleanup();
    }
  });

  test("Command Center stays open while a candidate is confirmed or cancelled", async ({
    page,
  }, testInfo) => {
    await gotoAppShell(page);
    const panel = await openCommandCenter(page);
    await expect(page.locator(":focus")).toBeVisible();
    const ime = await attachIme(page);

    await ime.compose("かんじ");
    for (const shape of ["chromium", "webkit"] as const) {
      await ime.pressCandidateKey("Enter", shape);
      await ime.pressCandidateKey("Escape", shape);
    }
    await expect(panel).toBeVisible();

    await ime.commit("漢字");
    const query = page.locator(":focus");
    await expect(query).toHaveValue("漢字");
    await page.screenshot({ path: testInfo.outputPath("command-center-ime.png") });

    await page.keyboard.press("Escape");
    await expect(panel).toBeHidden();
  });

  test("label manager keeps the caret and the candidate while renaming", async ({
    page,
  }, testInfo) => {
    const workspace = await seedWorkspace({ repoPrefix: "ime-labels-" });
    try {
      await gotoAppShell(page);
      const serverId = await openWorkspaceSidebarKebab(page, workspace.workspaceId);
      await page
        .getByTestId(`sidebar-workspace-menu-labels-${serverId}:${workspace.workspaceId}`)
        .click();
      await page.getByTestId("workspace-label-picker-create").click();
      await page.getByTestId("workspace-label-picker-create-name").fill("Urgent");
      await page.getByTestId("workspace-label-swatch-red").click();
      await page.getByTestId("workspace-label-picker-create-submit").click();
      await page.keyboard.press("Escape");

      await page.getByTestId("sidebar-display-preferences-menu").click();
      await page.getByTestId("sidebar-display-label-filter").click();
      await page.getByTestId("sidebar-label-manage").click();
      await page.getByTestId("workspace-label-manager-label-Urgent").hover();
      await page.getByTestId("workspace-label-manager-edit-Urgent").click();

      const name = page.getByTestId("workspace-label-manager-name");
      await name.click();
      await page.keyboard.press("End");
      const ime = await attachIme(page);
      for (const candidate of ["ㅎ", "하", "한", "한ㄱ", "한그", "한글"]) {
        await ime.compose(candidate);
      }
      // A WebKit Escape that cancels a candidate must not close the modal.
      await ime.pressCandidateKey("Escape", "webkit");
      await expect(name).toHaveValue("Urgent한글");
      await expect(name).toBeFocused();

      await ime.commit("한글");
      await expect(name).toHaveValue("Urgent한글");
      await expect(name).toBeFocused();
      const caret = await name.evaluate((input: HTMLInputElement) => input.selectionStart);
      expect(caret).toBe("Urgent한글".length);
      await expect(page.getByTestId("workspace-label-manager-save")).toBeEnabled();
      await page.screenshot({ path: testInfo.outputPath("label-manager-ime.png") });
    } finally {
      await workspace.cleanup();
    }
  });

  test("file explorer creates the composed name when blur ends the composition", async ({
    page,
  }, testInfo) => {
    const workspace = await seedWorkspace({ repoPrefix: "ime-file-explorer-" });
    try {
      await gotoWorkspace(page, workspace.workspaceId);
      await openFileExplorer(page);
      await page.getByTestId("files-new-file").click();
      const nameInput = page.getByTestId("file-explorer-name-input");
      await expect(nameInput).toBeFocused();
      const ime = await attachIme(page);

      await ime.compose("メモ");
      await ime.pressCandidateKey("Escape", "webkit");
      await expect(nameInput).toHaveValue("メモ");
      // Blur while the candidate is still open: the browser commits it on the way out.
      await nameInput.blur();

      await expect(
        page.getByTestId("file-explorer-tree-scroll").getByText("メモ", { exact: true }),
      ).toBeVisible({ timeout: 30_000 });
      await page.screenshot({ path: testInfo.outputPath("file-explorer-ime.png") });
    } finally {
      await workspace.cleanup();
    }
  });
});
