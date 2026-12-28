import { readFile } from "node:fs/promises";
import path from "node:path";
import type { Locator } from "@playwright/test";
import { expect, test, type Page } from "../fixtures";
import { gotoAppShell, openSettings } from "./app";
import { openModelPicker } from "./agent-profiles";
import { openAgentRoute } from "./mock-agent";
import { openGlobalNewWorkspaceComposer } from "./new-workspace";
import { approveClientPluginsInUi } from "./plugin-execution-approval";
import { copyPluginExample, withInstalledPreparedPlugins } from "./plugin-fixture";
import { seedWorkspace, type SeededWorkspace } from "./seed-client";
import { getServerId } from "./server-id";
import { openSettingsHostSection } from "./settings";

const MODEL_LABEL = "Select model (Example 1)";
const WIDE = { width: 1400, height: 950 };
const COMPACT = { width: 390, height: 844 };

export async function readIconPaths(page: Page, pluginDirectory: string): Promise<string[]> {
  const svg = await readFile(path.join(pluginDirectory, "icon.svg"), "utf8");
  return page.evaluate(
    (source) =>
      Array.from(
        new DOMParser().parseFromString(source, "image/svg+xml").querySelectorAll("path"),
        (element) => element.getAttribute("d") ?? "",
      ),
    svg,
  );
}

function readIconDrawings(icons: SVGElement[]): string[][] {
  return icons.map((icon) =>
    Array.from(icon.querySelectorAll("path"), (element) => element.getAttribute("d") ?? ""),
  );
}

export async function expectProviderIcon(surface: Locator, paths: string[]): Promise<void> {
  await expect(surface).toBeVisible();
  // Provider icons are decorative SVGs without accessible names. Compare the
  // plugin asset's drawing, allowing surface-specific size and theme colours.
  await expect
    .poll(() => surface.locator("svg").evaluateAll(readIconDrawings))
    .toContainEqual(paths);
}

async function selectPluginModel(page: Page): Promise<void> {
  await openModelPicker(page);
  await page.getByTestId("model-provider-direct-example").click();
  await page.getByTestId("model-row-direct-example-example-1").click();
  await expect(page.getByRole("button", { name: MODEL_LABEL, exact: true })).toBeVisible();
}

export interface ProviderIconJourney {
  page: Page;
  iconPaths: string[];
  workspace: SeededWorkspace;
}

export async function withProviderIconsJourney(
  page: Page,
  run: (journey: ProviderIconJourney) => Promise<void>,
): Promise<void> {
  const plugin = await copyPluginExample("provider-direct");
  try {
    await withInstalledPreparedPlugins(
      [{ id: "provider-direct-example", directory: plugin.directory }],
      async () => {
        const workspace = await seedWorkspace({ repoPrefix: "plugin-provider-icons-" });
        try {
          await page.setViewportSize(WIDE);
          await gotoAppShell(page);
          await approveClientPluginsInUi(page, ["provider-direct-example"]);
          const iconPaths = await readIconPaths(page, plugin.directory);
          await run({ page, iconPaths, workspace });
        } finally {
          await workspace.cleanup();
        }
      },
    );
  } finally {
    await plugin.cleanup();
  }
}

export async function verifyProviderSettings({
  page,
  iconPaths,
}: ProviderIconJourney): Promise<void> {
  await test.step("provider settings render the registered icon", async () => {
    await openSettings(page);
    await openSettingsHostSection(page, getServerId(), "providers");
    // The row's button lies under its content, so the icon is in the row, beside the button.
    const opener = page.getByRole("button", {
      name: "Direct provider example provider details",
      exact: true,
    });
    await expectProviderIcon(page.getByTestId(/^provider-row-/).filter({ has: opener }), iconPaths);
    await page.getByTestId("settings-back-to-workspace").click();
  });
}

export async function verifyNewWorkspaceModelIcon({
  page,
  iconPaths,
}: ProviderIconJourney): Promise<void> {
  await test.step("new workspace keeps the picker icon on its selected model button", async () => {
    await openGlobalNewWorkspaceComposer(page);
    await selectPluginModel(page);
    await openModelPicker(page);
    await expectProviderIcon(page.getByTestId("model-row-direct-example-example-1"), iconPaths);
    await page.keyboard.press("Escape");
    await expectProviderIcon(
      page.getByRole("button", { name: MODEL_LABEL, exact: true }),
      iconPaths,
    );
  });
}

export async function verifyCompactModelIcon({
  page,
  iconPaths,
}: ProviderIconJourney): Promise<void> {
  await test.step("compact composer preserves the same provider icon", async () => {
    await page.setViewportSize(COMPACT);
    await expectProviderIcon(
      page.getByRole("button", { name: MODEL_LABEL, exact: true }),
      iconPaths,
    );
  });
}

export async function verifyExistingAgentModelIcon({
  page,
  iconPaths,
  workspace,
}: ProviderIconJourney): Promise<void> {
  await test.step("existing agent composer uses the same icon", async () => {
    const agent = await workspace.client.createAgent({
      provider: "direct-example",
      model: "example-1",
      cwd: workspace.repoPath,
      workspaceId: workspace.workspaceId,
      title: "Plugin icon agent",
    });
    await page.setViewportSize(WIDE);
    await openAgentRoute(page, { workspaceId: workspace.workspaceId, agentId: agent.id });
    await expectProviderIcon(
      page.getByRole("button", { name: MODEL_LABEL, exact: true }),
      iconPaths,
    );
  });
}
