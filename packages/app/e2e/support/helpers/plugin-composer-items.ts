import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { expect, test, type Page } from "@playwright/test";
import { gotoAppShell } from "./app";
import { openAgentRoute } from "./mock-agent";
import { connectNewWorkspaceDaemonClient } from "./new-workspace";
import { approveClientPluginsInUi } from "./plugin-execution-approval";
import { copyPluginExample, pluginRequirements } from "./plugin-fixture";
import { seedWorkspace } from "./seed-client";

const PLUGIN_ID = "composer-controls-example";
const NARROW = { width: 500, height: 800 };

/** Runs `run` in an agent's composer with the composer-controls example installed. */
export async function withComposerControlsExample(
  page: Page,
  run: (composer: {
    narrowTheWindow(): Promise<void>;
    openAgentFeatures(): Promise<void>;
    expectFeatureRow(name: string): Promise<void>;
  }) => Promise<void>,
) {
  const workspace = await seedWorkspace({
    repoPrefix: "composer-items-",
    title: "Composer items",
  });
  const agent = await workspace.client.createAgent({
    provider: "mock",
    cwd: workspace.repoPath,
    workspaceId: workspace.workspaceId,
    title: "Composer items agent",
    model: "ten-second-stream",
    modeId: "load-test",
  });
  const client = await connectNewWorkspaceDaemonClient({ ownProjects: false });
  const previous = await client.getDaemonConfig();
  const example = await copyPluginExample("composer-controls");
  try {
    await client.patchDaemonConfig({ pluginsEnabled: true });
    await client.installDirectoryPlugin(example.directory);
    await gotoAppShell(page);
    await approveClientPluginsInUi(page, [PLUGIN_ID]);
    await openAgentRoute(page, { workspaceId: workspace.workspaceId, agentId: agent.id });
    await run({
      narrowTheWindow: () =>
        test.step("narrow the window until the composer folds its controls away", () =>
          page.setViewportSize(NARROW)),
      openAgentFeatures: () =>
        test.step("open the agent features sheet", async () => {
          await page.getByRole("button", { name: "Open agent features", exact: true }).click();
        }),
      expectFeatureRow: (name) =>
        test.step(`the sheet has a row for "${name}"`, () =>
          expect(page.getByRole("button", { name, exact: true })).toBeVisible()),
    });
  } finally {
    await client.removePlugin(PLUGIN_ID);
    await client.patchDaemonConfig({ pluginsEnabled: previous.config.pluginsEnabled });
    await client.close();
    await example.cleanup();
    await workspace.cleanup();
  }
}

const ONE_TOGGLE_PLUGIN_ID = "composer-toggle-and-watcher-e2e";
const ONE_TOGGLE_NAME = "Sandbox flag";
const ONE_TOGGLE_PLUGIN_SOURCE = `import { useComposer } from "@getpaseo/plugin/client";
import { Toggle } from "@getpaseo/plugin/client/ui";
import { useState } from "react";

function PromptWatcher() {
  useComposer();
  return null;
}

function SandboxFlag() {
  const [value, setValue] = useState(false);
  return (
    <Toggle
      title="${ONE_TOGGLE_NAME}"
      icon="Lock"
      value={value}
      onValueChange={({ value: next }) => setValue(next)}
    />
  );
}

export default function contribute(client) {
  client.addComposerItem({ id: "prompt-watcher", Component: PromptWatcher });
  client.addComposerItem({ id: "sandbox-flag", Component: SandboxFlag });
  return () => {};
}`;

const PICKER_NAME = "Review state";
const PICKER_PLUGIN_SOURCE = `import { Select } from "@getpaseo/plugin/client/ui";
import { useState } from "react";

const OPTIONS = [
  { value: "draft", label: "Draft" },
  { value: "ready", label: "Ready" },
];

function ReviewState() {
  const [value, setValue] = useState("draft");
  return (
    <Select
      title="${PICKER_NAME}"
      icon="CircleDot"
      value={value}
      options={OPTIONS}
      onValueChange={({ value: next }) => setValue(next)}
    />
  );
}

export default function contribute(client) {
  client.addComposerItem({ id: "review-state", Component: ReviewState });
  return () => {};
}`;

function toolbar(page: Page) {
  return page.getByTestId("agent-controls-toolbar").filter({ visible: true }).first();
}

function agentFeaturesButton(page: Page) {
  return page.getByRole("button", { name: "Open agent features", exact: true });
}

interface ToolbarPluginComposer {
  setWindowWidth(width: number): Promise<void>;
  expectToggleInlineAtFullDensity(): Promise<void>;
  expectToggleInOverflow(): Promise<void>;
  closeOverflowSheet(): Promise<void>;
  openInlinePicker(): Promise<void>;
  expectPickerClosed(): Promise<void>;
}

/** Runs `run` in an agent's composer with one icon toggle and one item that renders nothing. */
export function withToggleAndWatcherComposerItems(
  page: Page,
  run: (composer: ToolbarPluginComposer) => Promise<void>,
) {
  return withToolbarPlugin(page, ONE_TOGGLE_PLUGIN_SOURCE, run);
}

/** Runs `run` in an agent's composer with one plugin `Select` in the toolbar. */
export function withPickerComposerItem(
  page: Page,
  run: (composer: ToolbarPluginComposer) => Promise<void>,
) {
  return withToolbarPlugin(page, PICKER_PLUGIN_SOURCE, run);
}

async function withToolbarPlugin(
  page: Page,
  pluginSource: string,
  run: (composer: ToolbarPluginComposer) => Promise<void>,
) {
  const workspace = await seedWorkspace({ repoPrefix: "composer-measured-items-" });
  const agent = await workspace.client.createAgent({
    provider: "mock",
    cwd: workspace.repoPath,
    workspaceId: workspace.workspaceId,
    title: "Measured items agent",
    model: "ten-second-stream",
    modeId: "load-test",
  });
  const client = await connectNewWorkspaceDaemonClient({ ownProjects: false });
  const previous = await client.getDaemonConfig();
  const directory = await mkdtemp(path.join(tmpdir(), "paseo-composer-measured-items-"));
  await writeFile(
    path.join(directory, "paseo-plugin.json"),
    JSON.stringify({ id: ONE_TOGGLE_PLUGIN_ID, requirements: pluginRequirements }),
  );
  await writeFile(path.join(directory, "index.client.tsx"), pluginSource);
  try {
    await client.patchDaemonConfig({ pluginsEnabled: true });
    await client.installDirectoryPlugin(directory);
    await gotoAppShell(page);
    await approveClientPluginsInUi(page, [ONE_TOGGLE_PLUGIN_ID]);
    await openAgentRoute(page, { workspaceId: workspace.workspaceId, agentId: agent.id });
    await expect(toolbar(page)).toBeVisible({ timeout: 30_000 });
    await run({
      setWindowWidth: (width) =>
        test.step(`set the window to ${width} wide`, () =>
          page.setViewportSize({ width, height: 800 })),
      expectToggleInlineAtFullDensity: () =>
        test.step("the toggle is inline and the toolbar keeps its labels", async () => {
          const toggle = toolbar(page).getByRole("button", { name: ONE_TOGGLE_NAME, exact: true });
          await expect(toggle).toBeVisible();
          await expect(agentFeaturesButton(page)).toHaveCount(0);
          await expect(toolbar(page).getByTestId("agent-thinking-selector")).toHaveText("Low");
        }),
      expectToggleInOverflow: () =>
        test.step("the toggle has moved to the overflow sheet", async () => {
          await expect(
            toolbar(page).getByRole("button", { name: ONE_TOGGLE_NAME, exact: true }),
          ).toHaveCount(0);
          await agentFeaturesButton(page).click();
          await expect(
            page.getByRole("button", { name: ONE_TOGGLE_NAME, exact: true }),
          ).toBeVisible();
        }),
      closeOverflowSheet: () =>
        test.step("close the overflow sheet", async () => {
          await page.keyboard.press("Escape");
          await expect(page.getByTestId("agent-features-sheet")).toHaveCount(0);
        }),
      openInlinePicker: () =>
        test.step("open the plugin picker from the toolbar", async () => {
          await toolbar(page).getByRole("button", { name: PICKER_NAME, exact: true }).click();
          await expect(page.getByTestId("combobox-desktop-container")).toBeVisible();
        }),
      expectPickerClosed: () =>
        test.step("the plugin picker has closed", () =>
          expect(page.getByTestId("combobox-desktop-container")).toHaveCount(0)),
    });
  } finally {
    await client.removePlugin(ONE_TOGGLE_PLUGIN_ID);
    await client.patchDaemonConfig({ pluginsEnabled: previous.config.pluginsEnabled });
    await client.close();
    await rm(directory, { recursive: true, force: true });
    await workspace.cleanup();
  }
}
