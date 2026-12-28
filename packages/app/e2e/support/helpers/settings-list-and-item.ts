import type { Dialog, Locator, Page } from "@playwright/test";
import {
  buildProjectSettingsRoute,
  buildProjectsSettingsRoute,
  buildProviderSettingsRoute,
  buildSettingsHostSectionRoute,
} from "@/utils/host-routes";
import { expect } from "../fixtures";
import { answerDiscardQuestion } from "./agent-profiles";
import { gotoAppShell, openSettings } from "./app";
import { projectEquivalenceViewKey } from "./project-view-key";
import { chooseProviderAction } from "./provider-header";
import { expectAppRoute } from "./route-assertions";
import { connectSeedClient } from "./seed-client";
import { getServerId } from "./server-id";
import { openSettingsHostSection } from "./settings";
import { openProjectContextMenu, scrollSidebarTo } from "./sidebar";

/** Wide enough for the list and the open item side by side. */
export const SPLIT_WINDOW = { width: 1440, height: 900 };
/** A desktop window too narrow for both, so the item replaces the list. */
export const PAGES_WINDOW = { width: 1024, height: 900 };
export const PHONE_WINDOW = { width: 390, height: 844 };

export async function openProviders(page: Page): Promise<void> {
  await gotoAppShell(page);
  await openSettings(page);
  await openSettingsHostSection(page, getServerId(), "providers");
}

/** The screen the user sees; screens retained under it stay in the document. */
function onScreen(page: Page, testId: string): Locator {
  return page.getByTestId(testId).filter({ visible: true });
}

/** The provider rows on screen, in list order. */
export function providerRows(page: Page): Locator {
  return onScreen(page, "provider-list").getByRole("button", { name: / provider details$/ });
}

/** The whole line of each provider row, its switch included. */
export function providerRowLines(page: Page): Locator {
  // A row's menu button shares the prefix.
  return onScreen(page, "provider-list").locator(
    '[data-testid^="provider-row-"]:not([data-testid^="provider-row-menu-"])',
  );
}

/** One project's row, by the key the list identifies it with. */
export function projectRow(page: Page, projectKey: string): Locator {
  return onScreen(page, "projects-list").getByTestId(
    `project-row-${projectEquivalenceViewKey(projectKey)}`,
  );
}

/** The whole line of each project row. */
export function projectRowLines(page: Page): Locator {
  return onScreen(page, "projects-list").locator('[data-testid^="project-row-"]');
}

/** Each row's height, in list order, to compare a list against itself in another layout. */
export async function rowHeights(rows: Locator): Promise<number[]> {
  return rows.evaluateAll((lines) => lines.map((line) => line.getBoundingClientRect().height));
}

export async function expectRowHeights(rows: Locator, heights: number[]): Promise<void> {
  await expect.poll(() => rowHeights(rows)).toEqual(heights);
}

/** Every row of a list is as tall as `reference`, so none has taken a second line. */
export async function expectRowsAsTallAs(rows: Locator, reference: Locator): Promise<void> {
  await expect(reference).toBeVisible();
  await expect
    .poll(async () => {
      const height = await reference.evaluate((row) => row.getBoundingClientRect().height);
      return rows.evaluateAll(
        (lines, expected) =>
          lines
            .filter((line) => line.getBoundingClientRect().height !== expected)
            .map(
              (line) =>
                `${line.getAttribute("data-testid")}: ${line.getBoundingClientRect().height} not ${expected}`,
            ),
        height,
      );
    })
    .toEqual([]);
}

export function selectedProviderRows(page: Page): Locator {
  return onScreen(page, "provider-list").locator('[aria-current="true"]');
}

export async function expectProvidersListAlone(page: Page): Promise<void> {
  await expectAppRoute(page, buildSettingsHostSectionRoute(getServerId(), "providers"));
  await expect(onScreen(page, "provider-list")).toBeVisible();
  await expect(onScreen(page, "provider-detail-page")).toHaveCount(0);
  await expect(selectedProviderRows(page)).toHaveCount(0);
}

export async function expectProviderBesideList(
  page: Page,
  provider: { id: string; name: string },
): Promise<void> {
  await expectAppRoute(page, buildProviderSettingsRoute(getServerId(), provider.id));
  await expect(onScreen(page, "provider-detail-title")).toHaveText(provider.name);
  await expect(onScreen(page, "provider-list")).toBeVisible();
  await expect(selectedProviderRows(page)).toHaveCount(1);
  await expect(selectedProviderRows(page)).toHaveAccessibleName(
    `${provider.name} provider details`,
  );
}

export async function expectProviderPageAlone(
  page: Page,
  provider: { id: string; name: string },
): Promise<void> {
  await expectAppRoute(page, buildProviderSettingsRoute(getServerId(), provider.id));
  await expect(onScreen(page, "provider-detail-title")).toHaveText(provider.name);
  await expect(onScreen(page, "provider-list")).toHaveCount(0);
}

export async function selectSettingsSection(
  page: Page,
  section: "providers" | "projects",
): Promise<void> {
  await onScreen(page, `settings-host-section-${section}`).click();
}

/** The project rows on screen, in list order. */
export function projectRows(page: Page): Locator {
  return onScreen(page, "projects-list").getByRole("button", { name: /^Edit / });
}

export function selectedProjectRows(page: Page): Locator {
  return onScreen(page, "projects-list").locator('[aria-current="true"]');
}

/** The open project page; its name also appears in the list beside it. */
function projectPage(page: Page): Locator {
  return page.getByRole("main");
}

export async function expectProjectsListAlone(page: Page): Promise<void> {
  await expectAppRoute(page, buildProjectsSettingsRoute(getServerId()));
  await expect(onScreen(page, "projects-list")).toBeVisible();
  await expect(projectPage(page)).toHaveCount(0);
  await expect(selectedProjectRows(page)).toHaveCount(0);
}

export async function expectProjectBesideList(
  page: Page,
  project: { id: string; name: string },
): Promise<void> {
  await expectAppRoute(page, buildProjectSettingsRoute(getServerId(), project.id));
  await expect(projectPage(page).getByText(project.name, { exact: true })).toBeVisible();
  await expect(onScreen(page, "projects-list")).toBeVisible();
  await expect(selectedProjectRows(page)).toHaveCount(1);
  await expect(selectedProjectRows(page)).toHaveAccessibleName(`Edit ${project.name}`);
}

export async function expectProjectPageAlone(
  page: Page,
  project: { id: string; name: string },
): Promise<void> {
  await expectAppRoute(page, buildProjectSettingsRoute(getServerId(), project.id));
  await expect(projectPage(page).getByText(project.name, { exact: true })).toBeVisible();
  await expect(onScreen(page, "projects-list")).toHaveCount(0);
}

export async function leaveSettings(page: Page): Promise<void> {
  await page.getByTestId("settings-back-to-workspace").click();
  await expect(page).not.toHaveURL(/\/settings(\/|$)/);
}

export async function openProjectSettingsFromSidebar(
  page: Page,
  projectKey: string,
): Promise<void> {
  const projectViewKey = projectEquivalenceViewKey(projectKey);
  await scrollSidebarTo(page, page.getByTestId(`sidebar-project-row-${projectViewKey}`));
  await openProjectContextMenu(page, projectViewKey);
  await page.getByRole("menuitem", { name: "Open project settings" }).click();
}

/** Taps a project's row, without expecting its page to open. */
export async function tapProject(page: Page, projectName: string): Promise<void> {
  await projectRows(page)
    .and(page.getByRole("button", { name: `Edit ${projectName}`, exact: true }))
    .click();
}

/** Picks another project in the list while the open one has unsaved edits. */
export async function tapProjectWithConfirm(
  page: Page,
  projectName: string,
  decision: "accept" | "dismiss",
): Promise<void> {
  await answerDiscardQuestion(page, decision, () => tapProject(page, projectName));
}

/** Taps the open project's own row and then another one, expecting one question for both. */
export async function tapOwnRowThenProjectWithConfirm(
  page: Page,
  openProjectName: string,
  otherProjectName: string,
): Promise<void> {
  await answerDiscardQuestion(page, "dismiss", async () => {
    await tapProject(page, openProjectName);
    await tapProject(page, otherProjectName);
  });
}

/** Presses the page's way back to Projects: its breadcrumb, or the X beside the list. */
export async function backToProjectsWithConfirm(
  page: Page,
  decision: "accept" | "dismiss",
): Promise<void> {
  await answerDiscardQuestion(page, decision, () =>
    page.getByRole("button", { name: "Back to projects", exact: true }).click(),
  );
}

export async function selectSettingsSectionWithConfirm(
  page: Page,
  section: "providers" | "projects",
  decision: "accept" | "dismiss",
): Promise<void> {
  await answerDiscardQuestion(page, decision, () => selectSettingsSection(page, section));
}

/** The setup commands field of the project page on screen. */
export function projectSetup(page: Page): Locator {
  return page.getByRole("textbox", { name: "Worktree setup commands" }).filter({ visible: true });
}

/** Presses Remove on the open project's page and confirms it, without waiting for the host. */
export async function confirmOpenProjectRemoval(page: Page): Promise<void> {
  page.once("dialog", (dialog) => void dialog.accept());
  await onScreen(page, "project-settings-remove-button").click();
}

/**
 * Renames a project from another client. The host sends its messages in order, so once the new name
 * is on screen the app has handled every message released before this.
 */
export async function renameProjectElsewhere(project: { id: string }, name: string): Promise<void> {
  const client = await connectSeedClient();
  await client.renameProject(project.id, name);
  await client.close();
}

export function sidebarProjectRow(page: Page, projectKey: string): Locator {
  return page.getByTestId(`sidebar-project-row-${projectEquivalenceViewKey(projectKey)}`);
}

/** Chooses Remove for the open provider and confirms it, without waiting for the host. */
export async function confirmOpenProviderRemoval(page: Page): Promise<void> {
  page.once("dialog", (dialog) => void dialog.accept());
  await chooseProviderAction(page, "Remove");
}

/**
 * Removes the open project from its page, accepting every question asked, and returns what was
 * asked once the Projects list is back.
 */
export async function removeOpenProject(page: Page): Promise<string[]> {
  const questions: string[] = [];
  const accept = (dialog: Dialog) => {
    questions.push(dialog.message());
    void dialog.accept();
  };
  page.on("dialog", accept);
  await onScreen(page, "project-settings-remove-button").click();
  await expectProjectsListAlone(page);
  page.off("dialog", accept);
  return questions;
}
