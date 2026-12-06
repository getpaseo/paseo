import { writeFile } from "node:fs/promises";
import path from "node:path";
import { expect, test, type Page } from "../support/fixtures";
import { openAgentRoute, seedMockAgentWorkspace } from "../support/helpers/mock-agent";
import { connectNewWorkspaceDaemonClient } from "../support/helpers/new-workspace";
import { approveClientPluginsInUi } from "../support/helpers/plugin-execution-approval";
import { copyPluginExample } from "../support/helpers/plugin-fixture";
import { getServerId } from "../support/helpers/server-id";
import {
  closeMobileExplorer,
  expectMobileExplorerHidden,
  expectMobileExplorerVisible,
  openMobileAgentSidebar,
  selectWorkspaceInSidebar,
} from "../support/helpers/sidebar";

const WIDE = { width: 1600, height: 900 };
const COMPACT = { width: 390, height: 844 };

/**
 * Opens its panel in the Explorer of every workspace the user opens. `revision` counts the opens
 * the panel got, so a second event for the same workspace shows as `rev:2`.
 */
const OPENED_ENTRY = `import { type PluginClientContext, type PluginWorkspacePanelProps } from "@getpaseo/plugin/client";
import { Text, View } from "react-native";

function OpenedPanel({ workspaceId, revision, theme }: PluginWorkspacePanelProps) {
  return (
    <View style={{ flex: 1, padding: 16 }}>
      <Text style={{ color: theme.colors.foreground }}>{\`opened:\${workspaceId}|rev:\${revision}\`}</Text>
    </View>
  );
}

export default function contribute(client: PluginClientContext) {
  client.addWorkspacePanel({
    id: "opened",
    title: "Opened",
    icon: "Square",
    locations: ["explorer"],
    Component: OpenedPanel,
  });
  return client.on("workspace.opened", ({ layout }) => {
    layout.open({ panelId: "opened" }, { placement: { type: "explorer" } });
  });
}
`;

interface SeededWorkspace {
  agentId: string;
  workspaceId: string;
}

async function withOpenedPlugin(
  run: (workspaces: { first: SeededWorkspace; second: SeededWorkspace }) => Promise<void>,
): Promise<void> {
  const example = await copyPluginExample("workspace-layout");
  await writeFile(path.join(example.directory, "index.client.tsx"), OPENED_ENTRY);
  const seed = (title: string) =>
    seedMockAgentWorkspace({ repoPrefix: "plugin-workspace-opened-", title });
  const first = await seed("First agent");
  const second = await seed("Second agent");
  const client = await connectNewWorkspaceDaemonClient({ ownProjects: false });
  const previous = await client.getDaemonConfig();
  try {
    await client.patchDaemonConfig({ pluginsEnabled: true });
    await client.installDirectoryPlugin(example.directory);
    await run({ first, second });
  } finally {
    await client.removePlugin("workspace-layout").catch(() => undefined);
    await client.patchDaemonConfig({ pluginsEnabled: previous.config.pluginsEnabled ?? false });
    await client.close();
    await second.cleanup();
    await first.cleanup();
    await example.cleanup();
  }
}

function openedPanel(page: Page, workspaceId: string, opens: number) {
  return page
    .getByTestId("workspace-explorer-sidebar")
    .getByText(`opened:${workspaceId}|rev:${opens}`, { exact: true })
    .filter({ visible: true });
}

async function expectWorkspaceOnScreen(page: Page, workspaceId: string): Promise<void> {
  await expect(
    page.getByTestId(`workspace-deck-entry-${getServerId()}:${workspaceId}`),
  ).toBeVisible({ timeout: 30_000 });
}

test("a plugin opens its panel in the Explorer of each workspace the user opens", async ({
  page,
}) => {
  test.setTimeout(180_000);
  await withOpenedPlugin(async ({ first, second }) => {
    await page.setViewportSize(WIDE);
    await openAgentRoute(page, first);
    await approveClientPluginsInUi(page, ["workspace-layout"]);

    await test.step("a plugin that starts on a workspace hears about it", async () => {
      await expect(openedPanel(page, first.workspaceId, 1)).toBeVisible({ timeout: 30_000 });
    });

    await test.step("the next workspace the user opens gets the panel too", async () => {
      await selectWorkspaceInSidebar(page, second.workspaceId);
      await expectWorkspaceOnScreen(page, second.workspaceId);
      await expect(openedPanel(page, second.workspaceId, 1)).toBeVisible({ timeout: 30_000 });
    });

    await test.step("going back does not fire again", async () => {
      await selectWorkspaceInSidebar(page, first.workspaceId);
      await expectWorkspaceOnScreen(page, first.workspaceId);
      await expect(openedPanel(page, first.workspaceId, 1)).toBeVisible();
      await expect(openedPanel(page, first.workspaceId, 2)).toHaveCount(0);
    });
  });
});

test("a plugin opens its panel over a phone's chat when the user opens a workspace", async ({
  page,
}) => {
  test.setTimeout(180_000);
  await withOpenedPlugin(async ({ first, second }) => {
    await page.setViewportSize(COMPACT);
    await openAgentRoute(page, first);
    await approveClientPluginsInUi(page, ["workspace-layout"]);

    await test.step("the Explorer opens over the first workspace with the panel", async () => {
      await expectMobileExplorerVisible(page);
      await expect(openedPanel(page, first.workspaceId, 1)).toBeVisible({ timeout: 30_000 });
      await closeMobileExplorer(page);
      await expectMobileExplorerHidden(page);
    });

    await test.step("the second workspace gets it when the user opens it", async () => {
      await openMobileAgentSidebar(page);
      await selectWorkspaceInSidebar(page, second.workspaceId);
      await expectWorkspaceOnScreen(page, second.workspaceId);
      await expectMobileExplorerVisible(page);
      await expect(openedPanel(page, second.workspaceId, 1)).toBeVisible({ timeout: 30_000 });
      await closeMobileExplorer(page);
      await expectMobileExplorerHidden(page);
    });

    await test.step("going back leaves the Explorer closed", async () => {
      await openMobileAgentSidebar(page);
      await selectWorkspaceInSidebar(page, first.workspaceId);
      await expectWorkspaceOnScreen(page, first.workspaceId);
      await expectMobileExplorerHidden(page);
    });
  });
});
