import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { expect, type Locator, type Page } from "@playwright/test";
import { connectNewWorkspaceDaemonClient } from "./new-workspace";
import { pluginRequirements } from "./plugin-fixture";

export interface ClientProbePluginSpec {
  id: string;
  name: string;
  sidebarTitle: string;
  markerKey: string;
}

export async function createClientProbePlugin(spec: ClientProbePluginSpec): Promise<{
  directory: string;
  cleanup: () => Promise<void>;
}> {
  const directory = await mkdtemp(path.join(tmpdir(), `paseo-plugin-approval-${spec.id}-`));
  await writeFile(
    path.join(directory, "paseo-plugin.json"),
    JSON.stringify({
      id: spec.id,
      name: spec.name,
      requirements: pluginRequirements,
    }),
  );
  await writeFile(
    path.join(directory, "index.server.ts"),
    `export default function contribute() { return () => {}; }\n`,
  );
  await writeClientProbeSource(directory, spec);
  return {
    directory,
    cleanup: () => rm(directory, { recursive: true, force: true }),
  };
}

/** The plugin's app code records `markerKey` when it runs, so a new key is a new version. */
async function writeClientProbeSource(
  directory: string,
  spec: ClientProbePluginSpec,
): Promise<void> {
  await writeFile(
    path.join(directory, "index.client.tsx"),
    `import React from "react";
import { Text, View } from "react-native";
import { SidebarRow } from "@getpaseo/plugin/client/ui";

const executed = (globalThis.__paseoPluginExecutions = globalThis.__paseoPluginExecutions || []);
executed.push(${JSON.stringify(spec.markerKey)});

function ProbeScreen({ theme }) {
  return (
    <View style={{ flex: 1, padding: 24 }}>
      <Text style={{ color: theme.colors.foreground }}>${spec.name} screen</Text>
    </View>
  );
}

function ProbeItem({ currentScreen, openScreen }) {
  return (
    <SidebarRow
      icon="Puzzle"
      active={currentScreen?.screenId === "main"}
      onPress={() => openScreen({ screenId: "main" })}
    />
  );
}

export default function contribute(client) {
  client.addScreen({ id: "main", title: ${JSON.stringify(spec.sidebarTitle)}, Component: ProbeScreen });
  client.addSidebarHeaderItem({
    id: "main",
    title: ${JSON.stringify(spec.sidebarTitle)},
    Component: ProbeItem,
  });
  return () => {};
}
`,
  );
}

export interface InstalledClientPluginsContext {
  install: (spec: ClientProbePluginSpec) => Promise<void>;
  /** Rewrites the installed plugin's app code from `spec` and reloads it on the host. */
  changeCode: (spec: ClientProbePluginSpec) => Promise<void>;
}

export async function withInstalledClientPlugins<T>(
  specs: readonly ClientProbePluginSpec[],
  run: (ctx: InstalledClientPluginsContext) => Promise<T>,
): Promise<T> {
  const client = await connectNewWorkspaceDaemonClient({ ownProjects: false });
  const previous = await client.getDaemonConfig();
  const created: Array<{ id: string; directory: string; cleanup: () => Promise<void> }> = [];
  const install = async (spec: ClientProbePluginSpec) => {
    const fixture = await createClientProbePlugin(spec);
    created.push({ id: spec.id, ...fixture });
    await client.installDirectoryPlugin(fixture.directory);
  };
  const changeCode = async (spec: ClientProbePluginSpec) => {
    const installed = created.find((item) => item.id === spec.id);
    if (!installed) throw new Error(`Plugin ${spec.id} is not installed`);
    await writeClientProbeSource(installed.directory, spec);
    await client.reloadPlugin(spec.id);
  };
  try {
    await client.patchDaemonConfig({ pluginsEnabled: true });
    for (const spec of specs) {
      await install(spec);
    }
    return await run({ install, changeCode });
  } finally {
    for (const item of created.toReversed()) {
      await client.removePlugin(item.id).catch(() => undefined);
    }
    await client
      .patchDaemonConfig({ pluginsEnabled: previous.config.pluginsEnabled ?? false })
      .catch(() => undefined);
    await client.close().catch(() => undefined);
    for (const item of created) {
      await item.cleanup().catch(() => undefined);
    }
  }
}

export function pluginExecutionBypassSwitch(page: Page): Locator {
  return page.getByRole("switch", { name: "Run plugins without asking", exact: true });
}

export function pluginExecutionBypassConfirmModal(page: Page): Locator {
  return page.getByTestId("plugin-execution-bypass-confirm-modal");
}

export async function expectPluginExecutionBypass(page: Page, enabled: boolean): Promise<void> {
  const toggle = pluginExecutionBypassSwitch(page);
  await expect(toggle).toBeVisible({ timeout: 30_000 });
  await expect(toggle).toHaveAttribute("aria-checked", String(enabled));
}

export async function openPluginExecutionBypassConfirm(page: Page): Promise<void> {
  const toggle = pluginExecutionBypassSwitch(page);
  await expect(toggle).toHaveAttribute("aria-checked", "false");
  await toggle.click();
  await expect(pluginExecutionBypassConfirmModal(page)).toBeVisible();
}

export async function cancelPluginExecutionBypassConfirm(page: Page): Promise<void> {
  const modal = pluginExecutionBypassConfirmModal(page);
  await expect(modal).toBeVisible();
  await page.getByRole("button", { name: "Cancel", exact: true }).click();
  await expect(modal).toHaveCount(0);
  await expectPluginExecutionBypass(page, false);
}

export async function confirmPluginExecutionBypass(page: Page): Promise<void> {
  const modal = pluginExecutionBypassConfirmModal(page);
  await expect(modal).toBeVisible();
  await page.getByRole("button", { name: "Turn on", exact: true }).click();
  await expect(modal).toHaveCount(0);
  await expectPluginExecutionBypass(page, true);
}

export async function setPluginExecutionBypass(page: Page, enabled: boolean): Promise<void> {
  if (enabled) {
    await openPluginExecutionBypassConfirm(page);
    await confirmPluginExecutionBypass(page);
    return;
  }
  const toggle = pluginExecutionBypassSwitch(page);
  await expect(toggle).toHaveAttribute("aria-checked", "true");
  await toggle.click();
  await expect(pluginExecutionBypassConfirmModal(page)).toHaveCount(0);
  await expectPluginExecutionBypass(page, false);
}

export function pluginApprovalSheet(page: Page): Locator {
  return page.getByTestId("plugin-execution-approval");
}

export async function expectPluginApprovalPrompt(
  page: Page,
  expected: { pluginId: string; progress?: string },
): Promise<void> {
  await expect(pluginApprovalSheet(page)).toBeVisible({ timeout: 30_000 });
  await expect(page.getByTestId("plugin-execution-approval-plugin")).toContainText(
    expected.pluginId,
  );
  if (expected.progress) {
    await expect(page.getByTestId("plugin-execution-approval-progress")).toHaveText(
      expected.progress,
    );
  }
}

/** The prompt for a plugin that was allowed before and now has different app code. */
export async function expectChangedPluginCodePrompt(
  page: Page,
  expected: { pluginId: string },
): Promise<void> {
  await expectPluginApprovalPrompt(page, expected);
  await expect(
    page.getByText("Allow changed plugin code in this app?", { exact: true }),
  ).toBeVisible();
  await expect(
    page.getByText(
      "The app code this host sends for this plugin is different from what you allowed. This happens when the plugin is updated, and sometimes when Paseo is updated on the host.",
      { exact: true },
    ),
  ).toBeVisible();
}

export async function allowPluginExecution(page: Page): Promise<void> {
  await page.getByRole("button", { name: "Allow", exact: true }).click();
}

export async function declinePluginExecution(page: Page): Promise<void> {
  await page.getByRole("button", { name: "Don't allow", exact: true }).click();
}

async function readPromptIdentity(
  page: Page,
): Promise<{ pluginText: string; hostText: string; key: string } | null> {
  const pluginLocator = page.getByTestId("plugin-execution-approval-plugin");
  const hostLocator = page.getByTestId("plugin-execution-approval-host");
  if (!(await pluginLocator.isVisible().catch(() => false))) return null;
  if (!(await hostLocator.isVisible().catch(() => false))) return null;
  const pluginText = (await pluginLocator.textContent().catch(() => ""))?.trim() ?? "";
  const hostText = (await hostLocator.textContent().catch(() => ""))?.trim() ?? "";
  if (!pluginText || !hostText) return null;
  return { pluginText, hostText, key: `${pluginText}\0${hostText}` };
}

async function waitForNextApprovalTarget(
  page: Page,
  previousKey: string | null,
): Promise<{ pluginText: string; hostText: string; key: string }> {
  let matched: { pluginText: string; hostText: string; key: string } | null = null;
  await expect
    .poll(
      async () => {
        const current = await readPromptIdentity(page);
        if (!current || current.key === previousKey) return false;
        matched = current;
        return true;
      },
      { timeout: 30_000, message: "Expected next plugin execution approval prompt" },
    )
    .toBe(true);
  if (!matched) {
    throw new Error("Expected next plugin execution approval prompt");
  }
  return matched;
}

/**
 * Approves every expected client plugin through the real confirmation sheet UI.
 * Handles stacked plugins and multi-host arrivals in any order, then waits for the sheet to close.
 */
export async function approveClientPluginsInUi(
  page: Page,
  pluginIds: readonly string[],
): Promise<void> {
  const remaining = [...pluginIds];
  let previousKey: string | null = null;
  while (remaining.length > 0) {
    await expect(pluginApprovalSheet(page)).toBeVisible({ timeout: 30_000 });
    const target = await waitForNextApprovalTarget(page, previousKey);
    const matchedIndex = remaining.findIndex((id) => target.pluginText.includes(id));
    if (matchedIndex === -1) {
      throw new Error(
        `Unexpected plugin execution prompt "${target.pluginText}" on "${target.hostText}"; expected one of: ${remaining.join(", ")}`,
      );
    }
    remaining.splice(matchedIndex, 1);
    previousKey = target.key;
    await allowPluginExecution(page);
  }
  await expect(pluginApprovalSheet(page)).toHaveCount(0);
}

export async function getExecutedPluginMarkers(page: Page): Promise<string[]> {
  return page.evaluate(() => {
    const raw = (globalThis as { __paseoPluginExecutions?: unknown }).__paseoPluginExecutions;
    return Array.isArray(raw) ? raw.filter((item): item is string => typeof item === "string") : [];
  });
}

export async function expectExecutedPluginMarkers(
  page: Page,
  expected: readonly string[],
): Promise<void> {
  await expect.poll(() => getExecutedPluginMarkers(page)).toEqual(expected);
}

export async function expectExecutedPluginMarkersContain(
  page: Page,
  marker: string,
): Promise<void> {
  await expect.poll(() => getExecutedPluginMarkers(page)).toContain(marker);
}

export async function reloadKeepingPersistedState(page: Page): Promise<void> {
  await page.evaluate(() => {
    const nonce = localStorage.getItem("@paseo:e2e-seed-nonce");
    if (!nonce) throw new Error("Expected e2e seed nonce before reload");
    localStorage.setItem("@paseo:e2e-disable-default-seed-once", nonce);
  });
  await page.reload();
}
