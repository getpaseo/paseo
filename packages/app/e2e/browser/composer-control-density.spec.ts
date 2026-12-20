import { type Page } from "@playwright/test";
import { test, expect } from "../support/fixtures";
import {
  composerLocator,
  expectComposerVisible,
  fillComposerDraft,
  expectComposerText,
} from "../support/helpers/composer";
import { clickNewChat, gotoWorkspace } from "../support/helpers/launcher";
import { openAgentRoute, seedMockAgentWorkspace } from "../support/helpers/mock-agent";
import { seedWorkspace } from "../support/helpers/seed-client";

const VOICE_MODE = "Enable Voice mode";
const SEND = "Send message";

test.describe("Composer trailing action", () => {
  test.describe.configure({ timeout: 120_000 });

  test("swaps between voice mode and Send at wide and compact widths", async ({ page }) => {
    const agent = await seedMockAgentWorkspace({
      repoPrefix: "composer-trailing-action-",
      title: "Trailing action",
    });
    try {
      await page.setViewportSize({ width: 1280, height: 800 });
      await openAgentRoute(page, agent);
      await expectComposerVisible(page);

      for (const viewport of [
        { name: "wide", width: 1280, height: 800 },
        { name: "compact", width: 390, height: 844 },
      ]) {
        await test.step(`swap at ${viewport.name} width`, async () => {
          await page.setViewportSize({ width: viewport.width, height: viewport.height });
          const voiceButton = page.getByRole("button", { name: VOICE_MODE, exact: true });
          const sendButton = page.getByRole("button", { name: SEND, exact: true });
          await expect(voiceButton).toBeVisible();

          const composer = composerLocator(page);
          await composer.focus();
          await composer.press("x");
          await expectComposerText(page, "x");
          await expect(sendButton).toBeVisible();
          await expect(voiceButton).toHaveCount(0);

          await composer.press("Backspace");
          await expectComposerText(page, "");
          await expect(voiceButton).toBeVisible();
          await expect(sendButton).toHaveCount(0);
        });
      }
    } finally {
      await agent.cleanup();
    }
  });
});

test.describe("Composer controls folding on a touch device", () => {
  test.use({ viewport: { width: 1194, height: 834 }, isMobile: true, hasTouch: true });
  test.describe.configure({ timeout: 180_000 });

  test("an open menu stays closed after the controls fold and unfold", async ({ page }) => {
    const session = await seedMockAgentWorkspace({
      repoPrefix: "composer-density-fold-",
      title: "Folding chat",
      model: "ten-second-stream",
    });
    try {
      await openAgentRoute(page, session);
      const thinking = page.getByTestId("agent-thinking-selector").filter({ visible: true });
      const thinkingMenu = page.getByTestId("combobox-desktop-container");

      await thinking.click();
      await expect(thinkingMenu).toBeVisible();

      // Still a wide layout, but too narrow for separate controls: they fold into the model control.
      await page.setViewportSize({ width: 640, height: 834 });
      await expect(thinking).toHaveCount(0);

      await page.setViewportSize({ width: 1194, height: 834 });
      await expect(thinking).toBeVisible();
      await expect(thinkingMenu).toHaveCount(0);
    } finally {
      await session.cleanup();
    }
  });

  test("tapping folded controls on a wide tablet pane opens Agent settings with Model, Thinking, and Mode", async ({
    page,
  }) => {
    const session = await seedMockAgentWorkspace({
      repoPrefix: "composer-tablet-folded-drawer-",
      title: "Tablet folded chat",
      model: "ten-second-stream",
      thinkingOptionId: "low",
    });
    try {
      // Wide viewport (>= 600pt, tablet/iPad) whose composer pane folds controls into one pill.
      await page.setViewportSize({ width: 640, height: 960 });
      await openAgentRoute(page, session);
      await expectComposerVisible(page);

      const trigger = page.getByTestId("combined-model-selector").filter({ visible: true }).first();
      await expect(trigger).toBeVisible({ timeout: 30_000 });
      await trigger.click();

      const sheet = page.getByTestId("agent-controls-model-sheet");
      const dialog = sheet.getByRole("dialog");
      await expect(dialog).toBeVisible();
      await expect(dialog).toContainText("Agent settings");

      const modelRow = dialog.getByTestId("agent-controls-model");
      const thinkingSlider = dialog.getByTestId("agent-controls-thinking");
      const modeCard = dialog.getByTestId("mode-control");
      await expect(modelRow).toBeVisible();
      await expect(thinkingSlider).toBeVisible();
      await expect(modeCard).toBeVisible();

      // Changing thinking effort from the slider selects High immediately (independent of whether
      // the narrow folded pill has room to show the secondary thinking label beside the model name).
      const highStop = dialog.getByTestId("agent-controls-thinking-high");
      await highStop.click();
      await expect(highStop).toHaveAttribute("aria-selected", "true");

      // Drill into Model page and step back with Escape, then close with Escape.
      await modelRow.getByRole("button").click();
      await expect(dialog.getByTestId("mobile-model-page")).toBeVisible();
      await expect(dialog.getByTestId("model-search-all-input")).toBeFocused();

      await page.keyboard.press("Escape");
      await expect(modelRow).toBeVisible();
      await expect(highStop).toHaveAttribute("aria-selected", "true");
      await page.keyboard.press("Escape");
      await expect(sheet).toHaveCount(0);
    } finally {
      await session.cleanup();
    }
  });
});

test.describe("Composer trailing disc on a new chat", () => {
  test.use({ isMobile: true, hasTouch: true, viewport: { width: 1024, height: 1366 } });

  test("an empty draft holds a disabled send disc until there is something to send", async ({
    page,
  }) => {
    const workspace = await seedWorkspace({ repoPrefix: "composer-placeholder-send-" });
    try {
      await gotoWorkspace(page, workspace.workspaceId);
      await clickNewChat(page);
      const send = page
        .getByTestId("message-input-root")
        .filter({ visible: true })
        .getByRole("button", { name: "Send message", exact: true });
      await expect(send).toBeDisabled({ timeout: 30_000 });
      await fillComposerDraft(page, "Refactor the composer toolbar");
      await expect(send).toBeEnabled();
    } finally {
      await workspace.cleanup();
    }
  });
});

const SHORTCUT_MOD = process.platform === "darwin" ? "Meta" : "Control";

async function toggleModelPickerFromComposer(page: Page) {
  await composerLocator(page).focus();
  await page.keyboard.press(`${SHORTCUT_MOD}+Slash`);
}

async function expectModelPickerClosesFromSearch(page: Page) {
  const search = page.getByPlaceholder(/Search (all )?models/);
  await expect(search).toBeVisible();
  await search.focus();
  await page.keyboard.press(`${SHORTCUT_MOD}+Slash`);
  await expect(search).toBeHidden();
}

async function cycleComposerEffort(page: Page) {
  await composerLocator(page).focus();
  await page.keyboard.press(`${SHORTCUT_MOD}+Shift+Slash`);
}

function modelControl(page: Page) {
  return page.getByRole("button", { name: "Select model (Ten second stream)", exact: true });
}

function thinkingControl(page: Page, effort: string) {
  return page.getByRole("button", { name: `Select thinking option (${effort})`, exact: true });
}

async function expectShortcutHint(
  page: Page,
  control: ReturnType<typeof modelControl>,
  label: string,
) {
  await control.hover();
  const tooltip = page.getByRole("tooltip").filter({ hasText: label });
  await expect(tooltip).toContainText("/");
}

test.describe("Composer model and effort shortcuts", () => {
  test("opens and closes the model picker and wraps effort in toolbar order", async ({ page }) => {
    const agent = await seedMockAgentWorkspace({
      repoPrefix: "composer-shortcuts-",
      title: "Composer shortcuts",
      model: "ten-second-stream",
      thinkingOptionId: "high",
    });
    try {
      await openAgentRoute(page, agent);
      await expectComposerVisible(page);
      await expect(thinkingControl(page, "High")).toBeVisible();

      await test.step("Focus model search without opening its tooltip", async () => {
        await toggleModelPickerFromComposer(page);
        await expect(page.getByPlaceholder(/Search (all )?models/)).toBeFocused();
        await expect(page.getByRole("tooltip").filter({ hasText: "Change model" })).toBeHidden();
        await expectModelPickerClosesFromSearch(page);
      });

      await test.step("Show both shortcuts in the toolbar tooltips", async () => {
        await expectShortcutHint(page, modelControl(page), "Change model");
        await expectShortcutHint(page, thinkingControl(page, "High"), "Thinking mode");
      });

      await test.step("Wrap from High to Low and advance to Medium", async () => {
        await cycleComposerEffort(page);
        await expect(thinkingControl(page, "Low")).toBeVisible();
        await cycleComposerEffort(page);
        await expect(thinkingControl(page, "Medium")).toBeVisible();
      });

      await test.step("Toggle the folded picker and cycle effort in a compact window", async () => {
        await page.setViewportSize({ width: 480, height: 844 });
        const effortLabel = page.getByTestId("combined-model-selector-thinking-label");
        await expect(effortLabel).toHaveText("Medium");
        await toggleModelPickerFromComposer(page);
        const drawerModelRow = page.getByTestId("agent-controls-model");
        await expect(drawerModelRow).toBeVisible();
        await page.keyboard.press(`${SHORTCUT_MOD}+Slash`);
        await expect(drawerModelRow).toBeHidden();
        await cycleComposerEffort(page);
        await expect(effortLabel).toHaveText("High");
      });
    } finally {
      await agent.cleanup();
    }
  });
});
