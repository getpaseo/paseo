import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { rm } from "node:fs/promises";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { expect, test } from "../support/fixtures";
import {
  clickReloadProjectSettings,
  expectProjectSettingsFormHidden,
  expectProjectSettingsFormVisible,
  navigateToProjectSettings,
  openProjects,
} from "../support/helpers/project-settings";
import { seedWorkspace } from "../support/helpers/seed-client";

const preload = pathToFileURL(
  path.resolve(__dirname, "../support/fixtures/stall-project-config-read.cjs"),
);
const pipe = path.join(tmpdir(), randomUUID());
test.skip(process.platform === "win32", "The filesystem stall requires a POSIX FIFO");
test.use({
  e2eDaemonEnvironment: {
    UV_THREADPOOL_SIZE: "1",
    E2E_STALL_PIPE: pipe,
    NODE_OPTIONS: `--import=${preload.href}`,
  },
});

test("a timed out project config read shows a Reload hint and recovers", async ({ page }) => {
  const workspace = await seedWorkspace({
    repoPrefix: "project-settings-timeout-",
    repo: { paseoConfig: { worktree: { setup: "echo ready" } } },
  });
  try {
    await openProjects(page);
    await withStalledFilesystem(async () => {
      await navigateToProjectSettings(page, workspace.projectDisplayName);
      await expect(
        page.getByText("Timed out reading paseo.json. Reload to try again.", { exact: true }),
      ).toBeVisible({ timeout: 15_000 });
      await expectProjectSettingsFormHidden(page);
    });
    await clickReloadProjectSettings(page);
    await expectProjectSettingsFormVisible(page);
    await expect(page.getByRole("textbox", { name: "Worktree setup commands" })).toHaveValue(
      "echo ready",
    );
  } finally {
    await workspace.cleanup();
  }
});

async function withStalledFilesystem(run: () => Promise<void>): Promise<void> {
  const marker = pipe + ".ready";
  execFileSync("mkfifo", [pipe]);
  try {
    await expect.poll(() => existsSync(marker)).toBe(true);
    await run();
  } finally {
    await rm(pipe, { force: true });
    await rm(marker, { force: true });
  }
}
