import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { expect, test } from "../support/fixtures";
import { gotoAppShell } from "../support/helpers/app";
import {
  openModelPicker,
  seedAgentProfiles,
  seedModelProvider,
} from "../support/helpers/agent-profiles";
import { openCommandCenter } from "../support/helpers/command-center";
import { expectComposerVisible } from "../support/helpers/composer";
import { openAgentRoute, seedMockAgentWorkspace } from "../support/helpers/mock-agent";
import { connectNewWorkspaceDaemonClient } from "../support/helpers/new-workspace";
import { approveClientPluginsInUi } from "../support/helpers/plugin-execution-approval";
import { pluginRequirements } from "../support/helpers/plugin-fixture";

const PLUGIN_ID = "model-picker-filter-e2e";
const HIDDEN_PROFILE = "agent_profile_e2e_hidden_filter";
const VISIBLE_PROFILE = "agent_profile_e2e_visible_filter";

test("plugin filters the composer picker at wide and compact widths without changing the selected model", async ({
  page,
}, testInfo) => {
  test.setTimeout(180_000);
  const provider = await seedModelProvider({
    id: "mock-filtered",
    label: "Filtered provider",
    models: [{ id: "filtered-model", label: "Filtered model", description: "Filtered model" }],
  });
  const profiles = await seedAgentProfiles([
    { id: HIDDEN_PROFILE, name: "Filter needle hidden", provider: "mock" },
    { id: VISIBLE_PROFILE, name: "Filter needle visible", provider: "mock" },
  ]);
  const workspace = await seedMockAgentWorkspace({
    repoPrefix: "plugin-model-filter-",
    title: "Model filter",
    model: "ten-second-stream",
    modeId: "load-test",
  });
  const client = await connectNewWorkspaceDaemonClient({ ownProjects: false });
  const previous = await client.getDaemonConfig();
  const directory = await mkdtemp(path.join(tmpdir(), "paseo-model-filter-"));
  try {
    await writeFile(
      path.join(directory, "paseo-plugin.json"),
      JSON.stringify({ id: PLUGIN_ID, requirements: pluginRequirements }),
    );
    await writeFile(
      path.join(directory, "index.client.tsx"),
      `export default function contribute(client) {
      const filter = () => client.addModelPickerFilter({
        hiddenProviderIds: ["mock", "mock-filtered"],
        hiddenProfileIds: [${JSON.stringify(HIDDEN_PROFILE)}],
        selectedProviderLabel: "Current provider",
      });
      let remove = filter();
      const removeCommand = client.addCommandCenterItem({
        id: "toggle-model-filter", title: "Toggle model filter", icon: "Filter", context: "workspace",
        onSelect() { if (remove) { remove(); remove = null; } else { remove = filter(); } },
      });
      return () => { remove?.(); removeCommand(); };
    }`,
    );
    await client.patchDaemonConfig({ pluginsEnabled: true });
    await client.installDirectoryPlugin(directory);
    await page.setViewportSize({ width: 1440, height: 900 });
    await gotoAppShell(page);
    await approveClientPluginsInUi(page, [PLUGIN_ID]);
    await openAgentRoute(page, workspace);
    await expectComposerVisible(page);
    const selector = page.getByTestId("combined-model-selector").filter({ visible: true }).first();
    await expect(selector).toContainText("Ten second stream");

    await openModelPicker(page);
    const wide = page.getByTestId("combobox-desktop-container");
    const wideSearch = wide.getByTestId("model-search-input");
    await wideSearch.fill("Filter needle");
    await expect(wide.getByText("Filter needle visible", { exact: true })).toBeVisible();
    await expect(wide.getByText("Filter needle hidden", { exact: true })).toHaveCount(0);
    await wideSearch.fill("Filtered model");
    await expect(wide.getByTestId("model-row-mock-filtered-filtered-model")).toHaveCount(0);
    await page.screenshot({ path: testInfo.outputPath("filtered-wide.png") });
    await wideSearch.fill("");
    await page.keyboard.press("Escape");
    await expect(selector).toContainText("Ten second stream");

    const toggleFilter = async () => {
      const panel = await openCommandCenter(page);
      await panel.getByTestId("command-center-input").fill("Toggle model filter");
      await panel.getByRole("button", { name: "Toggle model filter", exact: true }).click();
      await expect(panel).not.toBeVisible();
    };
    await toggleFilter();
    await openModelPicker(page);
    await wide.getByTestId("model-search-input").fill("Filter needle");
    await expect(wide.getByText("Filter needle hidden", { exact: true })).toBeVisible();
    await wide.getByTestId("model-search-input").fill("Filtered model");
    await expect(wide.getByTestId("model-row-mock-filtered-filtered-model")).toBeVisible();
    await page.screenshot({ path: testInfo.outputPath("unfiltered-wide.png") });
    await wide.getByTestId("model-search-input").fill("");
    await page.keyboard.press("Escape");
    await toggleFilter();

    await page.setViewportSize({ width: 390, height: 844 });
    await page.getByTestId("combined-model-selector").filter({ visible: true }).first().click();
    await page.getByTestId("agent-controls-model").click();
    const mobile = page.getByTestId("mobile-model-page");
    await expect(mobile).toBeVisible();
    const search = page.getByTestId("model-search-all-input");
    await search.fill("Filter needle");
    await expect(page.getByText("Filter needle visible", { exact: true })).toBeVisible();
    await expect(page.getByText("Filter needle hidden", { exact: true })).toHaveCount(0);
    await search.fill("Filtered model");
    await expect(page.getByText("Filtered model", { exact: true })).toHaveCount(0);
    await page.screenshot({ path: testInfo.outputPath("filtered-compact.png") });
    await page.getByTestId("sheet-header-back").click();
    await expect(page.getByTestId("agent-controls-model")).toContainText("Ten second stream");
  } finally {
    await client.removePlugin(PLUGIN_ID).catch(() => undefined);
    await client.patchDaemonConfig({ pluginsEnabled: previous.config.pluginsEnabled });
    await client.close();
    await rm(directory, { recursive: true, force: true });
    await workspace.cleanup();
    await profiles.restore();
    await provider.restore();
  }
});
