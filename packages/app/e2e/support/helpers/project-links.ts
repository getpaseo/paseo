import { expect, type Page } from "@playwright/test";
import type { LocalProjectLink, ProjectLinkPlacementRef } from "@/projects/local-project-links";
import { waitForConnectedHost } from "./hosts";
import { waitForSidebarHydration } from "./workspace-ui";

function projectLinksDialog(page: Page) {
  return page.getByTestId("project-links-sheet");
}

export async function restoreProjectLinks(
  page: Page,
  hosts: ReadonlyArray<{ serverId: string; port: number }>,
  links: readonly LocalProjectLink[],
): Promise<void> {
  await page.evaluate((storedLinks) => {
    const seedNonce = localStorage.getItem("@paseo:e2e-seed-nonce");
    if (!seedNonce)
      throw new Error("Expected e2e seed nonce before restoring local project links.");
    localStorage.setItem(
      "local-project-links",
      JSON.stringify({ state: { links: storedLinks }, version: 0 }),
    );
    localStorage.setItem("@paseo:e2e-disable-default-seed-once", seedNonce);
  }, links);
  await page.reload();
  for (const host of hosts) {
    await waitForConnectedHost(page, {
      serverId: host.serverId,
      endpoint: `localhost:${host.port}`,
    });
  }
  await waitForSidebarHydration(page);
}

export async function openProjectLinksFromSettings(page: Page): Promise<void> {
  await page.getByRole("button", { name: "Link projects", exact: true }).click();
  await expect(projectLinksDialog(page)).toBeVisible();
}

export async function openHostProjectLinksFromSettings(page: Page): Promise<void> {
  await page.getByRole("button", { name: "Link projects across hosts", exact: true }).click();
  await expect(projectLinksDialog(page)).toBeVisible();
}

export async function expectProjectLinkDetails(
  page: Page,
  { visible, hidden }: { visible: readonly string[]; hidden: readonly string[] },
): Promise<void> {
  const dialog = projectLinksDialog(page);
  for (const text of visible) await expect(dialog).toContainText(text);
  for (const text of hidden) await expect(dialog).not.toContainText(text);
}

export async function expectVerifiedProjectMatches(page: Page): Promise<void> {
  await expect(page.getByText("Verified matches", { exact: true })).toBeVisible();
}

export async function expectLinkedProjects(page: Page): Promise<void> {
  await expect(page.getByText("Linked projects", { exact: true })).toBeVisible();
}

export async function expectProjectLinkSavePending(page: Page): Promise<void> {
  await expect(page.getByTestId("project-links-saving")).toBeVisible();
  await expect(page.getByTestId("project-links-close")).toBeDisabled();
}

export async function expectProjectLinkSaveFailure(page: Page): Promise<void> {
  await expect(page.getByTestId("project-links-save-error")).toBeVisible();
  await expect(page.getByTestId("project-links-close")).toBeEnabled();
}

const PROJECT_LINKS_DATABASE = "paseo:local-project-links";

export async function holdProjectLinkWriteForFailure(page: Page): Promise<() => Promise<void>> {
  const blocker = await page.evaluateHandle(async (name) => {
    const connection = await new Promise<IDBDatabase>((resolve, reject) => {
      const request = indexedDB.open(name);
      request.addEventListener("success", () => resolve(request.result), { once: true });
      request.addEventListener("error", () => reject(request.error), { once: true });
    });
    // Keep a real version upgrade waiting. An app save queues behind the upgrade and fails
    // with a VersionError after the blocker closes because the app opens the previous version.
    await new Promise<void>((resolve, reject) => {
      const upgrade = indexedDB.open(name, connection.version + 1);
      upgrade.addEventListener("blocked", () => resolve(), { once: true });
      upgrade.addEventListener("success", () => upgrade.result.close(), { once: true });
      upgrade.addEventListener("error", () => reject(upgrade.error), { once: true });
    });
    return connection;
  }, PROJECT_LINKS_DATABASE);

  return async () => {
    await blocker.evaluate((connection) => connection.close());
    await blocker.dispose();
  };
}

export async function restoreProjectLinkWrites(page: Page): Promise<void> {
  // These tests seed the original link in localStorage. Remove the incompatible test
  // database so a retry can migrate the original snapshot.
  await page.evaluate(
    (name) =>
      new Promise<void>((resolve, reject) => {
        const request = indexedDB.deleteDatabase(name);
        request.addEventListener("success", () => resolve(), { once: true });
        request.addEventListener("error", () => reject(request.error), { once: true });
      }),
    PROJECT_LINKS_DATABASE,
  );
}

export async function linkVerifiedProjects(page: Page, count: number): Promise<void> {
  await projectLinksDialog(page)
    .getByRole("button", { name: `Link ${count} projects`, exact: true })
    .click();
}

function unlinkProjectButton(page: Page, { serverId, projectId }: ProjectLinkPlacementRef) {
  return page.getByTestId(`project-unlink-${JSON.stringify([serverId, projectId])}`);
}

export async function unlinkProject(page: Page, member: ProjectLinkPlacementRef) {
  await unlinkProjectButton(page, member).click();
}

export async function expectSavedProjectMembers(
  page: Page,
  members: readonly ProjectLinkPlacementRef[],
): Promise<void> {
  await expect(
    projectLinksDialog(page).getByRole("button", { name: "Unlink", exact: true }),
  ).toHaveCount(members.length);
  for (const member of members) await expect(unlinkProjectButton(page, member)).toBeVisible();
}

export async function expectNoProjectLinkMatches(page: Page): Promise<void> {
  await expect(projectLinksDialog(page).getByTestId("project-links-no-matches")).toBeVisible();
}

export async function closeProjectLinks(page: Page): Promise<void> {
  const dialog = projectLinksDialog(page);
  await dialog.getByTestId("project-links-close").click();
  await expect(dialog).toBeHidden();
}

export async function dismissCompactProjectLinksWithBackdrop(page: Page): Promise<void> {
  const backdrop = page.getByRole("button", { name: "Bottom sheet backdrop", exact: true });
  await expect(backdrop).toHaveCount(1);
  await backdrop.press("Enter");
  await expect(projectLinksDialog(page)).toBeHidden();
  await expect(backdrop).toHaveCount(0);
}
