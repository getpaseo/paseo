import type { Locator } from "@playwright/test";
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

test.use({ viewport: { width: 1400, height: 950 } });

async function readSurfaceSvgPaths(surface: Locator): Promise<string[]> {
  return surface
    .locator("svg")
    .first()
    .evaluate((svg) =>
      Array.from(svg.querySelectorAll("path"), (element) => element.getAttribute("d") ?? ""),
    );
}

test("derived built-in and plugin providers inherit base icons across settings, model picker, and agent header", async ({
  page,
}) => {
  const client = await connectNewWorkspaceDaemonClient();
  try {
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

        // Provider list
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

        // Provider detail, derived built-in then derived plugin
        await openProviderDetail(page, "Claude (Work)");
        await expectProviderIcon(page.getByTestId("provider-detail-page"), claudePaths);
        await page.getByTestId("provider-detail-back").click();
        await openProviderDetail(page, "Direct Work");
        await expectProviderIcon(page.getByTestId("provider-detail-page"), pluginPaths);
        await page.getByTestId("provider-detail-back").click();

        // Agent header and model picker, derived built-in agent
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
        await page.keyboard.press("Escape");

        // Agent header and composer trigger, derived plugin agent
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
    }
  } finally {
    await client.close();
  }
});
