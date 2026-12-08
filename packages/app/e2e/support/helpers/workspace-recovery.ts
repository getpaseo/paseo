import { expect, test, type Locator, type Page } from "@playwright/test";
import { openChangesPanel } from "./branch-switcher";

/** The heading of the screen an archived workspace opens on: its name. */
export function archivedWorkspaceName(page: Page): Locator {
  return page.getByTestId("workspace-archived-name");
}

/** That screen's one action: Unarchive, or Retry after a failure. */
export function unarchiveButton(page: Page): Locator {
  return page.getByTestId("workspace-recovery-action");
}

export async function unarchiveFromArchivedScreen(page: Page): Promise<void> {
  await expect(archivedWorkspaceName(page)).toBeVisible({ timeout: 30_000 });
  await unarchiveButton(page).click();
  await expect(archivedWorkspaceName(page)).toHaveCount(0, { timeout: 30_000 });
}

export async function unarchiveWorkspaceFromHistory(
  page: Page,
  serverId: string,
  agentId: string,
): Promise<void> {
  // History rows have no unique accessible name; their stable ID identifies the session.
  await page.getByTestId(`agent-row-${serverId}-${agentId}`).click();
  await unarchiveFromArchivedScreen(page);
}

export async function expectCommittedFile(page: Page, filename: string): Promise<void> {
  await openChangesPanel(page);
  await expect(page.getByText(filename, { exact: true }).filter({ visible: true })).toBeVisible({
    timeout: 30_000,
  });
  await expect(
    page.getByText("No changes to display", { exact: true }).filter({ visible: true }),
  ).toHaveCount(0);
}

export async function expectCommittedFileAfterReload(page: Page, filename: string): Promise<void> {
  await test.step("See the committed file immediately after Unarchive", async () => {
    await expectCommittedFile(page, filename);
  });
  await test.step("Reload and see the same committed file", async () => {
    await page.reload();
    await expectCommittedFile(page, filename);
  });
}
