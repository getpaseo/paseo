import { rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { expect, test } from "../support/fixtures";
import {
  clickReloadProjectSettings,
  expectProjectSettingsFormHidden,
  expectProjectSettingsFormVisible,
  navigateToProjectSettings,
  openProjects,
  observeProjectConfigRpcErrors,
} from "../support/helpers/project-settings";
import { seedWorkspace } from "../support/helpers/seed-client";

const preload = pathToFileURL(
  path.resolve(__dirname, "../support/fixtures/stall-project-config-read.cjs"),
);
test.use({ e2eDaemonEnvironment: { NODE_OPTIONS: `--import=${preload.href}` } });

test("a timed out project config read shows a Reload hint and recovers", async ({ page }) => {
  const workspace = await seedWorkspace({
    repoPrefix: "project-settings-timeout-",
    repo: { paseoConfig: { worktree: { setup: "echo ready" } } },
  });
  const marker = path.join(workspace.repoPath, ".e2e-stall-project-config");
  try {
    const errors = observeProjectConfigRpcErrors(page);
    await openProjects(page);
    await writeFile(marker, "");
    await navigateToProjectSettings(page, workspace.projectDisplayName);
    await expect(
      page.getByText("Timed out reading paseo.json. Reload to try again.", { exact: true }),
    ).toBeVisible({ timeout: 15_000 });
    await expectProjectSettingsFormHidden(page);
    expect(errors).toContainEqual({
      requestId: expect.any(String),
      requestType: "read_project_config_request",
      error: "Timed out reading paseo.json",
      code: "project_config_read_timeout",
    });

    await rm(marker);
    await clickReloadProjectSettings(page);
    await expectProjectSettingsFormVisible(page);
  } finally {
    await rm(marker, { force: true });
    await workspace.cleanup();
  }
});
