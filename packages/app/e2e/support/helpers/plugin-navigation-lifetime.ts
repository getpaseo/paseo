import { readFile } from "node:fs/promises";
import path from "node:path";
import { expect, type Page } from "../fixtures";
import { gotoAppShell, openSettings } from "./app";
import { approveClientPluginsInUi } from "./plugin-execution-approval";
import { withInstalledDirectoryPlugins } from "./plugin-fixture";
import { getServerId } from "./server-id";
import {
  clickSettingsBackToWorkspace,
  openClientHostSettings,
  removeCurrentHostFromSettings,
} from "./settings";
import type { WithWorkspace } from "./with-workspace";

const PLUGIN_ID = "plugin-navigation-lifetime-e2e";
const SIDEBAR_ITEM_TITLE = "Lifetime probe";

function probePluginSource(audioBase64: string): string {
  return `import React, { useState } from "react";
import { Pressable, Text, View } from "react-native";

const AUDIO_BASE64 = ${JSON.stringify(audioBase64)};

function Surface({ theme, playAudio }) {
  const [audioStatus, setAudioStatus] = useState("Audio ready");
  async function play() {
    setAudioStatus("Playing audio");
    try {
      await playAudio({ base64: AUDIO_BASE64, mimeType: "audio/wav" });
      setAudioStatus("Audio finished");
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      setAudioStatus("Audio rejected: " + message);
    }
  }
  const color = theme.colors.foreground;
  return (
    <View>
      <Text style={{ color }}>{audioStatus}</Text>
      <Pressable accessibilityRole="button" onPress={play}>
        <Text style={{ color }}>Play plugin audio</Text>
      </Pressable>
    </View>
  );
}

export default function contribute(plugin) {
  window.__pluginLifetimeStarts = (window.__pluginLifetimeStarts || 0) + 1;
  plugin.addSurface("main", (props) => <Surface {...props} playAudio={plugin.playAudio} />);
  plugin.addSidebarItem({
    id: "main",
    title: ${JSON.stringify(SIDEBAR_ITEM_TITLE)},
    icon: "PanelsTopLeft",
    surface: "main",
  });
  return () => {
    window.__pluginLifetimeStops = (window.__pluginLifetimeStops || 0) + 1;
  };
}`;
}

export interface PluginLifetimeCounts {
  starts: number;
  stops: number;
}

export async function withNavigationLifetimeProbe(
  page: Page,
  withWorkspace: WithWorkspace,
  run: (probe: {
    workspaceId: string;
    openWorkspaceAndApprovePlugin: () => Promise<void>;
    openSettingsViaUi: () => Promise<void>;
    returnToWorkspaceFromSettings: () => Promise<void>;
    openPluginSurface: () => Promise<void>;
    playAudioAndExpectSuccess: () => Promise<void>;
    expectSidebarItemVisible: () => Promise<void>;
    expectSidebarItemRemovedImmediately: () => Promise<void>;
    expectCounts: (expected: PluginLifetimeCounts, options?: { timeout?: number }) => Promise<void>;
    expectImmediateCounts: (expected: PluginLifetimeCounts) => Promise<void>;
    removeHostInSettings: () => Promise<void>;
  }) => Promise<void>,
): Promise<void> {
  const audio = await readFile(path.resolve(__dirname, "../../../assets/audio/thinking-tone.wav"));
  const workspace = await withWorkspace({ prefix: "plugin-nav-" });
  const sidebarItem = page.getByRole("button", {
    name: SIDEBAR_ITEM_TITLE,
    exact: true,
    includeHidden: true,
  });

  async function readCounts(): Promise<PluginLifetimeCounts> {
    return page.evaluate(() => {
      const win = window as Window & {
        __pluginLifetimeStarts?: number;
        __pluginLifetimeStops?: number;
      };
      return {
        starts: win.__pluginLifetimeStarts ?? 0,
        stops: win.__pluginLifetimeStops ?? 0,
      };
    });
  }

  await withInstalledDirectoryPlugins(
    [{ id: PLUGIN_ID, source: probePluginSource(audio.toString("base64")) }],
    async () => {
      await run({
        workspaceId: workspace.workspaceId,
        async openWorkspaceAndApprovePlugin() {
          await page.setViewportSize({ width: 1100, height: 800 });
          await gotoAppShell(page);
          await approveClientPluginsInUi(page, [PLUGIN_ID]);
          await workspace.navigateTo();
          await expect(
            page.getByRole("button", { name: SIDEBAR_ITEM_TITLE, exact: true }),
          ).toBeVisible();
        },
        async openSettingsViaUi() {
          await openSettings(page);
        },
        async returnToWorkspaceFromSettings() {
          await clickSettingsBackToWorkspace(page);
          await expect(page).toHaveURL(new RegExp(`/workspace/${workspace.workspaceId}$`));
        },
        async openPluginSurface() {
          await page.getByRole("button", { name: SIDEBAR_ITEM_TITLE, exact: true }).click();
          await expect(
            page.getByRole("button", { name: "Play plugin audio", exact: true }),
          ).toBeVisible();
        },
        async playAudioAndExpectSuccess() {
          await page.getByRole("button", { name: "Play plugin audio", exact: true }).click();
          await expect(page.getByText("Audio finished", { exact: true })).toBeVisible();
        },
        async expectSidebarItemVisible() {
          await expect(
            page.getByRole("button", { name: SIDEBAR_ITEM_TITLE, exact: true }),
          ).toBeVisible();
        },
        async expectSidebarItemRemovedImmediately() {
          // Must settle synchronously on host removal, well under any 1s grace timer.
          await expect(sidebarItem).toHaveCount(0, { timeout: 400 });
        },
        async expectCounts(expected: PluginLifetimeCounts, options?: { timeout?: number }) {
          await expect
            .poll(() => readCounts(), options?.timeout ? { timeout: options.timeout } : undefined)
            .toEqual(expected);
        },
        async expectImmediateCounts(expected: PluginLifetimeCounts) {
          await expect.poll(() => readCounts(), { timeout: 400 }).toEqual(expected);
        },
        async removeHostInSettings() {
          await openSettings(page);
          await openClientHostSettings(page, getServerId());
          await removeCurrentHostFromSettings(page);
        },
      });
    },
  );
}
