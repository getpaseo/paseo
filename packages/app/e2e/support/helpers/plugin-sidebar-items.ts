import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { expect, type Locator, type Page } from "@playwright/test";
import { connectNewWorkspaceDaemonClient } from "./new-workspace";
import { approveClientPluginsInUi } from "./plugin-execution-approval";
import { pluginRequirements } from "./plugin-fixture";

export const SHOWCASE_PLUGIN_ID = "sidebar-showcase";
export const LEGACY_PLUGIN_ID = "legacy-sidebar";
export const BOTS_PLUGIN_ID = "sidebar-bots";

export async function approveSidebarPluginsInUi(
  page: Page,
  extraPluginIds: readonly string[] = [],
): Promise<void> {
  await approveClientPluginsInUi(page, [
    SHOWCASE_PLUGIN_ID,
    LEGACY_PLUGIN_ID,
    BOTS_PLUGIN_ID,
    ...extraPluginIds,
  ]);
}
export const WIDE = { width: 1440, height: 900 };
export const COMPACT = { width: 390, height: 844 };

/**
 * A plugin written against the current API: a screen, header and footer items, a command. The
 * footer popover opens each workspace through `navigation`.
 */
const SHOWCASE_SOURCE = `import React from "react";
import { Pressable, Text, View } from "react-native";
import { usePaseo, useWorkspaces } from "@getpaseo/plugin/client";
import { ScreenHeaderActions, ScreenHeaderButton, SidebarRow } from "@getpaseo/plugin/client/ui";

// Drawn in the header, outside the screen's tree: the plugin's runtime contexts must reach it.
function FilterButton({ filtered, onPress }) {
  usePaseo();
  return <ScreenHeaderButton icon="ListFilter" label="Filter deploys" active={filtered} onPress={onPress} testID="deploys-filter" />;
}

function WorkspacesScreen({ theme }) {
  const workspaces = useWorkspaces();
  return (
    <View style={{ flex: 1, padding: 24, gap: 8 }}>
      {workspaces.map((ref) => <Text key={ref.id} style={{ color: theme.colors.foreground }}>{"Workspace " + ref.id}</Text>)}
    </View>
  );
}

function DeploysScreen({ theme }) {
  const [filtered, setFiltered] = React.useState(false);
  return (
    <View style={{ flex: 1, padding: 24 }}>
      <ScreenHeaderActions>
        <FilterButton filtered={filtered} onPress={() => setFiltered((on) => !on)} />
      </ScreenHeaderActions>
      <Text style={{ color: theme.colors.foreground }}>Deploys screen body</Text>
      <Text style={{ color: theme.colors.foregroundMuted }}>{filtered ? "Deploys filtered" : "All deploys"}</Text>
    </View>
  );
}

function RefreshButton({ theme, onPress }) {
  return (
    <Pressable accessibilityRole="button" accessibilityLabel="Refresh deploys" onPress={onPress} style={{ paddingHorizontal: 6 }}>
      <Text style={{ color: theme.colors.foregroundMuted, fontSize: 12 }}>Refresh</Text>
    </Pressable>
  );
}

function DeploysItem({ theme, currentScreen, openScreen }) {
  const [refreshes, setRefreshes] = React.useState(0);
  return (
    <SidebarRow
      icon="Rocket"
      label={refreshes === 0 ? undefined : "Deploys (refreshed " + refreshes + ")"}
      active={currentScreen?.screenId === "deploys"}
      onPress={() => openScreen({ screenId: "deploys" })}
      trailing={<RefreshButton theme={theme} onPress={() => setRefreshes((count) => count + 1)} />}
    />
  );
}

function SyncDetails({ theme, layout, close, openScreen, navigation }) {
  const workspaces = useWorkspaces();
  return (
    <View style={{ padding: 12, gap: 8 }}>
      <Text style={{ color: theme.colors.foreground }}>Sync details</Text>
      <Text style={{ color: theme.colors.foregroundMuted }}>Presentation: {layout.compact ? "compact" : "wide"}</Text>
      <Pressable accessibilityRole="button" accessibilityLabel="Open deploys from popover" onPress={() => openScreen({ screenId: "deploys" })}><Text style={{ color: theme.colors.foreground }}>Open deploys</Text></Pressable>
      {navigation ? workspaces.map((ref) => <Pressable key={ref.id} accessibilityRole="button" accessibilityLabel={"Open workspace " + ref.id + " from popover"} onPress={() => navigation.openWorkspace({ workspaceId: ref.id })}><Text style={{ color: theme.colors.foreground }}>{"Open workspace " + ref.id}</Text></Pressable>) : null}
      <Pressable accessibilityRole="button" accessibilityLabel="Close sync details" onPress={close}><Text style={{ color: theme.colors.foreground }}>Done</Text></Pressable>
    </View>
  );
}

function SyncItem({ openPopover }) {
  return <SidebarRow icon="RefreshCw" onPress={() => openPopover(SyncDetails)} />;
}

function Broken() {
  throw new Error("Sidebar item exploded");
}

export default function contribute(client) {
  client.addScreen({ id: "deploys", title: "Deploys", Component: DeploysScreen });
  client.addScreen({ id: "workspaces", title: "Workspaces", Component: WorkspacesScreen });
  client.addSidebarHeaderItem({ id: "deploys", title: "Deploys", Component: DeploysItem });
  client.addSidebarHeaderItem({ id: "broken", title: "Broken header", Component: Broken });
  client.addSidebarFooterItem({ id: "sync", title: "Sync", Component: SyncItem });
  client.addSidebarFooterItem({ id: "broken", title: "Broken footer", Component: Broken });
  client.addCommandCenterItem({ id: "open-deploys", title: "Open deploys", icon: "Rocket", context: "global", onSelect: (ctx) => ctx.openScreen({ screenId: "deploys" }) });
  client.addCommandCenterItem({ id: "open-workspaces", title: "Open plugin workspaces", icon: "List", context: "global", onSelect: (ctx) => ctx.openScreen({ screenId: "workspaces" }) });
  return () => {};
}
`;

/**
 * One header item that renders a group: a row per bot, a separator and a status row. Each bot
 * row opens the bot screen with the bot's id as a param, and its trailing More button opens that
 * bot's popover. Commands open a bot with a `serverId` param, and add and remove a footer item
 * after setup; that item opens an event observation, releases it in its cleanup, and publishes its
 * id on `globalThis.__botAlertsObservation`.
 */
const BOTS_SOURCE = `import React from "react";
import { Pressable, Text, View } from "react-native";
import { usePaseo } from "@getpaseo/plugin/client";
import { SidebarRow, SidebarSeparator } from "@getpaseo/plugin/client/ui";

const BOTS = [
  { id: "bot-0", name: "Bot 0" },
  { id: "bot-1", name: "Bot 1" },
  { id: "bot-2", name: "Bot 2" },
];

function BotScreen({ theme, params }) {
  return (
    <View style={{ flex: 1, padding: 24, gap: 8 }}>
      <Text style={{ color: theme.colors.foreground }}>{"Bot screen: " + params.botId}</Text>
      <Text style={{ color: theme.colors.foregroundMuted }}>{"serverId param: " + (params.serverId ?? "none")}</Text>
    </View>
  );
}

function botTitle(params) {
  return BOTS.find((bot) => bot.id === params.botId)?.name ?? "Bot";
}

const botMenus = {};

function botMenu(bot) {
  botMenus[bot.id] ??= function BotMenu({ theme, close }) {
    return (
      <View style={{ padding: 12, gap: 8 }}>
        <Text style={{ color: theme.colors.foreground }}>{bot.name + " options"}</Text>
        <Pressable accessibilityRole="button" accessibilityLabel={"Close " + bot.name + " options"} onPress={close}><Text style={{ color: theme.colors.foreground }}>Done</Text></Pressable>
      </View>
    );
  };
  return botMenus[bot.id];
}

function MoreButton({ theme, bot, onPress }) {
  return (
    <Pressable accessibilityRole="button" accessibilityLabel={"More for " + bot.name} onPress={onPress} style={{ paddingHorizontal: 6 }}>
      <Text style={{ color: theme.colors.foregroundMuted, fontSize: 12 }}>More</Text>
    </Pressable>
  );
}

function BotStatus({ theme, close }) {
  return (
    <View style={{ padding: 12, gap: 8 }}>
      <Text style={{ color: theme.colors.foreground }}>Bot status details</Text>
      <Pressable accessibilityRole="button" accessibilityLabel="Close bot status" onPress={close}><Text style={{ color: theme.colors.foreground }}>Done</Text></Pressable>
    </View>
  );
}

function BotsItem({ theme, currentScreen, openScreen, openPopover }) {
  return (
    <>
      {BOTS.map((bot) => (
        <SidebarRow
          key={bot.id}
          id={bot.id}
          icon="Bot"
          label={bot.name}
          active={currentScreen?.screenId === "bot" && currentScreen.params.botId === bot.id}
          onPress={() => openScreen({ screenId: "bot", params: { botId: bot.id } })}
          trailing={<MoreButton theme={theme} bot={bot} onPress={() => openPopover(botMenu(bot))} />}
        />
      ))}
      <SidebarSeparator />
      <SidebarRow id="status" icon="Activity" label="Bot status" onPress={() => openPopover(BotStatus)} />
    </>
  );
}

function AlertsItem() {
  const paseo = usePaseo();
  React.useEffect(() => {
    const observation = paseo.observeEvents(["project.update"]);
    observation.subscribe({ snapshot(value) { globalThis.__botAlertsObservation = value.subscriptionId; }, update() {} });
    return () => { void observation.release(); };
  }, [paseo]);
  return <SidebarRow icon="Bell" onPress={() => {}} />;
}

export default function contribute(client) {
  let removeAlerts = null;
  client.addScreen({ id: "bot", title: botTitle, Component: BotScreen });
  client.addSidebarHeaderItem({ id: "bots", title: "Bots", Component: BotsItem });
  client.addCommandCenterItem({ id: "open-bot-3", title: "Open bot 3 on server x", icon: "Bot", context: "global", onSelect: (ctx) => ctx.openScreen({ screenId: "bot", params: { botId: "bot-3", serverId: "x" } }) });
  client.addCommandCenterItem({ id: "add-alerts", title: "Add bot alerts", icon: "Bell", context: "global", onSelect: () => {
    if (!removeAlerts) removeAlerts = client.addSidebarFooterItem({ id: "alerts", title: "Bot alerts", Component: AlertsItem });
  } });
  client.addCommandCenterItem({ id: "remove-alerts", title: "Remove bot alerts", icon: "BellOff", context: "global", onSelect: () => {
    removeAlerts?.();
    removeAlerts = null;
  } });
  return () => {};
}
`;

/** A plugin that still uses only the old descriptor calls. */
const LEGACY_SOURCE = `import React from "react";
import { Text, View } from "react-native";

function Main({ theme }) {
  return <View style={{ flex: 1, padding: 24 }}><Text style={{ color: theme.colors.foreground }}>Legacy screen body</Text></View>;
}

export default function contribute(plugin) {
  plugin.addSurface("main", Main);
  plugin.addSidebarItem({ id: "entry", title: "Legacy entry", icon: "Server", surface: "main" });
  plugin.addSidebarItem({ id: "hidden", title: "Legacy hidden", icon: "Blocks", surface: "main" });
  return () => {};
}
`;

export async function installSidebarPlugins() {
  const client = await connectNewWorkspaceDaemonClient({ ownProjects: false });
  const config = await client.getDaemonConfig();
  const directories: string[] = [];
  for (const [id, source] of [
    [SHOWCASE_PLUGIN_ID, SHOWCASE_SOURCE],
    [LEGACY_PLUGIN_ID, LEGACY_SOURCE],
    [BOTS_PLUGIN_ID, BOTS_SOURCE],
  ] as const) {
    const directory = await mkdtemp(path.join(tmpdir(), `paseo-${id}-`));
    directories.push(directory);
    await writeFile(
      path.join(directory, "paseo-plugin.json"),
      JSON.stringify({ id, requirements: pluginRequirements }),
    );
    await writeFile(path.join(directory, "index.client.tsx"), source);
  }
  await client.patchDaemonConfig({ pluginsEnabled: true });
  for (const directory of directories) await client.installDirectoryPlugin(directory);
  return {
    async cleanup() {
      await client.removePlugin(SHOWCASE_PLUGIN_ID);
      await client.removePlugin(LEGACY_PLUGIN_ID);
      await client.removePlugin(BOTS_PLUGIN_ID);
      await client.patchDaemonConfig({ pluginsEnabled: config.config.pluginsEnabled });
      await client.close();
      await Promise.all(
        directories.map((directory) => rm(directory, { recursive: true, force: true })),
      );
    },
  };
}

export async function installExtraHeaderPlugin(id = "extra-sidebar-nav") {
  const client = await connectNewWorkspaceDaemonClient({ ownProjects: false });
  const directory = await mkdtemp(path.join(tmpdir(), `paseo-${id}-`));
  const source = `import React from "react";
import { SidebarRow } from "@getpaseo/plugin/client/ui";
const EXTRA_ROWS = ["Extra 1", "Extra 2", "Extra 3", "Extra 4"];
function ExtraItems() {
  return (
    <>
      {EXTRA_ROWS.map((title, index) => (
        <SidebarRow key={title} id={"extra-" + (index + 1)} icon="Blocks" label={title} onPress={() => {}} />
      ))}
    </>
  );
}
export default function contribute(client) {
  client.addSidebarHeaderItem({ id: "extra", title: "Extra nav", Component: ExtraItems });
  return () => {};
}
`;
  await writeFile(
    path.join(directory, "paseo-plugin.json"),
    JSON.stringify({ id, requirements: pluginRequirements }),
  );
  await writeFile(path.join(directory, "index.client.tsx"), source);
  await client.installDirectoryPlugin(directory);
  return {
    id,
    async cleanup() {
      await client.removePlugin(id);
      await client.close();
      await rm(directory, { recursive: true, force: true });
    },
  };
}

/** The first visible match: the shell keeps a compact copy of the sidebar mounted. */
export function visibleTestId(page: Page, testID: string): Locator {
  return page.locator(`[data-testid="${testID}"]:visible`).first();
}

export function headerRow(page: Page, pluginId: string, itemId: string): Locator {
  return visibleTestId(page, `plugin-sidebar-${pluginId}-${itemId}`);
}

export function footerItem(page: Page, pluginId: string, itemId: string): Locator {
  return visibleTestId(page, `plugin-sidebar-footer-${pluginId}-${itemId}`);
}

export async function expectRowActive(row: Locator, active: boolean): Promise<void> {
  if (active) await expect(row).toHaveAttribute("aria-selected", "true");
  else await expect(row).not.toHaveAttribute("aria-selected", "true");
}

export { runCommand } from "./command-center";

export async function closeScreen(page: Page): Promise<void> {
  await page.getByTestId("plugin-surface-close").click();
  await expect(page).not.toHaveURL(/\/plugin\//);
}

/** Box of the popover body, located from the text it renders. */
export async function popoverBox(page: Page, text = "Sync details") {
  const details = page.getByText(text, { exact: true });
  await expect(details).toBeInViewport();
  const box = await details.boundingBox();
  expect(box).not.toBeNull();
  return box!;
}
