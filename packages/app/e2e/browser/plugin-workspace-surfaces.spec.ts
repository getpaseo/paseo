import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import type { Locator, Page } from "@playwright/test";
import { expect, test } from "../support/fixtures";
import { gotoAppShell } from "../support/helpers/app";
import { openCommandCenter } from "../support/helpers/command-center";
import { runWorkspaceActionFromCommandCenter } from "../support/helpers/command-center-workspace-actions";
import { submitMessage, submitMessageWithButton } from "../support/helpers/composer";
import { installDaemonWebSocketGate } from "../support/helpers/daemon-websocket-gate";
import { openFileExplorer, openFileFromExplorer } from "../support/helpers/file-explorer";
import { addConnectedHostAndReload } from "../support/helpers/hosts";
import { startIsolatedHostDaemon } from "../support/helpers/isolated-host-daemon";
import { gotoWorkspace } from "../support/helpers/launcher";
import {
  buildAgentRoute,
  openAgentRoute,
  seedMockAgentWorkspace,
} from "../support/helpers/mock-agent";
import {
  expectPhoneListOrder,
  expectPhonePluginsFolded,
  openPhoneMoreSheet,
  togglePhonePlugins,
} from "../support/helpers/phone-sidebar";
import { approveClientPluginsInUi } from "../support/helpers/plugin-execution-approval";
import {
  copyPluginExample,
  pluginRequirements,
  trackReleasedSubscriptions,
  withInstalledDirectoryPlugins,
  withInstalledPreparedPlugins,
} from "../support/helpers/plugin-fixture";
import {
  BOTS_PLUGIN_ID,
  COMPACT,
  LEGACY_PLUGIN_ID,
  SHOWCASE_PLUGIN_ID,
  WIDE,
  approveSidebarPluginsInUi,
  closeScreen,
  expectRowActive,
  footerItem,
  headerRow,
  installExtraHeaderPlugin,
  installSidebarPlugins,
  popoverBox,
  runCommand,
  visibleTestId,
} from "../support/helpers/plugin-sidebar-items";
import { seedWorkspace } from "../support/helpers/seed-client";
import { buildHostWorkspaceRoute } from "@/utils/host-routes";
import { getServerId } from "../support/helpers/server-id";
import {
  closeSheet,
  expectNoSheetOpen,
  expectOneSheetOpen,
  promptMentioning,
  sheet,
} from "../support/helpers/sheet";
import {
  closeMobileAgentSidebar,
  closeMobileExplorer,
  closeSidebarDisplayPreferences,
  expectMobileAgentSidebarHidden,
  expectMobileExplorerHidden,
  expectMobileExplorerVisible,
  openMobileAgentSidebar,
  openSidebarDisplayPage,
  pinWorkspaceFromSidebar,
  selectSidebarGrouping,
  selectWorkspaceInSidebar,
} from "../support/helpers/sidebar";
import {
  leaveSettings,
  openSidebarNavSettings,
  seedSidebarFooterPreferences,
  seedSidebarNavPreferences,
  setFooterItemVisible,
} from "../support/helpers/sidebar-nav-settings";
import { installUsageReportsFixture } from "../support/helpers/usage-reports";
import { claudeAndCodexReports } from "../support/helpers/usage-sidebar-item";
import {
  switchWorkspaceViaSidebar,
  waitForWorkspaceInSidebar,
} from "../support/helpers/workspace-ui";

// ---------------------------------------------------------------------------
// Shared workspace layout helpers
// ---------------------------------------------------------------------------

const LAYOUT_WIDE = { width: 1600, height: 900 };
const LAYOUT_AGENT_TITLE = "Layout agent";
const FILE_LINK = "README.md:1";
const NO_FILE = "Focus a file to see its outline";

const REPO_FILES = [
  { path: "README.md", content: "# Guide\n\n## Install\n" },
  { path: "notes.md", content: "# Notes\n\n## Open questions\n" },
  { path: "src/app.ts", content: "// TODO: handle errors\nexport const ready = true;\n" },
  { path: "sample.specfile", content: "spec v1\n" },
];

function paneTab(scope: Locator, title: string): Locator {
  return scope
    .getByTestId("workspace-tabs-row")
    .getByRole("button", { name: title, exact: true })
    .filter({ visible: true });
}

async function withLayoutExample(
  initialPrompt: string | undefined,
  run: (agent: { agentId: string; workspaceId: string }) => Promise<void>,
): Promise<void> {
  const example = await copyPluginExample("workspace-layout");
  const workspace = await seedMockAgentWorkspace({
    repoPrefix: "plugin-workspace-layout-",
    title: LAYOUT_AGENT_TITLE,
    repo: { files: REPO_FILES },
    initialPrompt,
  });
  try {
    await withInstalledPreparedPlugins(
      [{ id: "workspace-layout", directory: example.directory }],
      () => run(workspace),
    );
  } finally {
    await workspace.cleanup();
    await example.cleanup();
  }
}

const OPEN_ELSEWHERE_ENTRY = `import type { PluginClientContext } from "@getpaseo/plugin/client";

export default function contribute(client: PluginClientContext) {
  client.addSlashCommand({
    name: "open-elsewhere",
    description: "Open a file there, then one here",
    argumentHint: "<workspaceId>",
    context: "agent",
    onSubmit({ args, workspaceLayout }) {
      const there = client.workspaceLayout(args.trim());
      there.open({ panelId: "paseo/file", params: { path: "README.md" } });
      workspaceLayout.open({ panelId: "paseo/file", params: { path: "notes.md" } });
    },
  });
  return () => {};
}
`;

function mainPanes(page: Page): Locator {
  return page.locator('[data-testid^="workspace-pane-"]').filter({ visible: true });
}

function explorer(page: Page): Locator {
  return page.getByTestId("workspace-explorer-sidebar");
}

function agentTabs(scope: Locator): Locator {
  return scope.locator('[data-testid^="workspace-tab-agent_"]');
}

function composerIn(scope: Locator): Locator {
  return scope.getByRole("textbox", { name: "Message agent..." }).filter({ visible: true });
}

async function sendToMainChat(page: Page, text: string): Promise<void> {
  const composer = composerIn(mainPanes(page).first());
  await expect(composer).toBeEditable({ timeout: 30_000 });
  await composer.fill(text);
  await composer.press("Enter");
}

async function expectAsideChat(page: Page, input: { message: string; tabs: number }) {
  const chats = agentTabs(explorer(page));
  await expect(chats).toHaveCount(input.tabs, { timeout: 30_000 });
  await expect(chats.last()).toHaveAttribute("aria-selected", "true");
  await expect(
    explorer(page).getByTestId("user-message").getByText(input.message, { exact: true }),
  ).toBeVisible();
  await expect(composerIn(explorer(page))).toBeEditable();
}

async function tabsByPane(page: Page): Promise<string[][]> {
  const scopes = [...(await mainPanes(page).all()), explorer(page)];
  return Promise.all(
    scopes.map((scope) =>
      scope
        .getByTestId("workspace-tabs-row")
        .locator('[data-testid^="workspace-tab-"]:not([data-testid^="workspace-tab-tooltip"])')
        .evaluateAll((chips) => chips.map((chip) => chip.getAttribute("data-testid") ?? "")),
    ),
  );
}

async function expectReviewLayout(page: Page, agentId: string): Promise<void> {
  await expect(mainPanes(page)).toHaveCount(2);
  const left = mainPanes(page).first();
  const right = mainPanes(page).last();
  await expect(left.getByTestId(`workspace-tab-agent_${agentId}`)).toBeVisible();

  const review = paneTab(right, "Review");
  await expect(review).toHaveAttribute("aria-selected", "true");
  await expect(right.getByText(`Reviewing ${LAYOUT_AGENT_TITLE}`, { exact: true })).toBeVisible();
  await expect(right.getByTestId("workspace-tab-working_diff")).toHaveAttribute(
    "aria-selected",
    "false",
  );
  await expect(paneTab(explorer(page), "Findings")).toBeVisible();
}

async function openFileInFocusedPane(page: Page, name: string): Promise<void> {
  await openFileExplorer(page);
  await openFileFromExplorer(page, name);
  await expect(mainPanes(page).getByTestId(`workspace-tab-file_${name}`)).toBeVisible();
}

async function expectOutline(page: Page, lines: string[]): Promise<void> {
  const outline = page.getByTestId("workspace-layout-outline");
  for (const line of lines) {
    await expect(outline.getByText(line, { exact: true })).toHaveCount(1);
  }
}

async function switchToCompactWorkspace(page: Page, workspaceId: string): Promise<void> {
  await openMobileAgentSidebar(page);
  await selectWorkspaceInSidebar(page, workspaceId);
  await expect(
    page.getByTestId(`workspace-deck-entry-${getServerId()}:${workspaceId}`),
  ).toBeVisible();
  await expect(composerIn(page.locator("body"))).toBeEditable({ timeout: 30_000 });
}

const PARAMS_IDENTITY_AND_MIN_WIDTH_ENTRY = `import {
  type PluginAgentPanelProps,
  type PluginClientContext,
  type PluginFilePanelProps,
  type PluginWorkspacePanelProps,
  useTabState,
  useWorkspaceLayout,
} from "@getpaseo/plugin/client";
import { Pressable, Text, View } from "react-native";
import { z } from "zod";

const decisionParams = z.object({ decisionId: z.string() });
const decisionStateSchema = z.object({ note: z.string() });

function DecisionsPanel({
  params,
  revision,
  tab,
  theme,
}: PluginWorkspacePanelProps<z.infer<typeof decisionParams>>) {
  const [state, setState] = useTabState(tab, decisionStateSchema, { note: "initial" });
  return (
    <View style={{ flex: 1, padding: 16, gap: 8 }}>
      <Text style={{ color: theme.colors.foreground }}>
        {\`decision:\${params.decisionId}|rev:\${revision}|state:\${state.note}\`}
      </Text>
      <Pressable
        accessibilityRole="button"
        onPress={() => setState({ note: "pinned" })}
      >
        <Text style={{ color: theme.colors.foreground }}>Pin decision state</Text>
      </Pressable>
    </View>
  );
}

const prParams = z.object({
  prNumber: z.number(),
  commentId: z.string().optional(),
});

function PrPanel({
  workspaceId,
  params,
  revision,
  theme,
}: PluginWorkspacePanelProps<z.infer<typeof prParams>>) {
  const readBack = useWorkspaceLayout(workspaceId, (layout) => {
    const found = layout.tabs.find((entry) => entry.panelId === "workspace-layout/pr" && entry.params.prNumber === params.prNumber);
    return found ? JSON.stringify(found.params) : "missing";
  });
  return (
    <View style={{ flex: 1, padding: 16, gap: 8 }}>
      <Text style={{ color: theme.colors.foreground }}>
        {\`pr:\${params.prNumber}|comment:\${params.commentId ?? "none"}|rev:\${revision}\`}
      </Text>
      <Text style={{ color: theme.colors.foregroundMuted }}>
        {\`readback:\${params.prNumber}:\${readBack}\`}
      </Text>
    </View>
  );
}

function StaticPanel({ theme }: PluginWorkspacePanelProps) {
  return (
    <View style={{ flex: 1, padding: 16 }}>
      <Text style={{ color: theme.colors.foreground }}>Static parameterless panel</Text>
    </View>
  );
}

function WideWorkspacePanel({ theme }: PluginWorkspacePanelProps) {
  return (
    <View style={{ flex: 1, padding: 16, backgroundColor: theme.colors.surface0 }}>
      <Text style={{ color: theme.colors.foreground }}>Wide workspace panel content</Text>
    </View>
  );
}

function WideAgentPanel({ theme, params }: PluginAgentPanelProps) {
  return (
    <View style={{ flex: 1, padding: 16, backgroundColor: theme.colors.surface0 }}>
      <Text style={{ color: theme.colors.foreground }}>{\`Wide agent panel \${params.agentId}\`}</Text>
    </View>
  );
}

function WideSpecFilePanel({ theme, file }: PluginFilePanelProps) {
  return (
    <View style={{ flex: 1, padding: 16, backgroundColor: theme.colors.surface0 }}>
      <Text style={{ color: theme.colors.foreground }}>{\`Wide spec file \${file.name}\`}</Text>
    </View>
  );
}

export default function contribute(client: PluginClientContext) {
  client.addWorkspacePanel({
    id: "decisions",
    title: "Decisions",
    icon: "ListChecks",
    locations: ["explorer"],
    params: decisionParams,
    Component: DecisionsPanel,
  });
  client.addWorkspacePanel({
    id: "pr",
    title: "PR",
    icon: "GitPullRequest",
    params: prParams,
    identity: (p) => String(p.prNumber),
    Component: PrPanel,
  });
  client.addWorkspacePanel({
    id: "static",
    title: "Static",
    icon: "Square",
    locations: ["workspace", "explorer"],
    Component: StaticPanel,
  });
  client.addWorkspacePanel({
    id: "wide-board",
    title: "Wide board",
    icon: "PanelsTopLeft",
    locations: ["explorer"],
    minWidth: 480,
    Component: WideWorkspacePanel,
  });
  client.addAgentPanel({
    id: "wide-review",
    title: "Wide review",
    icon: "Scan",
    locations: ["explorer"],
    minWidth: 520,
    Component: WideAgentPanel,
  });
  client.addFilePanel({
    id: "wide-spec",
    title: "Wide spec",
    icon: "FileText",
    files: { extensions: ["specfile"] },
    minWidth: 600,
    Component: WideSpecFilePanel,
  });

  client.addCommandCenterItem({
    id: "open-decision-d1",
    title: "Open decision D1",
    icon: "ListChecks",
    context: "workspace",
    onSelect({ workspaceLayout }) {
      workspaceLayout.open({ panelId: "decisions", params: { decisionId: "D1" } });
    },
  });
  client.addCommandCenterItem({
    id: "open-decision-d2",
    title: "Open decision D2",
    icon: "ListChecks",
    context: "workspace",
    onSelect({ workspaceLayout }) {
      workspaceLayout.open({ panelId: "decisions", params: { decisionId: "D2" } });
    },
  });
  client.addCommandCenterItem({
    id: "open-pr-1a",
    title: "Open PR 1 comment a",
    icon: "GitPullRequest",
    context: "workspace",
    onSelect({ workspaceLayout }) {
      workspaceLayout.open({ panelId: "pr", params: { prNumber: 1, commentId: "a" } });
    },
  });
  client.addCommandCenterItem({
    id: "open-pr-2x",
    title: "Open PR 2 comment x",
    icon: "GitPullRequest",
    context: "workspace",
    onSelect({ workspaceLayout }) {
      workspaceLayout.open({ panelId: "pr", params: { prNumber: 2, commentId: "x" } });
    },
  });
  client.addCommandCenterItem({
    id: "open-pr-1b",
    title: "Open PR 1 comment b",
    icon: "GitPullRequest",
    context: "workspace",
    onSelect({ workspaceLayout }) {
      workspaceLayout.open({ panelId: "pr", params: { prNumber: 1, commentId: "b" } });
    },
  });
  client.addCommandCenterItem({
    id: "open-wide-board",
    title: "Open wide board",
    icon: "PanelsTopLeft",
    context: "workspace",
    onSelect({ workspaceLayout }) {
      workspaceLayout.open({ panelId: "wide-board" }, { placement: { type: "explorer" } });
    },
  });
  client.addCommandCenterItem({
    id: "open-wide-review",
    title: "Open wide review",
    icon: "Scan",
    context: "agent",
    onSelect({ workspaceLayout, agent }) {
      workspaceLayout.open(
        { panelId: "wide-review", params: { agentId: agent.id } },
        { placement: { type: "explorer" } },
      );
    },
  });
  client.addCommandCenterItem({
    id: "open-wide-spec",
    title: "Open wide spec",
    icon: "FileText",
    context: "workspace",
    onSelect({ workspaceLayout }) {
      workspaceLayout.open(
        { panelId: "paseo/file", params: { path: "sample.specfile" } },
        { placement: { type: "explorer" } },
      );
    },
  });

  return () => {};
}
`;

// ---------------------------------------------------------------------------
// Workspace panels & multi-host navigation helpers
// ---------------------------------------------------------------------------

const PANELS_PLUGIN_ID = "workspace-panel-e2e";

function isSettledWorkspaceUrl(url: URL): boolean {
  return url.pathname.includes("/workspace/") && !url.searchParams.has("open");
}

function panelsPluginClientSource(input: {
  workspaceId: string;
  agentId: string;
  remoteServerId: string;
  remoteWorkspaceId: string;
  remoteAgentId: string;
}): string {
  return `import React, { useRef } from "react";
import { Pressable, Text, View } from "react-native";
import { useAgent, useWorkspace, openExternalUrl } from "@getpaseo/plugin/client";
import { ExternalLink } from "@getpaseo/plugin/client/ui";
import { recordComposerOpen } from "./shared/rpc";

function WorkspacePanel({ workspaceId, host, layout, openScreen }) {
  const workspace = useWorkspace(workspaceId, (value) => ({ id: value.id }));
  const renderCount = useRef(0);
  renderCount.current += 1;
  return <View>
    <Text>Workspace bridge {workspace?.id}</Text>
    <Text>Workspace renders {renderCount.current}</Text>
    <Text>Host {host.id}</Text>
    <Text>Layout {layout.compact ? "compact" : "wide"}</Text>
    <Pressable accessibilityRole="button" onPress={() => openScreen({ screenId: "details", params: { source: "workspace-panel", item: workspaceId } })}><Text>Open screen from workspace panel</Text></Pressable>
  </View>;
}

function AgentPanel({ workspaceId, agentId, host, layout, openScreen }) {
  const workspace = useWorkspace(workspaceId, (value) => ({ id: value.id }));
  const agent = useAgent(agentId, (value) => ({ id: value.id }));
  return <View>
    <Text>Agent bridge {agent?.id}</Text>
    <Text>Workspace {workspace?.id}</Text>
    <Text>Host {host.id}</Text>
    <Text>Layout {layout.compact ? "compact" : "wide"}</Text>
    <Pressable accessibilityRole="button" onPress={() => openScreen({ screenId: "details", params: { source: "agent-panel", item: agentId } })}><Text>Open screen from agent panel</Text></Pressable>
  </View>;
}

function DetailsScreen({ params, openScreen }) {
  return <View>
    <Text>{"Details screen: " + params.source + " / " + params.item}</Text>
    <Pressable accessibilityRole="button" onPress={() => openScreen({ screenId: "chained", params: { from: params.source ?? "" } })}><Text>Open chained screen</Text></Pressable>
  </View>;
}

function ChainedScreen({ params }) {
  return <View><Text>{"Chained screen from " + params.from}</Text></View>;
}

function DirectCollisionSurface({ navigation }) {
  return <View>
    <Text>Direct collision surface</Text>
    <Text>{navigation.openBrowser ? "Browser available" : "Browser unavailable"}</Text>
    <ExternalLink href="https://example.com/">Plugin documentation</ExternalLink>
    <Pressable accessibilityRole="button" onPress={() => openExternalUrl("https://example.com/")}><Text>Open external plugin URL</Text></Pressable>
    {navigation ? <>
      <Pressable accessibilityRole="button" onPress={() => navigation.openWorkspace({ workspaceId: ${JSON.stringify(input.workspaceId)} })}><Text>Open workspace from plugin</Text></Pressable>
      <Pressable accessibilityRole="button" onPress={() => navigation.openAgent({ agentId: ${JSON.stringify(input.agentId)} })}><Text>Open agent from plugin</Text></Pressable>
      <Pressable accessibilityRole="button" onPress={() => navigation.openWorkspace({ serverId: ${JSON.stringify(input.remoteServerId)}, workspaceId: ${JSON.stringify(input.remoteWorkspaceId)} })}><Text>Open remote workspace from plugin</Text></Pressable>
      <Pressable accessibilityRole="button" onPress={() => navigation.openAgent({ serverId: ${JSON.stringify(input.remoteServerId)}, agentId: ${JSON.stringify(input.remoteAgentId)} })}><Text>Open remote agent from plugin</Text></Pressable>
    </> : null}
  </View>;
}

function SidebarCollisionSurface() {
  return <View><Text>Sidebar collision surface</Text></View>;
}

function contributeClient(client) {
  const pills = new Map();
  const remove = (agentId) => {
    pills.get(agentId)?.();
    pills.delete(agentId);
  };
  const apply = (update) => {
    if (update.kind === "remove") {
      remove(update.agentId);
      return;
    }
    const agent = update.agent;
    if (agent.title !== "Plugin panel context agent" || !agent.workspaceId) return;
    remove(agent.id);
    const pill = client.addComposerPill({
      id: "review",
      workspaceId: agent.workspaceId,
      agentId: agent.id,
      button: {
        title: "Open composer review",
        icon: "Scan",
        label: "Review",
        behavior: { kind: "action", async onPress() {
        await client.rpc(recordComposerOpen, { workspaceId: agent.workspaceId });
        pill.remove();
        client.openPanel("agent", {
          workspaceId: agent.workspaceId,
          agentId: agent.id,
        });
        } },
      },
    });
    pills.set(agent.id, () => pill.remove());
  };
  const lifetime = new AbortController();
  void client.paseo.agents.list({ subscribe: {}, signal: lifetime.signal }).then(({ subscription }) => {
    subscription.subscribe({
      snapshot({ entries }) {
        for (const removePill of pills.values()) removePill();
        pills.clear();
        for (const { agent } of entries) apply({ kind: "upsert", agent });
      },
      update(message) { if (message.type === "agent_update") apply(message.payload); },
    });
  }).catch((error) => { if (!lifetime.signal.aborted) console.error(error); });
  return () => {
    lifetime.abort();
    for (const removePill of pills.values()) removePill();
    pills.clear();
  };
}

export default function contribute(client) {
  client.addScreen({ id: "details", title: (params) => "Details: " + (params.source ?? ""), Component: DetailsScreen });
  client.addScreen({ id: "chained", title: "Chained", Component: ChainedScreen });
  client.addSurface("collision", DirectCollisionSurface);
  client.addSurface("sidebar-destination", SidebarCollisionSurface);
  client.addSidebarItem({ id: "collision", title: "Collision sidebar", icon: "Blocks", surface: "sidebar-destination" });
  client.addWorkspacePanel({ id: "workspace", title: "Workspace inspector", icon: "PanelsTopLeft", context: "workspace", Component: WorkspacePanel });
  client.addWorkspacePanel({ id: "agent", title: "Agent inspector", icon: "PanelTop", context: "agent", Component: AgentPanel });
  client.addCommandCenterItem({ id: "global", title: "Plugin global action", icon: "Blocks", context: "global", onSelect() {} });
  client.addCommandCenterItem({ id: "surface", title: "Open direct collision surface", icon: "Blocks", context: "workspace", onSelect({ openSurface }) { openSurface("collision"); } });
  client.addCommandCenterItem({ id: "workspace", title: "Open plugin workspace", icon: "PanelsTopLeft", context: "workspace", onSelect({ openPanel }) { openPanel("workspace"); } });
  client.addCommandCenterItem({ id: "agent", title: "Open plugin agent", icon: "PanelTop", context: "agent", onSelect({ openPanel }) { openPanel("agent"); } });
  return contributeClient(client);
}`;
}

const PANELS_SHARED_SOURCE = `import { defineRpc } from "@getpaseo/plugin";
import { z } from "zod";

export const recordComposerOpen = defineRpc({
  name: "composer.open",
  input: z.object({ workspaceId: z.string() }),
  output: z.object({ opened: z.boolean() }),
});`;

const PANELS_SERVER_SOURCE = `import { recordComposerOpen } from "./shared/rpc";

export default function contribute(server) {
  server.handle(recordComposerOpen, async ({ workspaceId }, { paseo }) => {
    await paseo.workspaces.ref(workspaceId).setTitle("Opened from composer pill");
    return { opened: true };
  });
  return () => {};
}`;

async function writePanelsPluginSources(
  directory: string,
  input: Parameters<typeof panelsPluginClientSource>[0],
): Promise<void> {
  await mkdir(path.join(directory, "shared"), { recursive: true });
  await Promise.all([
    writeFile(path.join(directory, "index.client.tsx"), panelsPluginClientSource(input)),
    writeFile(path.join(directory, "index.server.ts"), PANELS_SERVER_SOURCE),
    writeFile(path.join(directory, "shared", "rpc.ts"), PANELS_SHARED_SOURCE),
  ]);
}

async function searchCommands(page: Page, query: string) {
  const panel = await openCommandCenter(page);
  await panel.getByTestId("command-center-input").fill(query);
  return panel;
}

async function expectCommandAvailable(page: Page, title: string): Promise<void> {
  const panel = await searchCommands(page, title);
  await expect(panel.getByRole("button", { name: title, exact: true })).toBeVisible();
  await page.keyboard.press("Escape");
}

async function expectCommandUnavailable(page: Page, title: string): Promise<void> {
  const panel = await searchCommands(page, title);
  await expect(panel.getByRole("button", { name: title, exact: true })).toHaveCount(0);
  await page.keyboard.press("Escape");
}

async function openPluginExternalTab(page: Page, role: "link" | "button", name: string) {
  const opened = page.context().waitForEvent("page");
  await page.getByRole(role, { name, exact: true }).click();
  const tab = await opened;
  await tab.waitForURL("https://example.com/");
  await tab.close();
}

interface RemoteNavigationTarget {
  serverId: string;
  workspaceId: string;
  agentId: string;
}

function remoteWorkspaceRoute(target: RemoteNavigationTarget): RegExp {
  return new RegExp(
    `/h/${encodeURIComponent(target.serverId)}/workspace/${encodeURIComponent(target.workspaceId)}(?:\\?.*)?$`,
  );
}

async function openPluginScreenFromButton(
  page: Page,
  input: {
    buttonName: string;
    screenId: string;
    params: Record<string, string>;
    expectedText: string;
  },
): Promise<void> {
  await page.getByRole("button", { name: input.buttonName, exact: true }).click();
  const query = Object.entries(input.params)
    .map(([key, value]) => `${encodeURIComponent(`param.${key}`)}=${encodeURIComponent(value)}`)
    .join("&");
  await expect(page).toHaveURL(
    new RegExp(
      `/plugin/${PANELS_PLUGIN_ID}/surface/${input.screenId}\\?${query.replaceAll(".", "\\.")}$`,
    ),
  );
  await expect(page.getByText(input.expectedText, { exact: true })).toBeVisible();
}

async function closeTopPluginScreen(
  page: Page,
  options: { compact?: boolean; expectedText: string },
): Promise<void> {
  const testId = options.compact ? "header-back-button" : "plugin-surface-close";
  await page.getByTestId(testId).filter({ visible: true }).last().click();
  await expect(page.getByText(options.expectedText, { exact: true })).toBeVisible();
}

// ---------------------------------------------------------------------------
// Icons & PluginTab.setTitle combined plugin
// ---------------------------------------------------------------------------

const ICONS_AND_TITLE_PLUGIN_ID = "icons-and-tab-title-e2e";
const SVG_PATH = "M4 12l5 5L20 6";

const ICONS_AND_TITLE_SOURCE = `import React from "react";
import { Pressable, Text, View } from "react-native";
import type {
  PluginAgentPanelProps,
  PluginClientContext,
  PluginFilePanelProps,
  PluginWorkspacePanelProps,
} from "@getpaseo/plugin/client";

const checkIcon = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="3"><path d="${SVG_PATH}" /></svg>';

function BadgeIcon({ size, color }: { size: number; color: string }) {
  return <View testID="plugin-component-icon" style={{ width: size, height: size, borderRadius: size / 2, backgroundColor: color }} />;
}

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

function IconPanel() {
  return <View><Text>Plugin icon panel</Text></View>;
}

const iconPanels = [
  { id: "lucide", title: "Lucide icon panel", icon: "Scan" },
  { id: "svg", title: "SVG icon panel", icon: { svg: checkIcon } },
  { id: "component", title: "Component icon panel", icon: BadgeIcon },
];

export default function contribute(client: PluginClientContext) {
  for (const panel of iconPanels) {
    client.addWorkspacePanel({ ...panel, context: "workspace", Component: IconPanel });
    client.addCommandCenterItem({
      id: panel.id,
      title: "Open " + panel.title,
      icon: panel.icon,
      context: "workspace",
      onSelect({ openPanel }) { openPanel(panel.id); },
    });
  }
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

// ---------------------------------------------------------------------------
// Sidebar items & row badges helpers
// ---------------------------------------------------------------------------

const APP_SETTINGS_KEY = "@paseo:app-settings";
const ROW_BADGES_PLUGIN_ID = "row-badges-e2e";
const BADGE_TITLE = "Badge host workspace";

const ROW_BADGES_SOURCE = `import { WorkspaceRowBadge } from "@getpaseo/plugin/client/ui";

function Review() {
  return <WorkspaceRowBadge icon="Eye" label="In review" tone="warning" />;
}

function Docs() {
  return <WorkspaceRowBadge icon="BookOpen" label="Docs" />;
}

function IconOnly() {
  return <WorkspaceRowBadge icon="Star" />;
}

function EmptyLabel() {
  return <WorkspaceRowBadge icon="Circle" label="" />;
}

function Quiet() {
  return null;
}

function Broken() {
  throw new Error("badge failed");
}

export default function contribute(client) {
  client.addWorkspaceRowBadgeItem({ id: "review", title: "Review state", icon: "Eye", Component: Review });
  client.addWorkspaceRowBadgeItem({ id: "quiet", title: "Quiet state", icon: "Moon", Component: Quiet });
  client.addWorkspaceRowBadgeItem({ id: "broken", title: "Broken state", icon: "Bug", Component: Broken });
  client.addWorkspaceRowBadgeItem({ id: "docs", title: "Docs state", icon: "BookOpen", Component: Docs });
  client.addWorkspaceRowBadgeItem({ id: "icon", title: "Icon state", icon: "Star", Component: IconOnly });
  client.addWorkspaceRowBadgeItem({ id: "empty", title: "Empty label state", icon: "Circle", Component: EmptyLabel });
  return () => {};
}
`;

const ROW_MENU_EXAMPLE_ID = "workspace-row-menu-items";
const ROW_MENU_PLUGIN_ID = "row-menu-e2e";

const ROW_MENU_SOURCE = `import { Text } from "react-native";
import { WorkspaceRowMenuItem } from "@getpaseo/plugin/client/ui";

function Sync({ workspaceId }) {
  return (
    <WorkspaceRowMenuItem
      icon="RefreshCw"
      onSelect={async () => {
        throw new Error("Sync failed for " + workspaceId);
      }}
    />
  );
}

function Quiet() {
  return null;
}

function Broken() {
  throw new Error("menu item failed");
}

export default function contribute(client) {
  client.addWorkspaceRowMenuItem({ id: "quiet", title: "Quiet item", Component: Quiet });
  client.addWorkspaceRowMenuItem({ id: "broken", title: "Broken item", Component: Broken });
  client.addWorkspaceRowMenuItem({ id: "sync", title: "Sync workspace", Component: Sync });
  client.addScreen({
    id: "notes",
    title: "Notes",
    Component: ({ params }) => <Text>{"Notes for " + params.workspaceId}</Text>,
  });
  client.addWorkspaceRowMenuItem({
    id: "notes",
    title: "Open notes",
    Component: ({ workspaceId }) => (
      <WorkspaceRowMenuItem
        icon="NotebookPen"
        onSelect={() => client.openScreen({ screenId: "notes", params: { workspaceId } })}
      />
    ),
  });
  return () => {};
}
`;

const ROW_BUTTON_PLUGIN_ID = "row-button-e2e";
const ROW_BUTTON_TITLE = "Investigate why the nightly export drops rows when the queue restarts";

const ROW_BUTTON_SOURCE = `import { WorkspaceRowMenuItem } from "@getpaseo/plugin/client/ui";

const probe = (globalThis.__rowButtonProbe = { mounts: 0, runs: 0, finish: () => {} });

function Quiet() {
  probe.mounts += 1;
  return null;
}

function Broken() {
  probe.mounts += 1;
  throw new Error("button item failed");
}

function Slow({ workspaceId }) {
  return (
    <WorkspaceRowMenuItem
      icon="RefreshCw"
      onSelect={() => {
        probe.runs += 1;
        return new Promise((_resolve, reject) => {
          probe.finish = () => reject(new Error("Sync failed for " + workspaceId));
        });
      }}
    />
  );
}

function Several() {
  return ["First agent", "Second agent"].map((label) => (
    <WorkspaceRowMenuItem key={label} icon="Bot" label={label} onSelect={() => {}} />
  ));
}

function PerAgent({ presentation }) {
  if (presentation === "button") {
    return <WorkspaceRowMenuItem icon="Bot" label="Main agent" onSelect={() => {}} />;
  }
  return Several();
}

function Off() {
  return <WorkspaceRowMenuItem icon="Ban" disabled onSelect={() => { probe.runs += 1; }} />;
}

export default function contribute(client) {
  const add = (id, title, Component) =>
    client.addWorkspaceRowMenuItem({ id, title, button: { icon: "Blocks" }, Component });
  add("quiet", "Quiet item", Quiet);
  add("broken", "Broken item", Broken);
  add("slow", "Sync workspace", Slow);
  add("several", "Several items", Several);
  add("off", "Unavailable item", Off);
  add("per-agent", "One per agent", PerAgent);
  return () => {};
}
`;

function botRow(page: Page, rowId: string): Locator {
  return headerRow(page, BOTS_PLUGIN_ID, `bots-${rowId}`);
}

function screenTitle(page: Page): Locator {
  return page.locator('[data-testid="plugin-surface-title"]:visible').last();
}

async function expectBotScreen(page: Page, botId: string) {
  await expect(page).toHaveURL(
    new RegExp(`/plugin/${BOTS_PLUGIN_ID}/surface/bot\\?param\\.botId=${botId}$`),
  );
  await expect(page.getByText(`Bot screen: ${botId}`, { exact: true })).toBeVisible();
  await expect(screenTitle(page)).toHaveText(botId === "bot-1" ? "Bot 1" : "Bot 2");
  await expectRowActive(botRow(page, "bot-1"), botId === "bot-1");
  await expectRowActive(botRow(page, "bot-2"), botId === "bot-2");
  await expectRowActive(botRow(page, "status"), false);
}

/** Placement assertion: the popover opens to the right of its trigger row and closer to it than `elsewhere`. */
async function expectPopoverBeside(page: Page, text: string, row: Locator, elsewhere: Locator) {
  const popover = await popoverBox(page, text);
  const rowBox = await row.boundingBox();
  const otherBox = await elsewhere.boundingBox();
  expect(rowBox).not.toBeNull();
  expect(otherBox).not.toBeNull();
  expect(popover.x).toBeGreaterThanOrEqual(rowBox!.x + rowBox!.width);
  expect(Math.abs(popover.y - rowBox!.y)).toBeLessThan(Math.abs(popover.y - otherBox!.y));
}

function readAlertsObservation(page: Page): Promise<string | null> {
  return page.evaluate(
    () => (globalThis as { __botAlertsObservation?: string }).__botAlertsObservation ?? null,
  );
}

async function nextAlertsObservation(page: Page, previous: string | null): Promise<string> {
  await expect.poll(() => readAlertsObservation(page)).not.toBe(previous);
  return (await readAlertsObservation(page))!;
}

function visibleRowBadge(page: Page, label: string) {
  return page.getByLabel(label, { exact: true }).locator("visible=true");
}

function badgeLine(page: Page, label: string) {
  return visibleRowBadge(page, label).locator("xpath=../..");
}

async function toggleShowItem(page: Page, label: string, touch: boolean) {
  await openSidebarDisplayPage(page, "sidebar-display-show");
  await page.getByRole("menuitem", { name: label, exact: true }).click();
  if (touch) {
    await page
      .getByRole("button", { name: "Bottom sheet backdrop", exact: true })
      .click({ position: { x: 5, y: 5 } });
  } else {
    await closeSidebarDisplayPreferences(page);
  }
}

function sidebarRow(page: Page, workspaceId: string, serverId = getServerId()): Locator {
  return page.getByTestId(`sidebar-workspace-row-${serverId}:${workspaceId}`);
}

async function openRowMenu(
  page: Page,
  workspaceId: string,
  serverId = getServerId(),
): Promise<void> {
  const row = sidebarRow(page, workspaceId, serverId);
  await row.hover();
  await row.getByTestId(`sidebar-workspace-kebab-${serverId}:${workspaceId}`).click();
}

/** Swaps which two plugin buttons show, through the sidebar's Show menu. */
async function chooseRowButtons(page: Page, hide: string[], show: string[]): Promise<void> {
  await openSidebarDisplayPage(page, "sidebar-display-show");
  for (const [names, checked] of [
    [hide, "false"],
    [show, "true"],
  ] as const) {
    for (const name of names) {
      await menuItem(page, name).click();
      await expect(menuItem(page, name)).toHaveAttribute("aria-checked", checked);
    }
  }
  await closeSidebarDisplayPreferences(page);
}

function rowButtonProbe(page: Page): Promise<{ mounts: number; runs: number }> {
  return page.evaluate(() => {
    const { mounts, runs } = (
      globalThis as unknown as { __rowButtonProbe: { mounts: number; runs: number } }
    ).__rowButtonProbe;
    return { mounts, runs };
  });
}

async function expectRowButtonsMounted(page: Page): Promise<void> {
  await expect.poll(async () => (await rowButtonProbe(page)).mounts).toBeGreaterThan(0);
}

function finishSlowRowButton(page: Page): Promise<void> {
  return page.evaluate(() =>
    (globalThis as unknown as { __rowButtonProbe: { finish(): void } }).__rowButtonProbe.finish(),
  );
}

function menuItem(page: Page, name: string): Locator {
  return page.getByRole("menuitem", { name, exact: true });
}

/**
 * The menu focuses its first item twice: while it measures off-screen, and a frame after it is
 * placed. A key pressed between the two is undone by the second.
 */
async function waitForMenuFocus(page: Page, firstItem: string): Promise<void> {
  await expect(menuItem(page, firstItem)).toBeInViewport();
  await page.evaluate(
    () => new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve))),
  );
  await expect(menuItem(page, firstItem)).toBeFocused();
}

async function expectPageTitle(page: Page, title: string): Promise<void> {
  await expect.poll(() => page.title()).toBe(title);
}

async function expectSubscriptionReleased(
  released: Set<string>,
  subscriptionId: string,
): Promise<void> {
  await expect.poll(() => released.has(subscriptionId)).toBe(true);
}

async function scrollPhoneNavToWorkspaces(
  page: Page,
  firstNavRow: Locator,
  wsRow: Locator,
): Promise<void> {
  await expect(firstNavRow).toBeInViewport({ ratio: 1 });
  await expect(wsRow).not.toBeInViewport();
  await firstNavRow.hover();
  await page.mouse.wheel(0, 5000);
  await expect(wsRow).toBeInViewport({ ratio: 1 });
  await expect(firstNavRow).not.toBeInViewport();
}

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

test("workspace layout example arranges wide panes and follows focused files", async ({ page }) => {
  test.setTimeout(180_000);
  await withLayoutExample(undefined, async ({ agentId, workspaceId }) => {
    await page.setViewportSize(LAYOUT_WIDE);
    await openAgentRoute(page, { workspaceId, agentId });
    await approveClientPluginsInUi(page, ["workspace-layout"]);

    await test.step("/aside opens child agent chats in the Explorer", async () => {
      await sendToMainChat(page, "/aside hey");
      await expectAsideChat(page, { message: "hey", tabs: 1 });
      await expect(agentTabs(mainPanes(page))).toHaveCount(1);

      await sendToMainChat(page, "/aside again");
      await expectAsideChat(page, { message: "again", tabs: 2 });
      await expect(agentTabs(mainPanes(page))).toHaveCount(1);
    });

    await test.step("Review layout splits the workspace idempotently", async () => {
      await runCommand(page, "Review layout");
      await expectReviewLayout(page, agentId);
      const arranged = await tabsByPane(page);

      await mainPanes(page).first().getByTestId(`workspace-tab-agent_${agentId}`).click();
      await runCommand(page, "Review layout");
      await expectReviewLayout(page, agentId);
      expect(await tabsByPane(page)).toEqual(arranged);
    });

    await test.step("outline follows the focused file across split panes", async () => {
      await mainPanes(page).first().getByTestId(`workspace-tab-agent_${agentId}`).click();
      await runCommand(page, "Show outline");
      await expectOutline(page, [NO_FILE]);

      await openFileInFocusedPane(page, "README.md");
      await paneTab(explorer(page), "Outline").click();
      await expectOutline(page, ["README.md", "Guide", "Install"]);

      await runWorkspaceActionFromCommandCenter(page, "Split pane right");
      await expect(mainPanes(page)).toHaveCount(3);
      await openFileInFocusedPane(page, "notes.md");
      await paneTab(explorer(page), "Outline").click();
      await expectOutline(page, ["notes.md", "Notes", "Open questions"]);

      await mainPanes(page).getByTestId("workspace-tab-file_README.md").click();
      await expectOutline(page, ["README.md", "Guide", "Install"]);
    });
  });
});

test("workspace layout example opens over a phone's chat", async ({ page }) => {
  test.setTimeout(180_000);
  await withLayoutExample(promptMentioning(FILE_LINK), async ({ agentId, workspaceId }) => {
    await page.setViewportSize(COMPACT);
    await openAgentRoute(page, { workspaceId, agentId });
    await approveClientPluginsInUi(page, ["workspace-layout"]);

    await test.step("/aside opens Explorer over chat", async () => {
      await submitMessageWithButton(page, "/aside hey");
      await expectMobileExplorerVisible(page);
      await expectAsideChat(page, { message: "hey", tabs: 1 });
      await closeMobileExplorer(page);
      await expectMobileExplorerHidden(page);
      await expect(
        page.getByRole("button", { name: "Switch tabs (1 open)" }).filter({ visible: true }),
      ).toBeVisible();
    });

    await test.step("a file sheet updates the outline, and closing it restores it", async () => {
      await openMobileAgentSidebar(page);
      const commandCenter = await openCommandCenter(page);
      await commandCenter.getByTestId("command-center-input").fill("Show outline");
      await commandCenter.getByRole("button", { name: "Show outline", exact: true }).click();
      await expectMobileExplorerVisible(page);
      await expectOutline(page, [NO_FILE]);
      await closeMobileExplorer(page);
      await expectMobileExplorerHidden(page);

      await page.getByText(FILE_LINK, { exact: true }).first().click();
      await expect(sheet(page, "README.md")).toBeVisible();
      await expectOutline(page, ["README.md", "Guide", "Install"]);
      await closeSheet(page, "README.md");
      await expectOutline(page, [NO_FILE]);
    });
  });
});

test("a file a plugin opens in another workspace waits there on a phone", async ({ page }) => {
  test.setTimeout(180_000);
  const example = await copyPluginExample("workspace-layout");
  await writeFile(path.join(example.directory, "index.client.tsx"), OPEN_ELSEWHERE_ENTRY);
  const first = await seedMockAgentWorkspace({
    repoPrefix: "plugin-workspace-layout-",
    title: "First agent",
    repo: { files: REPO_FILES },
  });
  const second = await seedMockAgentWorkspace({
    repoPrefix: "plugin-workspace-layout-",
    title: "Second agent",
    repo: { files: REPO_FILES },
  });
  try {
    await withInstalledPreparedPlugins(
      [{ id: "workspace-layout", directory: example.directory }],
      async () => {
        await page.setViewportSize(COMPACT);
        await openAgentRoute(page, first);
        await approveClientPluginsInUi(page, ["workspace-layout"]);
        await expect(composerIn(page.locator("body"))).toBeEditable({ timeout: 30_000 });
        await switchToCompactWorkspace(page, second.workspaceId);

        await test.step("only the sheet of the workspace on screen is shown", async () => {
          await submitMessageWithButton(page, `/open-elsewhere ${first.workspaceId}`);
          await expect(sheet(page, "notes.md")).toBeVisible();
          await expectOneSheetOpen(page);
          await closeSheet(page, "notes.md");
          await expectNoSheetOpen(page);
        });

        await test.step("the other sheet is there when the user goes to its workspace", async () => {
          await switchToCompactWorkspace(page, first.workspaceId);
          await expect(sheet(page, "README.md")).toBeVisible();
          await expectOneSheetOpen(page);
          await closeSheet(page, "README.md");
          await expectNoSheetOpen(page);
        });
      },
    );
  } finally {
    await second.cleanup();
    await first.cleanup();
    await example.cleanup();
  }
});

test("reused Explorer panels, keyed workspace panels, and minWidth panels preserve params, identity, revision, and tab state", async ({
  page,
}) => {
  test.setTimeout(180_000);
  const example = await copyPluginExample("workspace-layout");
  await writeFile(
    path.join(example.directory, "index.client.tsx"),
    PARAMS_IDENTITY_AND_MIN_WIDTH_ENTRY,
  );
  const workspace = await seedMockAgentWorkspace({
    repoPrefix: "plugin-params-identity-",
    title: LAYOUT_AGENT_TITLE,
    repo: { files: REPO_FILES },
  });
  try {
    await withInstalledPreparedPlugins(
      [{ id: "workspace-layout", directory: example.directory }],
      async () => {
        await page.setViewportSize(LAYOUT_WIDE);
        await openAgentRoute(page, workspace);
        await approveClientPluginsInUi(page, ["workspace-layout"]);

        await test.step("parameterless launcher hides panels with required params and keeps parameterless ones", async () => {
          await mainPanes(page).first().getByTestId("workspace-new-tab-button").click();
          const menu = page.getByTestId("workspace-new-tab-menu").filter({ visible: true });
          await expect(menu.getByText("Static", { exact: true })).toBeVisible();
          for (const label of ["PR", "Decisions"]) {
            await expect(menu.getByText(label, { exact: true })).toHaveCount(0);
          }
          await page.keyboard.press("Escape");
        });

        await test.step("reused Explorer panel updates params in place, bumps revision, and preserves tab.state", async () => {
          await runCommand(page, "Open decision D1");
          await expect(
            explorer(page)
              .getByTestId("workspace-tabs-row")
              .getByRole("button", { name: "Decisions", exact: true }),
          ).toHaveCount(1);
          await expect(
            explorer(page).getByText("decision:D1|rev:1|state:initial", { exact: true }),
          ).toBeVisible();

          await explorer(page).getByRole("button", { name: "Pin decision state" }).click();
          await expect(
            explorer(page).getByText("decision:D1|rev:1|state:pinned", { exact: true }),
          ).toBeVisible();

          await runCommand(page, "Open decision D2");
          await expect(
            explorer(page)
              .getByTestId("workspace-tabs-row")
              .getByRole("button", { name: "Decisions", exact: true }),
          ).toHaveCount(1);
          await expect(
            explorer(page).getByText("decision:D2|rev:2|state:pinned", { exact: true }),
          ).toBeVisible();
        });

        await test.step("keyed panel opens separate tabs per identity key and updates hint params on reveal", async () => {
          await runCommand(page, "Open PR 1 comment a");
          await expect(
            mainPanes(page)
              .first()
              .getByTestId("workspace-tabs-row")
              .getByRole("button", { name: "PR", exact: true }),
          ).toHaveCount(1);
          await expect(page.getByText("pr:1|comment:a|rev:1", { exact: true })).toBeVisible();

          await runCommand(page, "Open PR 2 comment x");
          await expect(
            mainPanes(page)
              .first()
              .getByTestId("workspace-tabs-row")
              .getByRole("button", { name: "PR", exact: true }),
          ).toHaveCount(2);
          await expect(page.getByText("pr:2|comment:x|rev:1", { exact: true })).toBeVisible();

          await runCommand(page, "Open PR 1 comment b");
          await expect(
            mainPanes(page)
              .first()
              .getByTestId("workspace-tabs-row")
              .getByRole("button", { name: "PR", exact: true }),
          ).toHaveCount(2);
          await expect(page.getByText("pr:1|comment:b|rev:2", { exact: true })).toBeVisible();
          await expect(
            page.getByText('readback:1:{"prNumber":1,"commentId":"b"}', { exact: true }),
          ).toBeVisible();
        });

        await test.step("minWidth workspace, agent, and file panels open in Explorer and toggle cleanly on compact", async () => {
          await mainPanes(page)
            .first()
            .getByTestId(`workspace-tab-agent_${workspace.agentId}`)
            .click();
          await runCommand(page, "Open wide board");
          await expect(
            explorer(page).getByText("Wide workspace panel content", { exact: true }),
          ).toBeVisible();

          await runCommand(page, "Open wide review");
          await expect(
            explorer(page).getByText(`Wide agent panel ${workspace.agentId}`, { exact: true }),
          ).toBeVisible();

          await runCommand(page, "Open wide spec");
          await page.getByRole("button", { name: "Use", exact: true }).click();
          await expect(
            explorer(page).getByText("Wide spec file sample.specfile", { exact: true }),
          ).toBeVisible();

          await explorer(page)
            .getByRole("button", { name: "Browse workspace files", exact: true })
            .click();

          await page.setViewportSize(COMPACT);
          await expect(page.getByTestId("compact-shell")).toBeVisible();
          await expectMobileExplorerHidden(page);
          await page
            .getByTestId("workspace-explorer-toggle")
            .filter({ visible: true })
            .first()
            .click();
          await expectMobileExplorerVisible(page);
          await explorer(page)
            .getByTestId("workspace-tabs-row")
            .getByRole("button", { name: "Wide board", exact: true })
            .click();
          await expect(
            explorer(page).getByText("Wide workspace panel content", { exact: true }),
          ).toBeVisible();
          await closeMobileExplorer(page);
          await expectMobileExplorerHidden(page);
        });
      },
    );
  } finally {
    await workspace.cleanup();
    await example.cleanup();
  }
});

test("workspace and agent panels, Command Center, external links, and cross-host navigation", async ({
  page,
}) => {
  test.setTimeout(240_000);
  const directory = await mkdtemp(path.join(tmpdir(), "paseo-plugin-workspace-panel-e2e-"));
  const primary = await seedWorkspace({ repoPrefix: "plugin-panel-primary-" });
  const secondaryDaemon = await startIsolatedHostDaemon("plugin-panel-secondary");
  const secondary = await seedWorkspace({
    repoPrefix: "plugin-panel-secondary-",
    port: secondaryDaemon.port,
  });
  try {
    const secondaryAgent = await secondary.client.createAgent({
      provider: "mock",
      cwd: secondary.repoPath,
      workspaceId: secondary.workspaceId,
      title: "Remote plugin navigation agent",
      model: "ten-second-stream",
      modeId: "load-test",
    });
    await writeFile(
      path.join(directory, "paseo-plugin.json"),
      JSON.stringify({ id: PANELS_PLUGIN_ID, requirements: pluginRequirements }),
    );
    await writePanelsPluginSources(directory, {
      workspaceId: primary.workspaceId,
      agentId: "missing-agent",
      remoteServerId: secondaryDaemon.serverId,
      remoteWorkspaceId: secondary.workspaceId,
      remoteAgentId: secondaryAgent.id,
    });
    await withInstalledPreparedPlugins(
      [{ id: PANELS_PLUGIN_ID, directory }],
      async ({ client: primaryClient, removePlugin }) => {
        await page.setViewportSize({ width: 1280, height: 900 });
        await gotoAppShell(page);
        await approveClientPluginsInUi(page, [PANELS_PLUGIN_ID]);
        await addConnectedHostAndReload(page, {
          serverId: secondaryDaemon.serverId,
          label: "Secondary plugin host",
          port: secondaryDaemon.port,
          primaryLabel: "Primary plugin host",
        });
        await waitForWorkspaceInSidebar(page, {
          serverId: getServerId(),
          workspaceId: primary.workspaceId,
        });
        await waitForWorkspaceInSidebar(page, {
          serverId: secondaryDaemon.serverId,
          workspaceId: secondary.workspaceId,
        });

        await test.step("workspace context opens the wide panel bridge without unnecessary rerenders", async () => {
          await switchWorkspaceViaSidebar({
            page,
            serverId: getServerId(),
            workspaceId: primary.workspaceId,
          });
          await expectCommandAvailable(page, "Plugin global action");
          await expectCommandAvailable(page, "Open plugin workspace");
          await expectCommandUnavailable(page, "Open plugin agent");
          await runCommand(page, "Open plugin workspace");
          await expect(page.getByText(`Workspace bridge ${primary.workspaceId}`)).toBeVisible();
          const renderCount = Number(
            (await page.getByText(/Workspace renders \d+/).textContent())?.split(" ").at(-1),
          );
          await primaryClient.setWorkspaceTitle(primary.workspaceId, "Unrelated title update");
          await expect(page.getByTestId("workspace-header-title")).toHaveText(
            "Unrelated title update",
          );
          expect(
            Number(
              (await page.getByText(/Workspace renders \d+/).textContent())?.split(" ").at(-1),
            ),
          ).toBe(renderCount);
          await expect(page.getByText(`Host ${getServerId()}`, { exact: true })).toBeVisible();
          await expect(page.getByText("Layout wide", { exact: true })).toBeVisible();
          await openPluginScreenFromButton(page, {
            buttonName: "Open screen from workspace panel",
            screenId: "details",
            params: { source: "workspace-panel", item: primary.workspaceId },
            expectedText: `Details screen: workspace-panel / ${primary.workspaceId}`,
          });
          await openPluginScreenFromButton(page, {
            buttonName: "Open chained screen",
            screenId: "chained",
            params: { from: "workspace-panel" },
            expectedText: "Chained screen from workspace-panel",
          });
          await closeTopPluginScreen(page, {
            expectedText: `Details screen: workspace-panel / ${primary.workspaceId}`,
          });
          await closeTopPluginScreen(page, {
            expectedText: `Workspace bridge ${primary.workspaceId}`,
          });
        });

        await test.step("plugin links open browser tabs and direct/sidebar routes keep distinct kinds", async () => {
          await runCommand(page, "Open direct collision surface");
          await expect(page.getByText("Browser unavailable", { exact: true })).toBeVisible();
          await openPluginExternalTab(page, "link", "Plugin documentation");
          await openPluginExternalTab(page, "button", "Open external plugin URL");
          await expect(page.getByText("Direct collision surface", { exact: true })).toBeVisible();
          await expect(page.getByText("Sidebar collision surface", { exact: true })).toHaveCount(0);
          await page.getByTestId("plugin-surface-close").click();

          await page.getByTestId(`plugin-sidebar-${PANELS_PLUGIN_ID}-collision`).click();
          await expect(page.getByText("Sidebar collision surface", { exact: true })).toBeVisible();
          await expect(page.getByText("Direct collision surface", { exact: true })).toHaveCount(0);
          await page.getByTestId("plugin-surface-close").click();
        });

        await test.step("surface navigation opens local and remote workspace and agent routes", async () => {
          await runCommand(page, "Open direct collision surface");
          await page
            .getByRole("button", { name: "Open workspace from plugin", exact: true })
            .click();
          await page.waitForURL(isSettledWorkspaceUrl);
          await expect(page.getByTestId("workspace-header-title")).toBeVisible();

          const agent = await primary.client.createAgent({
            provider: "mock",
            cwd: primary.repoPath,
            workspaceId: primary.workspaceId,
            title: "Plugin navigation agent",
            model: "ten-second-stream",
            modeId: "load-test",
          });
          await writePanelsPluginSources(directory, {
            workspaceId: primary.workspaceId,
            agentId: agent.id,
            remoteServerId: secondaryDaemon.serverId,
            remoteWorkspaceId: secondary.workspaceId,
            remoteAgentId: secondaryAgent.id,
          });
          await primaryClient.reloadPlugin(PANELS_PLUGIN_ID);
          await approveClientPluginsInUi(page, [PANELS_PLUGIN_ID]);

          await runCommand(page, "Open direct collision surface");
          await page.getByRole("button", { name: "Open agent from plugin", exact: true }).click();
          await page.waitForURL(isSettledWorkspaceUrl);
          await expect(
            page.getByTestId(`workspace-tab-agent_${agent.id}`).filter({ visible: true }).first(),
          ).toBeVisible();

          const remoteTarget = {
            serverId: secondaryDaemon.serverId,
            workspaceId: secondary.workspaceId,
            agentId: secondaryAgent.id,
          };
          await runCommand(page, "Open direct collision surface");
          await page
            .getByRole("button", { name: "Open remote workspace from plugin", exact: true })
            .click();
          await page.waitForURL(remoteWorkspaceRoute(remoteTarget));
          await expect(
            page
              .getByTestId(
                `workspace-deck-entry-${remoteTarget.serverId}:${remoteTarget.workspaceId}`,
              )
              .getByTestId("workspace-header-title"),
          ).toBeVisible();

          await switchWorkspaceViaSidebar({
            page,
            serverId: getServerId(),
            workspaceId: primary.workspaceId,
          });
          await runCommand(page, "Open direct collision surface");
          await page
            .getByRole("button", { name: "Open remote agent from plugin", exact: true })
            .click();
          await page.waitForURL(remoteWorkspaceRoute(remoteTarget));
          await expect(
            page
              .getByTestId(`workspace-tab-agent_${remoteTarget.agentId}`)
              .filter({ visible: true })
              .first(),
          ).toBeVisible();
        });

        await test.step("switching hosts removes commands from an uninstalled host and legacy sidebar URLs resolve", async () => {
          await switchWorkspaceViaSidebar({
            page,
            serverId: secondaryDaemon.serverId,
            workspaceId: secondary.workspaceId,
          });
          await expectCommandUnavailable(page, "Plugin global action");
          await expectCommandUnavailable(page, "Open plugin workspace");

          await page.goto(
            `/h/${encodeURIComponent(getServerId())}/plugin/${PANELS_PLUGIN_ID}/collision`,
          );
          await page.waitForURL(
            new RegExp(`/plugin/${PANELS_PLUGIN_ID}/sidebar/collision(?:\\?.*)?$`),
          );
          await expect(page.getByText("Sidebar collision surface", { exact: true })).toBeVisible();
        });

        await test.step("composer pill opens compact agent panel via RPC and plugin removal shows unavailable state", async () => {
          const agent = await primary.client.createAgent({
            provider: "mock",
            cwd: primary.repoPath,
            workspaceId: primary.workspaceId,
            title: "Plugin panel context agent",
            model: "ten-second-stream",
            modeId: "load-test",
          });
          await page.goto(buildAgentRoute(primary.workspaceId, agent.id));
          await page.waitForURL(isSettledWorkspaceUrl, { timeout: 60_000 });
          await submitMessage(page, "emit 1 agent stream updates");
          await expect(page.getByRole("button", { name: "1/1 tasks" })).toBeVisible({
            timeout: 30_000,
          });
          const composerPill = page.getByRole("button", { name: "Open composer review" });
          await expect(composerPill).toContainText("Review");
          await page.setViewportSize(COMPACT);
          await expect(composerPill).toBeVisible();
          await composerPill.click();
          await expect(page.getByTestId("workspace-header-title")).toHaveText(
            "Opened from composer pill",
          );
          await expect(page.getByText(`Agent bridge ${agent.id}`)).toBeVisible();
          await expect(page.getByText("Layout compact", { exact: true })).toBeVisible();

          await page.goto(buildAgentRoute(primary.workspaceId, agent.id));
          await page.waitForURL(isSettledWorkspaceUrl, { timeout: 60_000 });
          await expect(page.getByRole("button", { name: "Open composer review" })).toBeVisible();
          await page.getByRole("button", { name: "Open menu", exact: true }).click();
          await expect(page.getByTestId("sidebar-search")).toBeVisible();
          await runCommand(page, "Open plugin agent");
          await expectMobileAgentSidebarHidden(page);
          await expect(page.getByText(`Agent bridge ${agent.id}`)).toBeVisible();
          await expect(
            page.getByText(`Workspace ${primary.workspaceId}`, { exact: true }),
          ).toBeVisible();
          await expect(page.getByText(`Host ${getServerId()}`, { exact: true })).toBeVisible();
          await expect(page.getByText("Layout compact", { exact: true })).toBeVisible();
          await openPluginScreenFromButton(page, {
            buttonName: "Open screen from agent panel",
            screenId: "details",
            params: { source: "agent-panel", item: agent.id },
            expectedText: `Details screen: agent-panel / ${agent.id}`,
          });
          await closeTopPluginScreen(page, {
            compact: true,
            expectedText: `Agent bridge ${agent.id}`,
          });

          await removePlugin(PANELS_PLUGIN_ID);
          await expect(
            page.getByText("This plugin panel is unavailable.", { exact: true }),
          ).toBeVisible({ timeout: 30_000 });
          await page.getByRole("button", { name: "Open menu", exact: true }).click();
          await expect(page.getByTestId("sidebar-search")).toBeVisible();
          await expectCommandUnavailable(page, "Open plugin agent");
        });
      },
    );
  } finally {
    await primary.cleanup().catch(() => undefined);
    await secondary.cleanup().catch(() => undefined);
    await secondaryDaemon.close().catch(() => undefined);
    await rm(directory, { recursive: true, force: true });
  }
});

test("panels render Lucide, SVG, and component icons and update or reset tab titles", async ({
  page,
}) => {
  test.setTimeout(180_000);
  const workspace = await seedMockAgentWorkspace({
    repoPrefix: "plugin-icons-titles-",
    title: "Tab Title Agent",
    repo: { files: [{ path: "notes.txt", content: "Sample notes\n" }] },
  });
  try {
    await withInstalledDirectoryPlugins(
      [{ id: ICONS_AND_TITLE_PLUGIN_ID, source: ICONS_AND_TITLE_SOURCE }],
      async ({ removePlugin }) => {
        await page.setViewportSize(WIDE);
        await openAgentRoute(page, {
          workspaceId: workspace.workspaceId,
          agentId: workspace.agentId,
        });
        await approveClientPluginsInUi(page, [ICONS_AND_TITLE_PLUGIN_ID]);

        await test.step("Command Center rows and workspace panel tabs draw Lucide, SVG, and component icons", async () => {
          const panel = await openCommandCenter(page);
          await panel.getByTestId("command-center-input").fill("icon panel");
          for (const title of ["Lucide icon panel", "SVG icon panel", "Component icon panel"]) {
            await expect(
              panel.getByRole("button", { name: `Open ${title}`, exact: true }),
            ).toBeVisible();
          }
          await expect(
            panel
              .getByRole("button", { name: "Open SVG icon panel", exact: true })
              .locator(`path[d="${SVG_PATH}"]`),
          ).toBeVisible();
          await expect(
            panel
              .getByRole("button", { name: "Open Component icon panel", exact: true })
              .getByTestId("plugin-component-icon"),
          ).toBeVisible();
          await page.keyboard.press("Escape");

          await runCommand(page, "Open Lucide icon panel");
          await runCommand(page, "Open SVG icon panel");
          await runCommand(page, "Open Component icon panel");
          await expect(
            paneTab(mainPanes(page).first(), "Lucide icon panel").locator("svg"),
          ).toBeVisible();
          await expect(
            paneTab(mainPanes(page).first(), "SVG icon panel").locator(`path[d="${SVG_PATH}"]`),
          ).toBeVisible();
          await expect(
            paneTab(mainPanes(page).first(), "Component icon panel").getByTestId(
              "plugin-component-icon",
            ),
          ).toBeVisible();
        });

        await test.step("main pane workspace panel sets, trims, clears, and resets title and tooltip", async () => {
          await runCommand(page, "Open status panel");
          const statusTab = paneTab(mainPanes(page).first(), "Status");
          const renamedStatusTab = paneTab(mainPanes(page).first(), "Status (3)");
          await expect(statusTab).toContainText("Status");
          await expect(statusTab).toHaveAttribute("aria-label", "Status");

          await page.getByRole("button", { name: "Set status title", exact: true }).click();
          await expect(renamedStatusTab).toContainText("Status (3)");
          await expect(renamedStatusTab).toHaveAttribute("aria-label", "Status (3)");
          await expectPageTitle(page, "Status (3)");
          await renamedStatusTab.hover();
          await expect(page.getByText("Status (3)").last()).toBeVisible();

          await page.getByRole("button", { name: "Whitespace status title", exact: true }).click();
          await expect(statusTab).toContainText("Status");
          await expect(statusTab).toHaveAttribute("aria-label", "Status");

          await page.getByRole("button", { name: "Set status title", exact: true }).click();
          await expect(renamedStatusTab).toContainText("Status (3)");

          await page.getByRole("button", { name: "Reset status title", exact: true }).click();
          await expect(statusTab).toContainText("Status");
          await expectPageTitle(page, "Status");
        });

        await test.step("Explorer workspace panel sets and resets title", async () => {
          await runCommand(page, "Open explorer status panel");
          const explorerTab = paneTab(explorer(page), "Explorer status");
          const renamedExplorerTab = paneTab(explorer(page), "Explorer (7)");
          await expect(explorerTab).toContainText("Explorer status");
          await expect(explorerTab).toHaveAttribute("aria-label", "Explorer status");

          await page.getByRole("button", { name: "Set explorer title", exact: true }).click();
          await expect(renamedExplorerTab).toContainText("Explorer (7)");
          await expect(renamedExplorerTab).toHaveAttribute("aria-label", "Explorer (7)");

          await page.getByRole("button", { name: "Reset explorer title", exact: true }).click();
          await expect(explorerTab).toContainText("Explorer status");
          await expect(explorerTab).toHaveAttribute("aria-label", "Explorer status");
        });

        await test.step("agent panel and file panel set and reset titles", async () => {
          await mainPanes(page)
            .first()
            .getByTestId(`workspace-tab-agent_${workspace.agentId}`)
            .click();
          await runCommand(page, "Open inspector panel");
          const agentTab = paneTab(mainPanes(page).first(), "Inspector");
          const renamedAgentTab = paneTab(mainPanes(page).first(), "Inspector: live");
          await expect(agentTab).toContainText("Inspector");
          await page.getByRole("button", { name: "Set agent title", exact: true }).click();
          await expect(renamedAgentTab).toContainText("Inspector: live");
          await page.getByRole("button", { name: "Reset agent title", exact: true }).click();
          await expect(agentTab).toContainText("Inspector");

          await openFileExplorer(page);
          await openFileFromExplorer(page, "notes.txt");
          await expect(page.getByText("Open .txt files with", { exact: true })).toBeVisible();
          await page.keyboard.press("Escape");
          await expect(page.getByText("Open .txt files with", { exact: true })).toBeHidden();

          const fileTab = mainPanes(page).first().getByTestId("workspace-tab-file_notes.txt");
          await expect(fileTab).toContainText("notes.txt");
          await page.getByRole("button", { name: "Set file title", exact: true }).click();
          await expect(fileTab).toContainText("Readout");
          await expect(fileTab).toHaveAttribute("aria-label", "Readout");
          await page.getByRole("button", { name: "Reset file title", exact: true }).click();
          await expect(fileTab).toContainText("notes.txt");
          await expect(fileTab).toHaveAttribute("aria-label", "notes.txt");
        });

        await test.step("removing the plugin clears active title override to Plugin unavailable", async () => {
          await paneTab(mainPanes(page).first(), "Status").click();
          await page.getByRole("button", { name: "Set status title", exact: true }).click();
          await expect(paneTab(mainPanes(page).first(), "Status (3)")).toContainText("Status (3)");

          await removePlugin(ICONS_AND_TITLE_PLUGIN_ID);
          const unavailableTab = paneTab(
            mainPanes(page).first(),
            "This plugin panel is unavailable",
          ).and(mainPanes(page).first().locator('[aria-selected="true"]'));
          await expect(unavailableTab).toContainText("Plugin unavailable", { timeout: 30_000 });
          await expect(unavailableTab).toHaveAttribute(
            "aria-label",
            "This plugin panel is unavailable",
          );
        });
      },
    );
  } finally {
    await workspace.cleanup().catch(() => undefined);
  }
});

test("sidebar showcase, grouped bot rows, dynamic observations, and phone layout", async ({
  page,
}) => {
  test.setTimeout(240_000);
  const workspace = await seedWorkspace({ repoPrefix: "plugin-sidebar-items-" });
  const plugins = await installSidebarPlugins();
  const released = trackReleasedSubscriptions(page);
  try {
    await installUsageReportsFixture(page, { lists: [() => claudeAndCodexReports()] });
    await seedSidebarFooterPreferences(page, [{ key: "usage", visible: true }]);
    await page.setViewportSize(WIDE);
    await gotoWorkspace(page, workspace.workspaceId);
    await approveSidebarPluginsInUi(page);

    const deploysRow = headerRow(page, SHOWCASE_PLUGIN_ID, "deploys");
    const sync = footerItem(page, SHOWCASE_PLUGIN_ID, "sync");
    const bot1 = botRow(page, "bot-1");
    const bot2 = botRow(page, "bot-2");
    const status = botRow(page, "status");
    await expect(deploysRow).toBeVisible({ timeout: 30_000 });
    await expect(sync).toBeVisible();
    await expect(bot1).toBeVisible();

    await test.step("throwing items render nothing and showcase header, trailing action, footer popover, and commands work", async () => {
      await expect(visibleTestId(page, `plugin-sidebar-${SHOWCASE_PLUGIN_ID}-broken`)).toHaveCount(
        0,
      );
      await expect(footerItem(page, SHOWCASE_PLUGIN_ID, "broken")).toHaveCount(0);
      await expect(page.getByText("Plugin failed", { exact: false })).toHaveCount(0);
      await expect(visibleTestId(page, "sidebar-settings")).toBeVisible();

      await expectRowActive(deploysRow, false);
      await deploysRow.click();
      await expect(page).toHaveURL(new RegExp(`/plugin/${SHOWCASE_PLUGIN_ID}/surface/deploys`));
      await expect(page.getByText("Deploys screen body", { exact: true })).toBeVisible();
      await expect(screenTitle(page)).toHaveText("Deploys");
      await expectRowActive(deploysRow, true);
      await closeScreen(page);
      await expectRowActive(deploysRow, false);

      await page.getByRole("button", { name: "Refresh deploys", exact: true }).click();
      await expect(deploysRow).toHaveAccessibleName("Deploys (refreshed 1)");
      await expect(page).not.toHaveURL(/\/plugin\//);
      await expect(page.getByText("Deploys screen body", { exact: true })).toHaveCount(0);

      await expect(sync).toHaveAccessibleName("Sync");
      await expect(visibleTestId(page, "sidebar-usage")).toBeVisible();
      await sync.click();
      const popover = await popoverBox(page);
      const buttonBox = (await sync.boundingBox())!;
      await expect(page.getByText("Presentation: wide", { exact: true })).toBeVisible();
      expect(popover.y + popover.height).toBeLessThanOrEqual(buttonBox.y);
      await page.getByRole("button", { name: "Open deploys from popover", exact: true }).click();
      await expect(page.getByText("Deploys screen body", { exact: true })).toBeVisible();
      await expect(page.getByText("Sync details", { exact: true })).toHaveCount(0);
      await closeScreen(page);

      await runCommand(page, "Open deploys");
      await expect(page.getByText("Deploys screen body", { exact: true })).toBeVisible();
      await expectRowActive(deploysRow, true);
      await closeScreen(page);

      await runCommand(page, "Open plugin workspaces");
      await expect(screenTitle(page)).toHaveText("Workspaces");
      await expect(
        page.getByText(`Workspace ${workspace.workspaceId}`, { exact: true }),
      ).toBeVisible();
      await expect(page.getByText("Plugin failed", { exact: false })).toHaveCount(0);

      await page.keyboard.press("ControlOrMeta+b");
      await expect(page.getByTestId("sidebar-global-new-workspace")).not.toBeVisible();
      await expect(visibleTestId(page, "menu-button")).toBeVisible();
      await visibleTestId(page, "menu-button").click();
      await expect(page.getByTestId("sidebar-global-new-workspace")).toBeVisible();
      await closeScreen(page);
    });

    await test.step("grouped bot header item renders rows in order, navigates with params, and anchors popovers", async () => {
      await expect(bot1).toHaveAccessibleName("Bot 1");
      await expect(bot2).toHaveAccessibleName("Bot 2");
      await expect(status).toHaveAccessibleName("Bot status");
      await expectPhoneListOrder(page, [
        `plugin-sidebar-${BOTS_PLUGIN_ID}-bots-bot-1`,
        `plugin-sidebar-${BOTS_PLUGIN_ID}-bots-bot-2`,
        `plugin-sidebar-${BOTS_PLUGIN_ID}-bots-status`,
      ]);

      await bot2.click();
      await expectBotScreen(page, "bot-2");
      await page.reload();
      await expectBotScreen(page, "bot-2");

      await bot1.click();
      await expectBotScreen(page, "bot-1");
      await page.goBack();
      await expectBotScreen(page, "bot-2");

      await status.click();
      await expectPopoverBeside(page, "Bot status details", status, bot1);
      await page.getByRole("button", { name: "Close bot status", exact: true }).click();
      await expect(page.getByText("Bot status details", { exact: true })).toHaveCount(0);

      await page.getByRole("button", { name: "More for Bot 2", exact: true }).click();
      await expectPopoverBeside(page, "Bot 2 options", bot2, status);
      await page.getByRole("button", { name: "Close Bot 2 options", exact: true }).click();
      await expect(page.getByText("Bot 2 options", { exact: true })).toHaveCount(0);

      await runCommand(page, "Open bot 3 on server x");
      await expect(page.getByText("Bot screen: bot-3", { exact: true })).toBeVisible();
      await expect(page.getByText("serverId param: x", { exact: true })).toBeVisible();
      await expect(screenTitle(page)).toHaveText("Bot");
      await page.reload();
      await expect(page.getByText("serverId param: x", { exact: true })).toBeVisible();

      await openSidebarNavSettings(page);
      const header = page.getByTestId("sidebar-nav-section-header");
      await expect(
        header.getByTestId(`sidebar-nav-item-plugin:${BOTS_PLUGIN_ID}:bots`),
      ).toHaveCount(1);
      await expect(header.getByText("Bots", { exact: true })).toHaveCount(1);
      await expect(header.getByText("Bot 1", { exact: true })).toHaveCount(0);
      await leaveSettings(page);
    });

    await test.step("dynamic footer item adds/removes cleanly and closes observations when hidden or removed", async () => {
      const alerts = footerItem(page, BOTS_PLUGIN_ID, "alerts");
      await expect(alerts).toHaveCount(0);

      await runCommand(page, "Add bot alerts");
      await expect(alerts).toBeVisible();
      await expect(alerts).toHaveAccessibleName("Bot alerts");
      const first = await nextAlertsObservation(page, null);
      expect(released.has(first)).toBe(false);

      await openSidebarNavSettings(page);
      await setFooterItemVisible(page, `plugin:${BOTS_PLUGIN_ID}:alerts`, false);
      await expectSubscriptionReleased(released, first);
      await setFooterItemVisible(page, `plugin:${BOTS_PLUGIN_ID}:alerts`, true);
      await leaveSettings(page);

      await expect(alerts).toBeVisible();
      const second = await nextAlertsObservation(page, first);
      expect(released.has(second)).toBe(false);
      await runCommand(page, "Remove bot alerts");
      await expect(alerts).toHaveCount(0);
      await expectSubscriptionReleased(released, second);
    });

    await test.step("top bar New workspace button advertises its shortcut and opens /new", async () => {
      const newWorkspace = visibleTestId(page, "sidebar-global-new-workspace");
      await newWorkspace.hover();
      await expect(
        page.getByTestId("sidebar-global-new-workspace-tooltip").getByText("Ctrl+N", {
          exact: true,
        }),
      ).toBeVisible();
      await newWorkspace.click();
      await expect(page).toHaveURL(/\/new(\?|$)/);
    });

    await test.step("on a phone the footer item is a More row whose popover is a bottom sheet", async () => {
      await page.setViewportSize(COMPACT);
      await page.getByRole("button", { name: "Open menu", exact: true }).first().click();
      const compactDeploys = headerRow(page, SHOWCASE_PLUGIN_ID, "deploys");
      await compactDeploys.scrollIntoViewIfNeeded();
      await expect(compactDeploys).toBeInViewport();
      await openPhoneMoreSheet(page);
      const compactSync = footerItem(page, SHOWCASE_PLUGIN_ID, "sync");
      await expect(compactSync).toBeInViewport();
      await compactSync.click();
      await expect(page.getByText("Presentation: compact", { exact: true })).toBeVisible();
      const sheetBox = await popoverBox(page);
      expect(sheetBox.y).toBeGreaterThan(COMPACT.height / 2);
      await page.getByRole("button", { name: "Close sync details", exact: true }).click();
      await expect(page.getByText("Sync details", { exact: true })).toHaveCount(0);
    });
  } finally {
    await plugins.cleanup();
    await workspace.cleanup();
  }
});

test("a popover opens a workspace through navigation and closes", async ({ page }) => {
  const workspace = await seedWorkspace({ repoPrefix: "plugin-sidebar-items-" });
  const plugins = await installSidebarPlugins();
  const { workspaceId } = workspace;
  const workspaceRoute = buildHostWorkspaceRoute(getServerId(), workspaceId);
  const openWorkspace = (current: Page) =>
    current.getByRole("button", {
      name: `Open workspace ${workspaceId} from popover`,
      exact: true,
    });
  try {
    await test.step("on a wide layout the popover closes after navigating", async () => {
      await page.setViewportSize(WIDE);
      await gotoAppShell(page);
      await approveSidebarPluginsInUi(page);
      const deploys = headerRow(page, SHOWCASE_PLUGIN_ID, "deploys");
      await expect(deploys).toBeVisible({ timeout: 30_000 });
      await deploys.click();
      await expect(page.getByText("Deploys screen body", { exact: true })).toBeVisible();
      await footerItem(page, SHOWCASE_PLUGIN_ID, "sync").click();
      await openWorkspace(page).click();
      await expect(page).toHaveURL(workspaceRoute);
      await expect(page.getByText("Sync details", { exact: true })).toHaveCount(0);
    });

    await test.step("on a compact layout the sheet, the More sheet and the sidebar close", async () => {
      await page.setViewportSize(COMPACT);
      await gotoAppShell(page);
      await page.getByRole("button", { name: "Open menu", exact: true }).first().click();
      const moreSheet = await openPhoneMoreSheet(page);
      await footerItem(page, SHOWCASE_PLUGIN_ID, "sync").click();
      await openWorkspace(page).click();
      await expect(page).toHaveURL(workspaceRoute);
      await expect(page.getByText("Sync details", { exact: true })).toHaveCount(0);
      await expect(moreSheet).toBeHidden();
      await expectMobileAgentSidebarHidden(page);
    });
  } finally {
    await plugins.cleanup();
    await workspace.cleanup();
  }
});

test("phone sidebar lists Plugins, Pinned, Workspaces, folds Plugins, and scrolls nav rows", async ({
  page,
}) => {
  test.setTimeout(180_000);
  const workspace = await seedWorkspace({ repoPrefix: "plugin-phone-sidebar-" });
  const plugins = await installSidebarPlugins();
  try {
    await gotoAppShell(page);
    await approveSidebarPluginsInUi(page);
    await pinWorkspaceFromSidebar(page, workspace.workspaceId);
    await page.setViewportSize(COMPACT);
    await openMobileAgentSidebar(page);

    await test.step("list reads Plugins, Pinned, then Workspaces, and Plugins folds across reopen", async () => {
      await expectPhoneListOrder(page, [
        "sidebar-plugins-header",
        "sidebar-plugins",
        "sidebar-pinned-section-header",
        "sidebar-workspaces-section-header",
      ]);
      await togglePhonePlugins(page);
      await expectPhonePluginsFolded(page, true);
      await expectPhoneListOrder(page, [
        "sidebar-plugins-header",
        "sidebar-pinned-section-header",
        "sidebar-workspaces-section-header",
      ]);
      await closeMobileAgentSidebar(page);
      await openMobileAgentSidebar(page);
      await expectPhonePluginsFolded(page, true);
      await togglePhonePlugins(page);
      await expectPhonePluginsFolded(page, false);
      await expect(botRow(page, "status")).toBeVisible();
      await expect(botRow(page, "bot-1")).toBeInViewport();
    });

    await test.step("on a short phone the nav rows scroll with the workspace list across groupings", async () => {
      await closeMobileAgentSidebar(page);
      await page.setViewportSize({ width: 390, height: 420 });
      await openMobileAgentSidebar(page);
      const wsRow = visibleTestId(
        page,
        `sidebar-workspace-row-${getServerId()}:${workspace.workspaceId}`,
      );
      const firstNavRow = visibleTestId(page, "sidebar-plugins-header");

      await scrollPhoneNavToWorkspaces(page, firstNavRow, wsRow);
      await wsRow.click();
      await expect(wsRow).not.toBeInViewport();
      await openMobileAgentSidebar(page);
      await expect(wsRow).toBeInViewport({ ratio: 1 });
      await expect(firstNavRow).not.toBeInViewport();

      await selectSidebarGrouping(page, "status");
      await scrollPhoneNavToWorkspaces(page, firstNavRow, wsRow);

      await botRow(page, "status").scrollIntoViewIfNeeded();
      await botRow(page, "status").click();
      await expect(page.getByText("Bot status details", { exact: true })).toBeVisible();
    });
  } finally {
    await plugins.cleanup();
    await workspace.cleanup();
  }
});

test("short desktop sidebar scrolls navigation without moving workspaces", async ({ page }) => {
  const workspace = await seedWorkspace({ repoPrefix: "plugin-short-sidebar-" });
  const plugins = await installSidebarPlugins();
  const extraPlugin = await installExtraHeaderPlugin();
  try {
    await seedSidebarFooterPreferences(page, [{ key: "usage", visible: false }]);
    await seedSidebarNavPreferences(page, [
      { key: `plugin:${extraPlugin.id}:extra`, visible: true },
    ]);
    await page.setViewportSize({ width: 1280, height: 480 });
    await gotoAppShell(page);
    await approveSidebarPluginsInUi(page, [extraPlugin.id]);
    await expect(botRow(page, "status")).toBeAttached();
    const wsRow = visibleTestId(
      page,
      `sidebar-workspace-row-${getServerId()}:${workspace.workspaceId}`,
    );
    await expect(wsRow).toBeInViewport({ ratio: 1 });
    await expect(botRow(page, "status")).not.toBeInViewport();

    await visibleTestId(page, "sidebar-nav-scroll").hover();
    await page.mouse.wheel(0, 800);
    await expect(botRow(page, "status")).toBeInViewport({ ratio: 1 });
    await expect(wsRow).toBeInViewport({ ratio: 1 });
    await botRow(page, "status").click();
    await expect(page.getByText("Bot status details", { exact: true })).toBeVisible();
    await page.getByRole("button", { name: "Close bot status", exact: true }).click();
  } finally {
    await extraPlugin.cleanup();
    await plugins.cleanup();
    await workspace.cleanup();
  }
});

test("restored plugin screen waits for catalog and legacy sidebar routes keep order, icons, and resolution", async ({
  page,
}) => {
  test.setTimeout(180_000);
  const workspace = await seedWorkspace({ repoPrefix: "plugin-legacy-restore-" });
  const plugins = await installSidebarPlugins();
  try {
    await page.addInitScript(
      ({ key, sidebarNavItems }) => localStorage.setItem(key, JSON.stringify({ sidebarNavItems })),
      {
        key: APP_SETTINGS_KEY,
        sidebarNavItems: [
          { key: `plugin:${LEGACY_PLUGIN_ID}:entry`, visible: true },
          { key: "new-workspace", visible: true },
          { key: `plugin:${LEGACY_PLUGIN_ID}:hidden`, visible: false },
        ],
      },
    );
    await page.setViewportSize(WIDE);
    await gotoWorkspace(page, workspace.workspaceId);
    await approveSidebarPluginsInUi(page);

    const entry = headerRow(page, LEGACY_PLUGIN_ID, "entry");
    await expect(entry).toBeVisible({ timeout: 30_000 });
    const entryIconLocator = entry.locator("xpath=..").locator("svg");
    await expect(entry).toHaveAccessibleName("Legacy entry");
    await expect(entryIconLocator).toHaveCount(1);
    const entryIcon = await entryIconLocator.innerHTML();
    await expect(headerRow(page, LEGACY_PLUGIN_ID, "hidden")).toHaveCount(0);
    await expectPhoneListOrder(page, [
      "sidebar-global-new-workspace",
      `plugin-sidebar-${LEGACY_PLUGIN_ID}-entry`,
      `plugin-sidebar-${SHOWCASE_PLUGIN_ID}-deploys`,
    ]);

    await test.step("legacy row opens its surface route and remembered routes resolve", async () => {
      await entry.click();
      await expect(page).toHaveURL(new RegExp(`/plugin/${LEGACY_PLUGIN_ID}/sidebar/entry$`));
      await expect(page.getByText("Legacy screen body", { exact: true })).toBeVisible();
      await expect(page.getByTestId("plugin-surface-close")).toBeVisible();
      await expect(screenTitle(page)).toHaveText("Legacy entry");
      await expectRowActive(entry, true);
      await closeScreen(page);

      const host = encodeURIComponent(getServerId());
      await page.goto(`/h/${host}/plugin/${LEGACY_PLUGIN_ID}/sidebar/entry`);
      await expect(page.getByText("Legacy screen body", { exact: true })).toBeVisible();
      await expectRowActive(headerRow(page, LEGACY_PLUGIN_ID, "entry"), true);

      await page.goto(`/h/${host}/plugin/${BOTS_PLUGIN_ID}/sidebar/bot?param.botId=bot-2`);
      await expect(page.getByText("Bot screen: bot-2", { exact: true })).toBeVisible({
        timeout: 30_000,
      });
      await expect(screenTitle(page)).toHaveText("Bot 2");
      await page.goto(`/h/${host}/plugin/${BOTS_PLUGIN_ID}/bot`);
      await expect(page).toHaveURL(new RegExp(`/plugin/${BOTS_PLUGIN_ID}/sidebar/bot$`));
      await expect(screenTitle(page)).toHaveText("Bot");
    });

    await test.step("settings shows legacy icon vs generic icon and compact More section", async () => {
      await openSidebarNavSettings(page);
      const legacyIcon = page
        .getByTestId(`sidebar-nav-item-plugin:${LEGACY_PLUGIN_ID}:entry`)
        .locator("svg")
        .first();
      const showcaseIcon = page
        .getByTestId(`sidebar-nav-item-plugin:${SHOWCASE_PLUGIN_ID}:deploys`)
        .locator("svg")
        .first();
      const footerIcon = page
        .getByTestId("sidebar-nav-section-footer")
        .getByTestId(`sidebar-nav-item-plugin:${SHOWCASE_PLUGIN_ID}:sync`)
        .locator("svg")
        .first();
      const markup = await showcaseIcon.innerHTML();
      expect(await footerIcon.innerHTML()).toBe(markup);
      expect(await legacyIcon.innerHTML()).not.toBe(markup);
      expect(await legacyIcon.innerHTML()).toBe(entryIcon);

      await page.setViewportSize(COMPACT);
      await expect(page.getByTestId("sidebar-nav-section-footer")).toHaveCount(0);
      await expect(
        page
          .getByTestId("sidebar-nav-section-more")
          .getByTestId(`sidebar-nav-item-plugin:${SHOWCASE_PLUGIN_ID}:sync`),
      ).toBeVisible();
      await page.setViewportSize(WIDE);
      await leaveSettings(page);
    });

    await test.step("restored plugin screen shows Loading plugin until catalog arrives", async () => {
      const deploys = headerRow(page, SHOWCASE_PLUGIN_ID, "deploys");
      await deploys.click();
      const body = page.getByText("Deploys screen body", { exact: true });
      await expect(body).toBeVisible();
      const screenUrl = page.url();
      const gate = await installDaemonWebSocketGate(page);
      let heldCaptured = false;
      gate.holdNextServerMessage("plugin.catalog.get.response");

      try {
        await page.reload();
        await gate.waitForHeldServerMessage("plugin.catalog.get.response");
        heldCaptured = true;
        await expect(
          page.getByRole("progressbar", { name: "Loading plugin", exact: true }),
        ).toBeVisible();
        await expect(
          page.getByText("This plugin surface is unavailable.", { exact: true }),
        ).toHaveCount(0);
        await expect(body).toHaveCount(0);
      } finally {
        if (heldCaptured) {
          gate.releaseHeldServerMessage("plugin.catalog.get.response");
        }
      }

      await expect(body).toBeVisible();
      await expect(
        page.getByRole("progressbar", { name: "Loading plugin", exact: true }),
      ).toHaveCount(0);
      await expect(page).toHaveURL(screenUrl);
    });
  } finally {
    await plugins.cleanup();
    await workspace.cleanup();
  }
});

test("workspace row badges show, hide quietly, and follow Show toggle on desktop and compact", async ({
  page,
}) => {
  test.setTimeout(120_000);
  const workspace = await seedWorkspace({ repoPrefix: "row-badges-", title: BADGE_TITLE });
  try {
    for (const name of ["ui", "qa"]) {
      await workspace.client.setWorkspaceLabel({
        workspaceId: workspace.workspaceId,
        label: { name, color: "red" },
        assigned: true,
      });
    }
    await withInstalledDirectoryPlugins(
      [{ id: ROW_BADGES_PLUGIN_ID, source: ROW_BADGES_SOURCE }],
      async () => {
        await page.setViewportSize({ width: 1280, height: 900 });
        await gotoAppShell(page);
        await approveClientPluginsInUi(page, [ROW_BADGES_PLUGIN_ID]);

        await test.step("badges render with accessible labels while null and throwing items draw nothing", async () => {
          await expect(visibleRowBadge(page, "In review")).toBeVisible();
          await expect(visibleRowBadge(page, "In review")).toContainText("In review");
          await expect(badgeLine(page, "In review")).toHaveText("uiqaIn reviewDocs");
          await expect(visibleRowBadge(page, "Icon state")).toBeVisible();
          await expect(visibleRowBadge(page, "Empty label state")).toBeVisible();
          await expect(page.getByText(BADGE_TITLE).first()).toBeVisible();
        });

        await test.step("toggling Branch preserves clean concatenation with plugin badges", async () => {
          await toggleShowItem(page, "Branch", false);
          await expect(page.getByTestId("sidebar-workspace-branch")).toBeVisible();
          await expect(badgeLine(page, "In review")).toHaveText("mainuiqaIn reviewDocs");
          await toggleShowItem(page, "Branch", false);
          await expect(page.getByTestId("sidebar-workspace-branch")).toHaveCount(0);
        });

        await test.step("every item has a Show toggle that hides only its badge on desktop and compact", async () => {
          await openSidebarDisplayPage(page, "sidebar-display-show");
          for (const label of ["Review state", "Quiet state", "Broken state", "Docs state"]) {
            await expect(page.getByRole("menuitem", { name: label, exact: true })).toBeVisible();
          }
          await expect(page.getByTestId("sidebar-plugin-row-badge-items-separator")).toBeVisible();
          await page.getByRole("menuitem", { name: "Review state", exact: true }).click();
          await closeSidebarDisplayPreferences(page);
          await expect(visibleRowBadge(page, "In review")).toHaveCount(0);
          await expect(badgeLine(page, "Docs")).toHaveText("uiqaDocs");
          await toggleShowItem(page, "Review state", false);
          await expect(visibleRowBadge(page, "In review")).toBeVisible();

          await page.setViewportSize({ width: 390, height: 844 });
          await openMobileAgentSidebar(page);
          await expect(visibleRowBadge(page, "In review")).toBeVisible();
          await toggleShowItem(page, "Review state", true);
          await expect(visibleRowBadge(page, "In review")).toHaveCount(0);
          await toggleShowItem(page, "Review state", true);
          await expect(visibleRowBadge(page, "In review")).toBeVisible();
        });
      },
    );
  } finally {
    await workspace.cleanup().catch(() => undefined);
  }
});

test("workspace row menu items act on the row's workspace from every menu surface", async ({
  page,
}) => {
  test.setTimeout(180_000);
  const example = await copyPluginExample(ROW_MENU_EXAMPLE_ID);
  const failing = await mkdtemp(path.join(tmpdir(), "paseo-row-menu-"));
  await writeFile(
    path.join(failing, "paseo-plugin.json"),
    JSON.stringify({ id: ROW_MENU_PLUGIN_ID, requirements: pluginRequirements }),
  );
  await writeFile(path.join(failing, "index.client.tsx"), ROW_MENU_SOURCE);
  const open = await seedWorkspace({ repoPrefix: "row-menu-open-", title: "Open workspace" });
  const other = await seedWorkspace({ repoPrefix: "row-menu-other-", title: "Other workspace" });
  const secondHost = await startIsolatedHostDaemon("row-menu-second-host");
  const remote = await seedWorkspace({
    repoPrefix: "row-menu-remote-",
    title: "Remote workspace",
    port: secondHost.port,
  });
  try {
    await withInstalledPreparedPlugins(
      [
        { id: ROW_MENU_EXAMPLE_ID, directory: example.directory },
        { id: ROW_MENU_PLUGIN_ID, directory: failing },
      ],
      async () => {
        await page.setViewportSize({ width: 1280, height: 900 });
        await gotoWorkspace(page, open.workspaceId);
        await approveClientPluginsInUi(page, [ROW_MENU_EXAMPLE_ID, ROW_MENU_PLUGIN_ID]);
        const openUrl = page.url();
        const otherRow = sidebarRow(page, other.workspaceId);

        await test.step("items follow Paseo's own, and null and throwing items draw nothing", async () => {
          await openRowMenu(page, other.workspaceId);
          await expect(menuItem(page, "Sync workspace")).toBeVisible();
          const labels = await page.getByRole("menuitem").allInnerTexts();
          expect(labels.slice(-4)).toEqual([
            "Archive",
            "Sync workspace",
            "Open notes",
            "Flag for follow-up",
          ]);
        });

        await test.step("the keyboard runs an item on its own workspace without opening it", async () => {
          await waitForMenuFocus(page, "Copy path");
          await page.keyboard.press("ArrowUp");
          await expect(menuItem(page, "Flag for follow-up")).toBeFocused();
          await page.keyboard.press("Enter");
          await expect(otherRow.getByLabel("Follow up", { exact: true })).toBeVisible();
          await expect(
            sidebarRow(page, open.workspaceId).getByLabel("Follow up", { exact: true }),
          ).toHaveCount(0);
          expect(page.url()).toBe(openUrl);
        });

        await test.step("the right-click menu shows the item's current state", async () => {
          await otherRow.click({ button: "right" });
          await menuItem(page, "Clear follow-up flag").click();
          await expect(otherRow.getByLabel("Follow up", { exact: true })).toHaveCount(0);
          expect(page.url()).toBe(openUrl);
        });

        await test.step("a rejected onSelect shows its error after the menu closes", async () => {
          await openRowMenu(page, other.workspaceId);
          await menuItem(page, "Sync workspace").click();
          await expect(page.getByText(`Sync failed for ${other.workspaceId}`)).toBeVisible();
          await expect(page.getByRole("menuitem")).toHaveCount(0);
        });

        await test.step("the phone sheet carries the items", async () => {
          await page.setViewportSize(COMPACT);
          await openMobileAgentSidebar(page);
          await openRowMenu(page, other.workspaceId);
          await expect(page.getByText("Workspace actions", { exact: true })).toBeVisible();
          await menuItem(page, "Flag for follow-up").click();
          await expect(otherRow.getByLabel("Follow up", { exact: true })).toBeVisible();
        });

        await test.step("an item opens its plugin's screen for the row's workspace", async () => {
          const notes = page.getByText(`Notes for ${other.workspaceId}`);
          await openRowMenu(page, other.workspaceId);
          await menuItem(page, "Open notes").click();
          await expect(notes).toBeInViewport();
          await page.setViewportSize({ width: 1280, height: 900 });
          await gotoWorkspace(page, open.workspaceId);
          await openRowMenu(page, other.workspaceId);
          await menuItem(page, "Open notes").click();
          await expect(notes).toBeInViewport();
        });

        await test.step("a host without the plugin keeps Paseo's own menu", async () => {
          await page.setViewportSize({ width: 1280, height: 900 });
          await addConnectedHostAndReload(page, {
            serverId: secondHost.serverId,
            label: "Second host",
            port: secondHost.port,
            primaryLabel: "Primary host",
          });
          await openRowMenu(page, remote.workspaceId, secondHost.serverId);
          await expect(menuItem(page, "Archive")).toBeVisible();
          await expect(menuItem(page, "Flag for follow-up")).toHaveCount(0);
          await page.keyboard.press("Escape");
          await openRowMenu(page, other.workspaceId);
          await expect(menuItem(page, "Clear follow-up flag")).toBeVisible();
        });
      },
    );
  } finally {
    await remote.cleanup().catch(() => undefined);
    await secondHost.close().catch(() => undefined);
    await other.cleanup().catch(() => undefined);
    await open.cleanup().catch(() => undefined);
    await example.cleanup();
    await rm(failing, { recursive: true, force: true });
  }
});

test("workspace row buttons act from the row, and the user chooses which ones show", async ({
  page,
}) => {
  test.setTimeout(180_000);
  const example = await copyPluginExample(ROW_MENU_EXAMPLE_ID);
  const buttons = await mkdtemp(path.join(tmpdir(), "paseo-row-button-"));
  await writeFile(
    path.join(buttons, "paseo-plugin.json"),
    JSON.stringify({ id: ROW_BUTTON_PLUGIN_ID, requirements: pluginRequirements }),
  );
  await writeFile(path.join(buttons, "index.client.tsx"), ROW_BUTTON_SOURCE);
  const open = await seedWorkspace({ repoPrefix: "row-button-open-", title: "Open workspace" });
  const other = await seedWorkspace({ repoPrefix: "row-button-other-", title: ROW_BUTTON_TITLE });
  const secondHost = await startIsolatedHostDaemon("row-button-second-host");
  const remote = await seedWorkspace({
    repoPrefix: "row-button-remote-",
    title: "Remote workspace",
    port: secondHost.port,
  });
  try {
    await withInstalledPreparedPlugins(
      [
        { id: ROW_MENU_EXAMPLE_ID, directory: example.directory },
        { id: ROW_BUTTON_PLUGIN_ID, directory: buttons },
      ],
      async () => {
        await page.setViewportSize({ width: 1280, height: 900 });
        await gotoWorkspace(page, open.workspaceId);
        await approveClientPluginsInUi(page, [ROW_MENU_EXAMPLE_ID, ROW_BUTTON_PLUGIN_ID]);
        const openUrl = page.url();
        const row = sidebarRow(page, other.workspaceId);
        const title = row.getByText(ROW_BUTTON_TITLE);
        const archive = row.getByLabel("Archive workspace", { exact: true });
        const scrim = row.getByTestId("sidebar-workspace-trailing-scrim");
        const pluginButtons = row.locator('[data-testid^="workspace-row-button-plugin-item-"]');
        const flag = row.getByLabel("Flag for follow-up", { exact: true });
        const clear = row.getByLabel("Clear follow-up flag", { exact: true });
        const badge = row.getByLabel("Follow up", { exact: true });
        const away = page.getByTestId("sidebar-display-preferences-menu");
        await away.hover();
        const restingTitle = await title.boundingBox();

        await test.step("null and throwing items leave the row's own actions as they were", async () => {
          expect(await rowButtonProbe(page)).toEqual({ mounts: 0, runs: 0 });
          await row.hover();
          await expect(archive).toBeVisible();
          await expectRowButtonsMounted(page);
          await expect(pluginButtons).toHaveCount(0);
          const withPlugins = {
            scrim: await scrim.boundingBox(),
            archive: await archive.boundingBox(),
          };

          await chooseRowButtons(page, ["Quiet item", "Broken item"], []);
          await row.hover();
          expect(await scrim.boundingBox()).toEqual(withPlugins.scrim);
          expect(await archive.boundingBox()).toEqual(withPlugins.archive);
        });

        await test.step("the Show menu stops at two buttons until the user frees a place", async () => {
          await openSidebarDisplayPage(page, "sidebar-display-show");
          await expect(page.getByText("Row buttons (up to 2)", { exact: true })).toBeVisible();
          await expect(menuItem(page, "Flag for follow-up")).toHaveAttribute(
            "aria-checked",
            "false",
          );
          await menuItem(page, "Flag for follow-up").click();
          await menuItem(page, "Sync workspace").click();
          await expect(menuItem(page, "Quiet item")).toBeDisabled();
          await expect(menuItem(page, "Sync workspace")).toBeEnabled();
          await closeSidebarDisplayPreferences(page);
          await row.hover();
          await expect(pluginButtons).toHaveCount(2);
        });

        await test.step("buttons sit left of Archive without moving the title", async () => {
          expect(await title.boundingBox()).toEqual(restingTitle);
          const archiveBox = (await archive.boundingBox())!;
          const flagBox = (await flag.boundingBox())!;
          const scrimBox = (await scrim.boundingBox())!;
          expect(flagBox.x + flagBox.width).toBeLessThan(archiveBox.x);
          expect({ width: flagBox.width, height: flagBox.height, y: flagBox.y }).toEqual({
            width: archiveBox.width,
            height: archiveBox.height,
            y: archiveBox.y,
          });
          expect(scrimBox.x).toBeLessThan((await pluginButtons.first().boundingBox())!.x);
          await away.hover();
          await expect(pluginButtons).toHaveCount(0);
        });

        await test.step("a click toggles the row's workspace without opening it", async () => {
          await row.hover();
          await flag.hover();
          await expect(page.getByText("Flag for follow-up", { exact: true })).toBeVisible();
          await flag.click();
          await expect(badge).toBeVisible();
          await expect(
            sidebarRow(page, open.workspaceId).getByLabel("Follow up", { exact: true }),
          ).toHaveCount(0);
          await expect(clear).toBeVisible();
          expect(page.url()).toBe(openUrl);
          await clear.focus();
          await page.keyboard.press("Enter");
          await expect(badge).toHaveCount(0);
          await page.keyboard.press("Space");
          await expect(badge).toBeVisible();
          await clear.click();
          await expect(badge).toHaveCount(0);
          expect(page.url()).toBe(openUrl);
        });

        await test.step("a pending button ignores presses, then reports its error", async () => {
          const slow = row.getByLabel("Sync workspace", { exact: true });
          await slow.click();
          await expect(slow).toHaveAttribute("aria-busy", "true");
          await slow.click();
          expect((await rowButtonProbe(page)).runs).toBe(1);
          await away.hover();
          await expect(pluginButtons).toHaveCount(0);
          await row.hover();
          await expect(slow).toHaveAttribute("aria-busy", "true");
          await slow.click();
          expect((await rowButtonProbe(page)).runs).toBe(1);
          expect(page.url()).toBe(openUrl);
          await finishSlowRowButton(page);
          await expect(page.getByText(`Sync failed for ${other.workspaceId}`)).toBeVisible();
          await expect(slow).toHaveAttribute("aria-busy", "false");
        });

        await test.step("a disabled item does nothing, and one with several rows stays in the menu", async () => {
          await chooseRowButtons(
            page,
            ["Sync workspace", "Flag for follow-up"],
            ["Several items", "Unavailable item"],
          );
          await row.hover();
          await expect(pluginButtons).toHaveCount(1);
          await row.getByLabel("Unavailable item", { exact: true }).click();
          expect((await rowButtonProbe(page)).runs).toBe(1);
          expect(page.url()).toBe(openUrl);
          await openRowMenu(page, other.workspaceId);
          await expect(menuItem(page, "Second agent")).toHaveCount(2);
          await expect(menuItem(page, "Flag for follow-up")).toBeVisible();
          await page.keyboard.press("Escape");
          await chooseRowButtons(
            page,
            ["Several items", "Unavailable item"],
            ["Flag for follow-up", "One per agent"],
          );
          await row.hover();
          await expect(row.getByLabel("Main agent", { exact: true })).toBeVisible();
          await expect(pluginButtons).toHaveCount(2);
          await chooseRowButtons(page, ["One per agent"], []);
        });

        await test.step("a compact layout keeps the action in the row's menu", async () => {
          await page.setViewportSize(COMPACT);
          await openMobileAgentSidebar(page);
          await expect(row).toBeVisible();
          await expect(pluginButtons).toHaveCount(0);
          await openRowMenu(page, other.workspaceId);
          await menuItem(page, "Flag for follow-up").click();
          await expect(badge).toBeVisible();
          await openSidebarDisplayPage(page, "sidebar-display-show");
          await expect(menuItem(page, "Heartbeats")).toBeVisible();
          await expect(page.getByTestId("sidebar-plugin-row-buttons-label")).toHaveCount(0);
        });

        await test.step("a host without the plugin has no button, and the choice survives a reload", async () => {
          await page.setViewportSize({ width: 1280, height: 900 });
          await addConnectedHostAndReload(page, {
            serverId: secondHost.serverId,
            label: "Second host",
            port: secondHost.port,
            primaryLabel: "Primary host",
          });
          await row.hover();
          await expect(clear).toBeVisible();
          await expect(pluginButtons).toHaveCount(1);
          const remoteRow = sidebarRow(page, remote.workspaceId, secondHost.serverId);
          await remoteRow.hover();
          await expect(remoteRow.getByLabel("Archive workspace", { exact: true })).toBeVisible();
          await expect(
            remoteRow.locator('[data-testid^="workspace-row-button-plugin-item-"]'),
          ).toHaveCount(0);
        });
      },
    );
  } finally {
    await remote.cleanup().catch(() => undefined);
    await secondHost.close().catch(() => undefined);
    await other.cleanup().catch(() => undefined);
    await open.cleanup().catch(() => undefined);
    await example.cleanup();
    await rm(buttons, { recursive: true, force: true });
  }
});
