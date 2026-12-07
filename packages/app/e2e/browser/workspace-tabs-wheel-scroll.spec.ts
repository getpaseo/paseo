import { test } from "../support/fixtures";
import {
  createWorkspaceTabs,
  expectSelectedWorkspaceTabInView,
  openOverflowingWorkspaceTabs,
  openWorkspaceTabTarget,
  panWorkspaceTabsWithWheel,
  selectFirstWorkspaceTab,
  switchWorkspaceTab,
} from "../support/helpers/workspace-tabs-wheel-scroll";

test("a vertical mouse wheel pans the overflowing workspace tab strip", async ({
  page,
  withWorkspace,
}) => {
  const workspace = await withWorkspace({ prefix: "workspace-tabs-wheel-" });
  await openOverflowingWorkspaceTabs(page, workspace);
  await panWorkspaceTabsWithWheel(page);
});

test("the active workspace tab stays in view as tabs are opened and switched", async ({
  page,
  withWorkspace,
}) => {
  const workspace = await withWorkspace({ prefix: "workspace-tabs-active-" });
  await page.setViewportSize({ width: 1100, height: 800 });
  await workspace.navigateTo();
  await openWorkspaceTabTarget(page, "Diff");

  await test.step("reveal a new tab and the draft that replaces it", async () => {
    await createWorkspaceTabs(page, 15);
    await expectSelectedWorkspaceTabInView(page, { index: 15, count: 16, label: "New tab" });
    await openWorkspaceTabTarget(page, "Agent");
    await expectSelectedWorkspaceTabInView(page, { index: 15, count: 16, label: "New Agent" });
  });

  await test.step("wrap from Diff to New Agent and back", async () => {
    await selectFirstWorkspaceTab(page);
    await switchWorkspaceTab(page, "previous");
    await expectSelectedWorkspaceTabInView(page, { index: 15, count: 16, label: "New Agent" });
    await switchWorkspaceTab(page, "next");
    await expectSelectedWorkspaceTabInView(page, { index: 0, count: 16, label: "Diff" });
  });

  await test.step("step forward past the right edge of the strip", async () => {
    await switchWorkspaceTab(page, "next", 8);
    await expectSelectedWorkspaceTabInView(page, { index: 8, count: 16, label: "New tab" });
  });

  await test.step("reveal a new tab in a narrower desktop window", async () => {
    await page.setViewportSize({ width: 860, height: 800 });
    await createWorkspaceTabs(page, 1);
    await expectSelectedWorkspaceTabInView(page, { index: 16, count: 17, label: "New tab" });
  });
});
