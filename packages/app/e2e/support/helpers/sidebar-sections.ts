import { expect, type Locator, type Page } from "@playwright/test";
import { projectEquivalenceViewKey } from "./project-view-key";
import { getServerId } from "./server-id";

/** The sidebar's sections, each with one header that folds it. Archived lives in its own helpers. */
export type SidebarSection = "pinned" | "workspaces";

export function sectionHeader(page: Page, section: SidebarSection): Locator {
  return page.getByTestId(`sidebar-${section}-section-header`);
}

export async function toggleSidebarSection(page: Page, section: SidebarSection): Promise<void> {
  await sectionHeader(page, section).click();
}

const SECTION_TITLES: Record<SidebarSection, string> = {
  pinned: "Pinned",
  workspaces: "Workspaces",
};

/** The section is open or closed, and a screen reader reads its header once, with that state. */
export async function expectSidebarSection(
  page: Page,
  section: SidebarSection,
  state: "open" | "closed",
): Promise<void> {
  const header = sectionHeader(page, section);
  await expect(header).toHaveAttribute("aria-expanded", String(state === "open"), {
    timeout: 30_000,
  });
  // The title is the toggle's name and is not read again beside it.
  const title = SECTION_TITLES[section];
  const announced = await header.locator("..").ariaSnapshot();
  expect(announced.split(title).length - 1).toBe(1);
}

/** Folds or unfolds a project group by pressing its header, keyed by the seeded project key. */
export async function toggleProjectGroup(page: Page, projectKey: string): Promise<void> {
  await page.getByTestId(`sidebar-project-row-${projectEquivalenceViewKey(projectKey)}`).click();
}

/** Folds or unfolds a status group (Running, Waiting, Ready to review, Done…) by its header. */
export async function toggleStatusGroup(page: Page, bucket: string): Promise<void> {
  await page.getByTestId(`sidebar-status-group-${bucket}`).click();
}

export function sidebarRow(page: Page, workspaceId: string): Locator {
  return page.getByTestId(`sidebar-workspace-row-${getServerId()}:${workspaceId}`);
}

/** The row is on screen exactly once, and it is the one the sidebar marks as open. */
export async function expectOpenRowShownOnce(page: Page, workspaceId: string): Promise<void> {
  const row = sidebarRow(page, workspaceId);
  await expect(row).toHaveCount(1, { timeout: 30_000 });
  await expect(row).toBeVisible();
  await expect(row).toHaveAttribute("aria-selected", "true");
}
