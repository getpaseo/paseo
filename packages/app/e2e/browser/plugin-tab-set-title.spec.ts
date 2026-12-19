import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import type { Locator, TestInfo } from "@playwright/test";
import { expect, test, type Page } from "../support/fixtures";
import { openCommandCenter } from "../support/helpers/command-center";
import { openFileExplorer, openFileFromExplorer } from "../support/helpers/file-explorer";
import { openAgentRoute, seedMockAgentWorkspace } from "../support/helpers/mock-agent";
import { connectNewWorkspaceDaemonClient } from "../support/helpers/new-workspace";
import { approveClientPluginsInUi } from "../support/helpers/plugin-execution-approval";
import { pluginRequirements } from "../support/helpers/plugin-fixture";

const PLUGIN_ID = "tab-set-title-e2e";
const WIDE = { width: 1440, height: 900 };

const CLIENT_SOURCE = `import React from "react";
import { Pressable, Text, View } from "react-native";
import type {
  PluginAgentPanelProps,
  PluginClientContext,
  PluginFilePanelProps,
  PluginWorkspacePanelProps,
} from "@getpaseo/plugin/client";

function TitleControls({
  prefix,
  nextTitle,
  tab,
}: {
  prefix: string;
  nextTitle: string;
  tab: PluginWorkspacePanelProps["tab"];
}) {
  return (
    <View style={{ padding: 16, gap: 8 }}>
      <Text>{prefix} panel</Text>
      <Pressable
        accessibilityRole="button"
        onPress={() => tab.setTitle("  " + nextTitle + "  ")}
      >
        <Text>Set {prefix} title</Text>
      </Pressable>
      <Pressable
        accessibilityRole="button"
        onPress={() => tab.setTitle("   ")}
      >
        <Text>Whitespace {prefix} title</Text>
      </Pressable>
      <Pressable
        accessibilityRole="button"
        onPress={() => tab.setTitle(null)}
      >
        <Text>Reset {prefix} title</Text>
      </Pressable>
    </View>
  );
}

function StatusPanel({ tab }: PluginWorkspacePanelProps) {
  return <TitleControls prefix="status" nextTitle="Status (3)" tab={tab} />;
}

function ExplorerStatusPanel({ tab }: PluginWorkspacePanelProps) {
  return <TitleControls prefix="explorer" nextTitle="Explorer (7)" tab={tab} />;
}

function InspectorPanel({ tab }: PluginAgentPanelProps) {
  return <TitleControls prefix="agent" nextTitle="Inspector: live" tab={tab} />;
}

function NotesTxtPanel({ tab }: PluginFilePanelProps) {
  return <TitleControls prefix="file" nextTitle="Readout" tab={tab} />;
}

export default function contribute(client: PluginClientContext) {
  client.addWorkspacePanel({
    id: "status",
    title: "Status",
    icon: "PanelsTopLeft",
    locations: ["workspace", "explorer"],
    Component: StatusPanel,
  });
  client.addWorkspacePanel({
    id: "explorer-status",
    title: "Explorer status",
    icon: "PanelsTopLeft",
    locations: ["workspace", "explorer"],
    Component: ExplorerStatusPanel,
  });
  client.addAgentPanel({
    id: "inspector",
    title: "Inspector",
    icon: "Scan",
    locations: ["workspace", "explorer"],
    Component: InspectorPanel,
  });
  client.addFilePanel({
    id: "txt-viewer",
    title: "Custom TXT",
    icon: "FileText",
    files: { extensions: ["txt"] },
    Component: NotesTxtPanel,
  });
  client.addCommandCenterItem({
    id: "open-status",
    title: "Open status panel",
    icon: "PanelsTopLeft",
    context: "workspace",
    onSelect({ workspaceLayout }) {
      workspaceLayout.open({ panelId: "status" });
    },
  });
  client.addCommandCenterItem({
    id: "open-explorer-status",
    title: "Open explorer status panel",
    icon: "PanelsTopLeft",
    context: "workspace",
    onSelect({ workspaceLayout }) {
      workspaceLayout.open({ panelId: "explorer-status" }, { placement: { type: "explorer" } });
    },
  });
  client.addCommandCenterItem({
    id: "open-inspector",
    title: "Open inspector panel",
    icon: "Scan",
    context: "agent",
    onSelect({ workspaceLayout, agent }) {
      workspaceLayout.open({ panelId: "inspector", params: { agentId: agent.id } });
    },
  });
  return () => {};
}
`;

async function runCommand(page: Page, title: string): Promise<void> {
  const panel = await openCommandCenter(page);
  await panel.getByTestId("command-center-input").fill(title);
  await panel.getByRole("button", { name: title, exact: true }).click();
  await expect(panel).not.toBeVisible();
}

function mainPane(page: Page): Locator {
  return page.locator('[data-testid^="workspace-pane-"]').filter({ visible: true }).first();
}

function explorer(page: Page): Locator {
  return page.getByTestId("workspace-explorer-sidebar");
}

function tabChip(scope: Locator, idPart: string): Locator {
  return scope
    .locator(
      `[data-testid^="workspace-tab-"][data-testid*="${idPart}"]:not([data-testid^="workspace-tab-tooltip"]):not([data-testid^="workspace-tab-modified"])`,
    )
    .first();
}

async function capture(page: Page, testInfo: TestInfo, name: string): Promise<void> {
  const screenshot = testInfo.outputPath(`${name}.png`);
  await page.screenshot({ path: screenshot });
  await testInfo.attach(name, { path: screenshot, contentType: "image/png" });
}

test("PluginTab.setTitle updates and resets tab labels in main pane, Explorer, agent, and file panels", async ({
  page,
}, testInfo) => {
  test.setTimeout(180_000);
  const directory = await mkdtemp(path.join(tmpdir(), "paseo-plugin-tab-set-title-"));
  const workspace = await seedMockAgentWorkspace({
    repoPrefix: "plugin-tab-set-title-",
    title: "Tab Title Agent",
    repo: {
      files: [{ path: "notes.txt", content: "Sample notes\n" }],
    },
  });
  const client = await connectNewWorkspaceDaemonClient({ ownProjects: false });
  const previousConfig = await client.getDaemonConfig();

  await writeFile(
    path.join(directory, "paseo-plugin.json"),
    JSON.stringify({ id: PLUGIN_ID, requirements: pluginRequirements }),
  );
  await writeFile(path.join(directory, "index.client.tsx"), CLIENT_SOURCE);

  try {
    await client.patchDaemonConfig({ pluginsEnabled: true });
    await client.installDirectoryPlugin(directory);
    await page.setViewportSize(WIDE);
    await openAgentRoute(page, {
      workspaceId: workspace.workspaceId,
      agentId: workspace.agentId,
    });
    await approveClientPluginsInUi(page, [PLUGIN_ID]);

    await test.step("main pane workspace panel sets, trims, clears, and resets title + tooltip", async () => {
      await runCommand(page, "Open status panel");
      const tab = tabChip(mainPane(page), "_status");
      await expect(tab).toContainText("Status");
      await expect(tab).toHaveAttribute("aria-label", "Status");

      await page.getByRole("button", { name: "Set status title", exact: true }).click();
      await expect(tab).toContainText("Status (3)");
      await expect(tab).toHaveAttribute("aria-label", "Status (3)");
      await expect.poll(() => page.title()).toBe("Status (3)");
      await tab.hover();
      await expect(page.getByText("Status (3)").last()).toBeVisible();
      await capture(page, testInfo, "main-pane-title-override");

      await page.getByRole("button", { name: "Whitespace status title", exact: true }).click();
      await expect(tab).toContainText("Status");
      await expect(tab).toHaveAttribute("aria-label", "Status");

      await page.getByRole("button", { name: "Set status title", exact: true }).click();
      await expect(tab).toContainText("Status (3)");

      await page.getByRole("button", { name: "Reset status title", exact: true }).click();
      await expect(tab).toContainText("Status");
      await expect.poll(() => page.title()).toBe("Status");
    });

    await test.step("Explorer workspace panel sets and resets title", async () => {
      await runCommand(page, "Open explorer status panel");
      const explorerTab = tabChip(explorer(page), "explorer-status");
      await expect(explorerTab).toContainText("Explorer status");
      await expect(explorerTab).toHaveAttribute("aria-label", "Explorer status");

      await page.getByRole("button", { name: "Set explorer title", exact: true }).click();
      await expect(explorerTab).toContainText("Explorer (7)");
      await expect(explorerTab).toHaveAttribute("aria-label", "Explorer (7)");
      await capture(page, testInfo, "explorer-title-override");

      await page.getByRole("button", { name: "Reset explorer title", exact: true }).click();
      await expect(explorerTab).toContainText("Explorer status");
      await expect(explorerTab).toHaveAttribute("aria-label", "Explorer status");
    });

    await test.step("agent panel sets and resets title", async () => {
      await mainPane(page).getByTestId(`workspace-tab-agent_${workspace.agentId}`).click();
      await runCommand(page, "Open inspector panel");
      const agentTab = tabChip(mainPane(page), "inspector");
      await expect(agentTab).toContainText("Inspector");

      await page.getByRole("button", { name: "Set agent title", exact: true }).click();
      await expect(agentTab).toContainText("Inspector: live");

      await page.getByRole("button", { name: "Reset agent title", exact: true }).click();
      await expect(agentTab).toContainText("Inspector");
    });

    await test.step("file panel sets and resets title", async () => {
      await openFileExplorer(page);
      await openFileFromExplorer(page, "notes.txt");
      await expect(page.getByText("Open .txt files with", { exact: true })).toBeVisible();
      await page.keyboard.press("Escape");
      await expect(page.getByText("Open .txt files with", { exact: true })).toBeHidden();

      const fileTab = mainPane(page).getByTestId("workspace-tab-file_notes.txt");
      await expect(fileTab).toContainText("notes.txt");

      await page.getByRole("button", { name: "Set file title", exact: true }).click();
      await expect(fileTab).toContainText("Readout");
      await expect(fileTab).toHaveAttribute("aria-label", "Readout");

      await page.getByRole("button", { name: "Reset file title", exact: true }).click();
      await expect(fileTab).toContainText("notes.txt");
      await expect(fileTab).toHaveAttribute("aria-label", "notes.txt");
    });

    await test.step("removing the plugin clears active title override to Plugin unavailable", async () => {
      await tabChip(mainPane(page), "_status").click();
      await page.getByRole("button", { name: "Set status title", exact: true }).click();
      const tab = tabChip(mainPane(page), "_status");
      await expect(tab).toContainText("Status (3)");

      await client.removePlugin(PLUGIN_ID);
      await expect(tab).toContainText("Plugin unavailable", { timeout: 30_000 });
      await expect(tab).toHaveAttribute("aria-label", "This plugin panel is unavailable");
    });
  } finally {
    await client.removePlugin(PLUGIN_ID).catch(() => undefined);
    await client
      .patchDaemonConfig({ pluginsEnabled: previousConfig.config.pluginsEnabled ?? false })
      .catch(() => undefined);
    await client.close().catch(() => undefined);
    await workspace.cleanup().catch(() => undefined);
    await rm(directory, { recursive: true, force: true });
  }
});
