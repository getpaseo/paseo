import type { Locator, Page } from "@playwright/test";
import { expect, test } from "../support/fixtures";
import { gotoAppShell } from "../support/helpers/app";
import { getServerId } from "../support/helpers/server-id";
import { seedWorkspace } from "../support/helpers/seed-client";
import { selectSidebarStatusGrouping } from "../support/helpers/sidebar";
import { waitForSidebarHydration } from "../support/helpers/workspace-ui";

// Cmd on macOS, Ctrl on Windows and Linux: the platform primary modifier the app binds as `mod`.
const MOD = "ControlOrMeta";

type SeededProject = Awaited<ReturnType<typeof seedWorkspace>>;

async function seedProjectWithWorkspaces(count: number) {
  const project = await seedWorkspace({ repoPrefix: "sidebar-selection-" });
  const workspaceIds = [project.workspaceId];
  for (let index = 1; index < count; index += 1) {
    const created = await project.client.createWorkspace({
      source: { kind: "directory", path: project.repoPath, projectId: project.projectId },
      title: `Selection workspace ${index}`,
    });
    if (!created.workspace) throw new Error(created.error ?? "Failed to seed a workspace");
    workspaceIds.push(created.workspace.id);
  }
  return { project, workspaceIds };
}

/** The seeded rows, in the order the sidebar shows them. */
async function rowsInSidebarOrder(page: Page, workspaceIds: readonly string[]) {
  const testIds = workspaceIds.map((id) => `sidebar-workspace-row-${getServerId()}:${id}`);
  const rows = page.locator(testIds.map((testId) => `[data-testid="${testId}"]`).join(", "));
  await expect(rows).toHaveCount(workspaceIds.length);
  const ordered = await rows.evaluateAll((elements) =>
    elements.map((element) => element.getAttribute("data-testid") ?? ""),
  );
  return ordered.map((testId) => page.getByTestId(testId));
}

async function expectChecked(rows: readonly Locator[], checked: readonly boolean[]) {
  for (const [index, row] of rows.entries()) {
    await expect(row).toHaveAttribute("aria-checked", String(checked[index]));
  }
}

async function expectSelectedCount(page: Page, count: number) {
  await expect(page.getByTestId("workspace-selection-count")).toHaveText(`${count} selected`);
}

async function exitSelection(page: Page) {
  await page.getByTestId("workspace-selection-exit").click();
  await expect(page.getByTestId("workspace-selection-toast")).toHaveCount(0);
}

/**
 * Walks the sidebar selection click matrix on four rows: Cmd/Ctrl+click (and Cmd/Ctrl+Shift+click)
 * from normal mode navigates instead of entering select mode, Shift+click enters select mode on the
 * clicked row alone, Cmd/Ctrl+click and plain clicks toggle while select mode is active, and
 * Shift+click extends, shrinks, and flips a range from the anchor.
 */
async function exerciseClickMatrix(page: Page, rows: readonly Locator[]) {
  const [first, second, third, fourth] = rows;
  await first.click();
  await expect(first).toHaveAttribute("aria-selected", "true");

  // Cmd/Ctrl+click and Cmd/Ctrl+Shift+click outside select mode navigate normally.
  await third.click({ modifiers: [MOD] });
  await expect(third).toHaveAttribute("aria-selected", "true");
  await expect(page.getByTestId("workspace-selection-toast")).toHaveCount(0);

  await first.click({ modifiers: [MOD, "Shift"] });
  await expect(first).toHaveAttribute("aria-selected", "true");
  await expect(page.getByTestId("workspace-selection-toast")).toHaveCount(0);
  const openWorkspaceUrl = page.url();

  // Shift+click enters select mode on the clicked row alone; Cmd/Ctrl+click and plain clicks toggle.
  await third.click({ modifiers: ["Shift"] });
  await expectSelectedCount(page, 1);
  await expectChecked(rows, [false, false, true, false]);

  await fourth.click({ modifiers: [MOD] });
  await expectChecked(rows, [false, false, true, true]);
  await third.click({ modifiers: [MOD] });
  await expectChecked(rows, [false, false, false, true]);

  await second.click();
  await expectChecked(rows, [false, true, false, true]);
  expect(page.url()).toBe(openWorkspaceUrl);
  await exitSelection(page);

  await second.click({ modifiers: ["Shift"] });
  await expectSelectedCount(page, 1);
  await expectChecked(rows, [false, true, false, false]);

  await fourth.click({ modifiers: ["Shift"] });
  await expectChecked(rows, [false, true, true, true]);
  await third.click({ modifiers: ["Shift"] });
  await expectChecked(rows, [false, true, true, false]);
  await first.click({ modifiers: ["Shift"] });
  await expectChecked(rows, [true, true, false, false]);

  await fourth.click({ modifiers: [MOD] });
  await third.click({ modifiers: ["Shift"] });
  await expectChecked(rows, [true, true, true, true]);
  expect(page.url()).toBe(openWorkspaceUrl);
  await exitSelection(page);
}

test.describe("sidebar workspace selection clicks", () => {
  let seeded: { project: SeededProject; workspaceIds: string[] } | null = null;

  test.afterEach(async () => {
    await seeded?.project.cleanup();
    seeded = null;
  });

  test("Shift+click enters select mode while Cmd/Ctrl+click navigates in project grouping", async ({
    page,
  }) => {
    seeded = await seedProjectWithWorkspaces(4);
    await gotoAppShell(page);
    await waitForSidebarHydration(page);
    await exerciseClickMatrix(page, await rowsInSidebarOrder(page, seeded.workspaceIds));
  });

  test("Shift+click enters select mode while Cmd/Ctrl+click navigates in status grouping", async ({
    page,
  }) => {
    seeded = await seedProjectWithWorkspaces(4);
    await gotoAppShell(page);
    await waitForSidebarHydration(page);
    await selectSidebarStatusGrouping(page);
    await exerciseClickMatrix(page, await rowsInSidebarOrder(page, seeded.workspaceIds));
  });
});
