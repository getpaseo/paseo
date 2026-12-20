import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import type { Page } from "@playwright/test";
import { expect, test } from "../support/fixtures";
import { gotoAppShell } from "../support/helpers/app";
import { installDaemonWebSocketGate } from "../support/helpers/daemon-websocket-gate";
import { openAgentRoute, seedMockAgentWorkspace } from "../support/helpers/mock-agent";
import { connectNewWorkspaceDaemonClient } from "../support/helpers/new-workspace";
import { approveClientPluginsInUi } from "../support/helpers/plugin-execution-approval";
import { copyPluginExample, pluginRequirements } from "../support/helpers/plugin-fixture";
import { getServerId } from "../support/helpers/server-id";
import {
  openClientHostSettings,
  openSettingsSection,
  removeCurrentHostFromSettings,
} from "../support/helpers/settings";

// ---------------------------------------------------------------------------
// Theme plugin helpers
// ---------------------------------------------------------------------------

const THEME_PLUGIN_ID = "plugin-theme-e2e";
const MANY_THEMES_PLUGIN_ID = "plugin-theme-many-e2e";
const MANY_THEMES_COUNT = 40;
const LAST_THEME_NAME = `Pack theme ${MANY_THEMES_COUNT}`;

const THEME_PLUGIN_SOURCE = `export default function contribute(plugin) {
  plugin.addTheme({
    id: "mocha",
    name: "Catppuccin Mocha",
    appearance: "dark",
    colors: {
      background: "#1e1e2e",
      foreground: "#cdd6f4",
      raised: "#313244",
      control: "#45475a",
      border: "#45475a",
      accent: "#cba6f7",
      mutedForeground: "#a6adc8",
      ring: "#6c7086",
    },
  });
  plugin.addTheme({
    id: "latte",
    name: "Catppuccin Latte",
    appearance: "light",
    colors: {
      background: "#eff1f5",
      foreground: "#4c4f69",
      raised: "#e6e9ef",
      control: "#dce0e8",
      border: "#ccd0da",
      accent: "#8839ef",
      mutedForeground: "#6c6f85",
      ring: "#9ca0b0",
    },
  });
  for (const [id, name, overrides] of [
    ["solarized-dark", "Solarized Dark", {}],
    ["solarized-dark-custom", "Solarized Dark Custom", { sidebarSelected: "#334455", foregroundExtraMuted: "#ddeeff" }],
  ]) {
    plugin.addTheme({ id, name, appearance: "dark", colors: {
      background: "#002b36", foreground: "#839496", raised: "#073642",
      control: "#073642", border: "#073642", accent: "#268bd2",
      mutedForeground: "#586e75", ring: "#93a1a1", ...overrides,
    }});
  }
  return () => {};
}`;

const MANY_THEMES_SOURCE = `export default function contribute(plugin) {
  for (let index = 1; index <= ${MANY_THEMES_COUNT}; index += 1) {
    plugin.addTheme({
      id: "pack-" + index,
      name: "Pack theme " + index,
      appearance: "dark",
      colors: {
        background: "#1e1e2e",
        foreground: "#cdd6f4",
        raised: "#313244",
        control: "#45475a",
        border: "#45475a",
        accent: "#cba6f7",
        mutedForeground: "#a6adc8",
        ring: "#6c7086",
      },
    });
  }
  return () => {};
}`;

async function withThemePlugins(
  plugins: ReadonlyArray<{ id: string; source: string }>,
  run: (controls: { removePlugin(id: string): Promise<void> }) => Promise<void>,
): Promise<void> {
  const client = await connectNewWorkspaceDaemonClient({ ownProjects: false });
  const previousConfig = await client.getDaemonConfig();
  const directories: string[] = [];
  const installedIds: string[] = [];
  try {
    await client.patchDaemonConfig({ pluginsEnabled: true });
    for (const plugin of plugins) {
      const directory = await mkdtemp(path.join(tmpdir(), `paseo-${plugin.id}-`));
      directories.push(directory);
      await writeFile(
        path.join(directory, "paseo-plugin.json"),
        JSON.stringify({ id: plugin.id, requirements: pluginRequirements }),
      );
      await writeFile(path.join(directory, "index.client.ts"), plugin.source);
      await client.installDirectoryPlugin(directory);
      installedIds.push(plugin.id);
    }
    await run({
      removePlugin: async (id) => {
        await client.removePlugin(id);
      },
    });
  } finally {
    for (const id of [...installedIds].toReversed()) {
      await client.removePlugin(id).catch(() => undefined);
    }
    await client
      .patchDaemonConfig({ pluginsEnabled: previousConfig.config.pluginsEnabled ?? false })
      .catch(() => undefined);
    await client.close().catch(() => undefined);
    await Promise.all(
      directories.map((directory) => rm(directory, { recursive: true, force: true })),
    );
  }
}

async function selectTheme(page: Page, name: string, approvePluginId?: string) {
  await page.goto("/settings");
  if (approvePluginId) {
    await approveClientPluginsInUi(page, [approvePluginId]);
  }
  await openSettingsSection(page, "appearance");
  const theme = page.getByRole("radio", { name, exact: true });
  await expect(theme).toBeVisible({ timeout: 30_000 });
  await theme.click();
  await expect(theme).toBeChecked();
}

async function expectStoredThemeSnapshot(
  page: Page,
  expected: { theme: string; pluginThemeId: string | null; snapshotName: string | null },
): Promise<void> {
  await expect
    .poll(() =>
      page.evaluate(() => {
        const raw = localStorage.getItem("@paseo:app-settings");
        if (!raw) return null;
        const parsed = JSON.parse(raw) as {
          theme?: string;
          pluginThemeId?: string | null;
          pluginThemeSnapshot?: { contribution?: { name?: string } } | null;
        };
        return {
          theme: parsed.theme ?? null,
          pluginThemeId: parsed.pluginThemeId ?? null,
          snapshotName: parsed.pluginThemeSnapshot?.contribution?.name ?? null,
        };
      }),
    )
    .toEqual(expected);
}

async function expectStoredThemeSnapshotCleared(page: Page): Promise<void> {
  await expect
    .poll(() =>
      page.evaluate(() => {
        const raw = localStorage.getItem("@paseo:app-settings");
        if (!raw) return null;
        return (JSON.parse(raw) as { pluginThemeSnapshot?: unknown }).pluginThemeSnapshot ?? null;
      }),
    )
    .toBeNull();
}

// ---------------------------------------------------------------------------
// Modal body helpers
// ---------------------------------------------------------------------------

async function openModalExample(page: Page, example: string) {
  await page.getByRole("button", { name: `Open ${example}`, exact: true }).click();
  await expect(page.getByText(`Modal example: ${example}`, { exact: true })).toBeInViewport();
}

async function closeModalExample(page: Page) {
  await page.getByRole("button", { name: "Close", exact: true }).last().click();
  await expect(page.getByText(/^Modal example:/)).toHaveCount(0);
  await expect(page.getByRole("button", { name: "Open Form", exact: true })).toBeVisible();
}

async function copyAndPasteInModal(page: Page) {
  await page.getByRole("button", { name: "Copy text", exact: true }).click();
  await expect(page.getByText("Text copied", { exact: true })).toBeVisible();
  expect(await page.evaluate(() => navigator.clipboard.readText())).toBe("Copied from Paseo");
  await page.getByRole("textbox", { name: "Paste here" }).focus();
  await page.keyboard.press("ControlOrMeta+A");
  await page.keyboard.press("ControlOrMeta+V");
  await expect(page.getByRole("textbox", { name: "Paste here" })).toHaveValue("Copied from Paseo");
}

async function scrollToLastModalRow(page: Page) {
  await page.getByRole("button", { name: "Row 1", exact: true }).hover();
  await page.mouse.wheel(0, 7000);
  await expect(page.getByRole("button", { name: "Row 100", exact: true })).toBeInViewport();
  await page.getByRole("button", { name: "Row 100", exact: true }).click();
}

async function exerciseModalBodies(page: Page) {
  await openModalExample(page, "Form");
  await copyAndPasteInModal(page);
  await closeModalExample(page);

  await openModalExample(page, "Custom inset");
  await expect(page.getByTestId("modal-example-form")).toBeVisible();
  await closeModalExample(page);

  await openModalExample(page, "Full bleed");
  await scrollToLastModalRow(page);
  await closeModalExample(page);

  await openModalExample(page, "ScrollView");
  await scrollToLastModalRow(page);
  await closeModalExample(page);

  await openModalExample(page, "FlatList");
  await page.getByRole("button", { name: "Jump to last row", exact: true }).click();
  await expect(page.getByRole("button", { name: "Row 100", exact: true })).toBeInViewport();
  await closeModalExample(page);

  await openModalExample(page, "Horizontal");
  await page.getByRole("button", { name: "Overview", exact: true }).hover();
  await page.mouse.wheel(900, 0);
  await expect(page.getByRole("button", { name: "System logs", exact: true })).toBeInViewport();
  await page.getByRole("button", { name: "System logs", exact: true }).click();
  await closeModalExample(page);
  await expect(page.getByText("Selected: System logs", { exact: true })).toBeVisible();
}

async function expectDeniedCopyFeedback(page: Page) {
  const cdp = await page.context().newCDPSession(page);
  try {
    const { targetInfo } = await cdp.send("Target.getTargetInfo");
    await cdp.send("Browser.setPermission", {
      browserContextId: targetInfo.browserContextId,
      permission: { name: "clipboard-write" },
      setting: "denied",
      origin: new URL(page.url()).origin,
    });
    expect(
      await page.evaluate(
        async () =>
          (await navigator.permissions.query({ name: "clipboard-write" as PermissionName })).state,
      ),
    ).toBe("denied");
    await openModalExample(page, "Form");
    await page.getByRole("button", { name: "Copy text", exact: true }).click();
    await expect(
      page.getByText("Could not copy text. Select the text and use Copy.", { exact: true }),
    ).toBeVisible();
    await closeModalExample(page);
  } finally {
    await cdp.detach();
  }
}

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

test("contributed themes apply across light, dark, and long theme lists, survive reload, and fall back when removed", async ({
  page,
}) => {
  test.setTimeout(180_000);
  await withThemePlugins(
    [
      { id: THEME_PLUGIN_ID, source: THEME_PLUGIN_SOURCE },
      { id: MANY_THEMES_PLUGIN_ID, source: MANY_THEMES_SOURCE },
    ],
    async ({ removePlugin }) => {
      const selected = await seedMockAgentWorkspace({
        repoPrefix: "theme-selected-",
        title: "Selected theme workspace",
      });
      try {
        const gate = await installDaemonWebSocketGate(page);
        await page.setViewportSize({ width: 1280, height: 720 });
        await page.goto("/settings");
        await approveClientPluginsInUi(page, [THEME_PLUGIN_ID, MANY_THEMES_PLUGIN_ID]);
        await expect(page.getByTestId("settings-sidebar")).toBeVisible();
        await openSettingsSection(page, "appearance");

        const systemRadio = page.getByRole("radio", { name: "System", exact: true });
        const mochaRadio = page.getByRole("radio", { name: "Catppuccin Mocha", exact: true });
        const latteRadio = page.getByRole("radio", { name: "Catppuccin Latte", exact: true });

        await test.step("light, dark, and custom override themes select and display workspace timestamps", async () => {
          await expect(mochaRadio).toBeVisible({ timeout: 30_000 });
          await latteRadio.click();
          await expect(latteRadio).toBeChecked();

          await selectTheme(page, "Solarized Dark");
          await openAgentRoute(page, selected);
          const selectedRow = page.getByTestId(
            `sidebar-workspace-row-${getServerId()}:${selected.workspaceId}`,
          );
          await expect(selectedRow).toHaveAttribute("aria-selected", "true", { timeout: 30_000 });
          await expect(selectedRow.getByTestId("sidebar-workspace-timestamp")).toBeVisible();

          await selectTheme(page, "Solarized Dark Custom");
          await openAgentRoute(page, selected);
          await expect(selectedRow).toHaveAttribute("aria-selected", "true", { timeout: 30_000 });
          await expect(selectedRow.getByTestId("sidebar-workspace-timestamp")).toBeVisible();
        });

        await test.step("scrollable theme list reaches the last contributed theme", async () => {
          await page.goto("/settings");
          await openSettingsSection(page, "appearance");
          const lastTheme = page.getByRole("radio", { name: LAST_THEME_NAME, exact: true });
          await expect(lastTheme).toBeAttached({ timeout: 30_000 });
          await lastTheme.scrollIntoViewIfNeeded();
          await lastTheme.click();
          await expect(lastTheme).toBeChecked();
        });

        await test.step("selected theme survives reload and stays cached while catalog is pending or disconnected", async () => {
          await mochaRadio.click();
          await expect(mochaRadio).toBeChecked();
          await expectStoredThemeSnapshot(page, {
            theme: "plugin",
            pluginThemeId: `${THEME_PLUGIN_ID}/theme/mocha`,
            snapshotName: "Catppuccin Mocha",
          });

          gate.holdNextClientRequest("plugin.catalog.get.request");
          await page.reload();
          await gate.waitForHeldClientRequest();
          await expect(systemRadio).toBeVisible();
          await expect(page.getByRole("radio", { checked: true })).toHaveCount(0);
          await expectStoredThemeSnapshot(page, {
            theme: "plugin",
            pluginThemeId: `${THEME_PLUGIN_ID}/theme/mocha`,
            snapshotName: "Catppuccin Mocha",
          });

          gate.releaseHeldClientRequest();
          await expect(mochaRadio).toBeChecked({ timeout: 30_000 });

          await gate.drop();
          await page.reload();
          await gate.waitForBlockedConnection();
          await expect(systemRadio).toBeVisible();
          await expect(page.getByRole("radio", { checked: true })).toHaveCount(0);
          await expectStoredThemeSnapshot(page, {
            theme: "plugin",
            pluginThemeId: `${THEME_PLUGIN_ID}/theme/mocha`,
            snapshotName: "Catppuccin Mocha",
          });
        });

        await test.step("removing the plugin falls back to System and clears the cached snapshot", async () => {
          await removePlugin(THEME_PLUGIN_ID);
          gate.restore();
          await expect(systemRadio).toBeChecked({ timeout: 30_000 });
          await expectStoredThemeSnapshotCleared(page);
        });
      } finally {
        await selected.cleanup();
      }
    },
  );
});

test("cached plugin theme falls back to System and clears snapshot when its host is removed", async ({
  page,
}) => {
  await withThemePlugins([{ id: THEME_PLUGIN_ID, source: THEME_PLUGIN_SOURCE }], async () => {
    const gate = await installDaemonWebSocketGate(page);
    await selectTheme(page, "Catppuccin Mocha", THEME_PLUGIN_ID);
    await expectStoredThemeSnapshot(page, {
      theme: "plugin",
      pluginThemeId: `${THEME_PLUGIN_ID}/theme/mocha`,
      snapshotName: "Catppuccin Mocha",
    });

    const systemRadio = page.getByRole("radio", { name: "System", exact: true });

    await gate.drop();
    await page.reload();
    await gate.waitForBlockedConnection();
    await expect(systemRadio).toBeVisible();
    await expect(page.getByRole("radio", { checked: true })).toHaveCount(0);
    await expectStoredThemeSnapshot(page, {
      theme: "plugin",
      pluginThemeId: `${THEME_PLUGIN_ID}/theme/mocha`,
      snapshotName: "Catppuccin Mocha",
    });

    await openClientHostSettings(page, getServerId());
    await removeCurrentHostFromSettings(page);
    await openSettingsSection(page, "appearance");

    await expect(systemRadio).toBeChecked({ timeout: 30_000 });
    await expectStoredThemeSnapshotCleared(page);
  });
});

test("plugin modal bodies support padding, scroll ownership, horizontal tabs, and clipboard on wide and compact layouts", async ({
  page,
  context,
}) => {
  test.setTimeout(180_000);
  const client = await connectNewWorkspaceDaemonClient({ ownProjects: false });
  const previous = await client.getDaemonConfig();
  const example = await copyPluginExample("modal-ui");
  try {
    await client.patchDaemonConfig({ pluginsEnabled: true });
    await client.installDirectoryPlugin(example.directory);
    await context.grantPermissions(["clipboard-read", "clipboard-write"]);

    await page.setViewportSize({ width: 1100, height: 800 });
    await gotoAppShell(page);
    await approveClientPluginsInUi(page, ["modal-ui-example"]);
    await page.getByRole("button", { name: "Modal examples", exact: true }).click();

    await test.step("wide dialogs", () => exerciseModalBodies(page));

    await page.setViewportSize({ width: 390, height: 844 });
    await expect(page.getByRole("button", { name: "Open Form", exact: true })).toBeVisible();
    await test.step("compact sheets", () => exerciseModalBodies(page));

    await test.step("denied clipboard writes report failure", () => expectDeniedCopyFeedback(page));
  } finally {
    await client.removePlugin("modal-ui-example").catch(() => undefined);
    await client
      .patchDaemonConfig({ pluginsEnabled: previous.config.pluginsEnabled ?? false })
      .catch(() => undefined);
    await client.close().catch(() => undefined);
    await example.cleanup();
  }
});
