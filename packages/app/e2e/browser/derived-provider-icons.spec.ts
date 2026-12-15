import { mkdir } from "node:fs/promises";
import path from "node:path";
import type { Locator, Page } from "@playwright/test";
import { expect, test } from "../support/fixtures";
import { openModelPicker } from "../support/helpers/agent-profiles";
import { gotoAppShell, openSettings } from "../support/helpers/app";
import { openAgentRoute } from "../support/helpers/mock-agent";
import { connectNewWorkspaceDaemonClient } from "../support/helpers/new-workspace";
import { approveClientPluginsInUi } from "../support/helpers/plugin-execution-approval";
import { copyPluginExample } from "../support/helpers/plugin-fixture";
import { expectProviderIcon, readIconPaths } from "../support/helpers/plugin-provider-icons";
import { seedWorkspace } from "../support/helpers/seed-client";
import { getServerId } from "../support/helpers/server-id";
import { openProviderDetail, openSettingsHostSection } from "../support/helpers/settings";

const CAPTURE_DIR = process.env.PASEO_CAPTURE_DIR;

const THEMES = [
  { key: "dark", label: "default-dark" },
  { key: "light", label: "light" },
  { key: "pureBlack", label: "pure-black" },
] as const;

test.use({
  viewport: { width: 1400, height: 950 },
  deviceScaleFactor: 2,
});

async function readSurfaceSvgPaths(surface: Locator): Promise<string[]> {
  return surface
    .locator("svg")
    .first()
    .evaluate((svg) =>
      Array.from(svg.querySelectorAll("path"), (element) => element.getAttribute("d") ?? ""),
    );
}

async function setTheme(page: Page, theme: "dark" | "light" | "pureBlack"): Promise<void> {
  await page.evaluate((value) => {
    localStorage.setItem("@paseo:app-settings", JSON.stringify({ theme: value }));
  }, theme);
}

test("derived built-in and plugin providers inherit base icons across settings, model picker, and agent header", async ({
  page,
}) => {
  if (CAPTURE_DIR) {
    test.setTimeout(180_000);
  }
  const client = await connectNewWorkspaceDaemonClient();
  const previous = await client.getDaemonConfig();
  const plugin = await copyPluginExample("provider-direct");
  try {
    await client.patchDaemonConfig({
      pluginsEnabled: true,
      providers: {
        "claude-work": {
          extends: "claude",
          label: "Claude (Work)",
          description: "Derived built-in Claude profile",
          enabled: true,
          models: [{ id: "claude-sonnet-4-6", label: "Claude Sonnet 4.6" }],
        },
        "direct-work": {
          extends: "direct-example",
          label: "Direct Work",
          description: "Derived plugin provider",
          enabled: true,
        },
      },
    });
    await client.installDirectoryPlugin(plugin.directory);

    const workspace = await seedWorkspace({ repoPrefix: "derived-provider-icons-" });
    try {
      const claudeWorkAgent = await workspace.client.createAgent({
        provider: "claude-work",
        model: "claude-sonnet-4-6",
        cwd: workspace.repoPath,
        workspaceId: workspace.workspaceId,
        title: "Claude Work Agent",
      });
      const directWorkAgent = await workspace.client.createAgent({
        provider: "direct-work",
        model: "example-1",
        cwd: workspace.repoPath,
        workspaceId: workspace.workspaceId,
        title: "Direct Work Agent",
      });

      await gotoAppShell(page);
      await approveClientPluginsInUi(page, ["provider-direct-example"]);
      const pluginPaths = await readIconPaths(page, plugin.directory);

      const themesToRun = CAPTURE_DIR ? THEMES : [THEMES[0]];
      for (const theme of themesToRun) {
        const themeDir = CAPTURE_DIR ? path.join(CAPTURE_DIR, theme.label) : null;
        if (themeDir) {
          await mkdir(themeDir, { recursive: true });
          await setTheme(page, theme.key);
          await gotoAppShell(page);
        }

        // 1. Provider list
        await openSettings(page);
        await openSettingsHostSection(page, getServerId(), "providers");
        const claudeRow = page.getByTestId("provider-row-claude");
        const claudeWorkRow = page.getByTestId("provider-row-claude-work");
        const directWorkRow = page.getByTestId("provider-row-direct-work");
        await expect(claudeRow).toBeVisible({ timeout: 30_000 });
        await expect(claudeWorkRow).toBeVisible({ timeout: 30_000 });
        await expect(directWorkRow).toBeVisible({ timeout: 30_000 });
        const claudePaths = await readSurfaceSvgPaths(claudeRow);
        expect(claudePaths.length).toBeGreaterThan(0);
        await expectProviderIcon(claudeWorkRow, claudePaths);
        await expectProviderIcon(directWorkRow, pluginPaths);
        await directWorkRow.scrollIntoViewIfNeeded();
        if (themeDir) {
          await page.screenshot({ path: path.join(themeDir, "01-provider-list.png") });
        }

        // 2. Provider detail (derived built-in)
        await openProviderDetail(page, "Claude (Work)");
        await expectProviderIcon(page.getByTestId("provider-detail-page"), claudePaths);
        if (themeDir) {
          await page.screenshot({ path: path.join(themeDir, "02-provider-detail-builtin.png") });
        }
        await page.getByTestId("provider-detail-back").click();

        // 3. Provider detail (derived plugin)
        await openProviderDetail(page, "Direct Work");
        await expectProviderIcon(page.getByTestId("provider-detail-page"), pluginPaths);
        if (themeDir) {
          await page.screenshot({ path: path.join(themeDir, "03-provider-detail-plugin.png") });
        }
        await page.getByTestId("provider-detail-back").click();

        // 4. Agent header + model picker (derived built-in agent)
        await openAgentRoute(page, {
          workspaceId: workspace.workspaceId,
          agentId: claudeWorkAgent.id,
        });
        const claudeWorkTab = page.getByTestId(`workspace-tab-agent_${claudeWorkAgent.id}`);
        const directWorkTab = page.getByTestId(`workspace-tab-agent_${directWorkAgent.id}`);
        await expect(claudeWorkTab).toBeVisible({ timeout: 30_000 });
        await expect(directWorkTab).toBeVisible({ timeout: 30_000 });
        await expectProviderIcon(claudeWorkTab, claudePaths);
        await expectProviderIcon(directWorkTab, pluginPaths);
        await expectProviderIcon(
          page.getByRole("button", { name: "Select model (Claude Sonnet 4.6)", exact: true }),
          claudePaths,
        );

        await openModelPicker(page);
        const claudeWorkRail = page.getByTestId("model-provider-claude-work");
        const directWorkRail = page.getByTestId("model-provider-direct-work");
        await expect(claudeWorkRail).toBeVisible({ timeout: 30_000 });
        await expect(directWorkRail).toBeVisible({ timeout: 30_000 });
        await expectProviderIcon(claudeWorkRail, claudePaths);
        await expectProviderIcon(directWorkRail, pluginPaths);
        await expectProviderIcon(
          page.getByTestId("model-row-claude-work-claude-sonnet-4-6"),
          claudePaths,
        );
        await directWorkRail.scrollIntoViewIfNeeded();
        if (themeDir) {
          await page.screenshot({ path: path.join(themeDir, "04-model-picker.png") });
        }
        await page.keyboard.press("Escape");

        // 5. Agent header + composer trigger (derived plugin agent)
        await openAgentRoute(page, {
          workspaceId: workspace.workspaceId,
          agentId: directWorkAgent.id,
        });
        await expect(directWorkTab).toBeVisible({ timeout: 30_000 });
        await expectProviderIcon(directWorkTab, pluginPaths);
        await expectProviderIcon(
          page.getByRole("button", { name: "Select model (Example 1)", exact: true }),
          pluginPaths,
        );
        if (themeDir) {
          await page.screenshot({ path: path.join(themeDir, "05-agent-header.png") });
        }
      }
    } finally {
      await workspace.cleanup();
    }
  } finally {
    await client
      .patchDaemonConfig({
        pluginsEnabled: previous.config.pluginsEnabled,
        removeProviders: ["claude-work", "direct-work"],
      })
      .catch(() => undefined);
    await client.removePlugin("provider-direct-example").catch(() => undefined);
    await plugin.cleanup();
    await client.close();
  }
});
