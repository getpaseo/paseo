import { execFileSync } from "node:child_process";
import { writeFileSync } from "node:fs";
import path from "node:path";
import { expect, type Locator, type Page } from "@playwright/test";
import { CLIENT_CAPS } from "@getpaseo/protocol/client-capabilities";
import { parseHostWorkspaceRouteFromPathname } from "@/utils/host-routes";
import { createMockIdleAgent, type IdleAgentSeedClient } from "./archive-tab";
import { connectDaemonClient } from "./daemon-client-loader";
import { getServerId } from "./server-id";

interface NoProjectDaemonClient extends IdleAgentSeedClient {
  connect(): Promise<void>;
  close(): Promise<void>;
  createWorkspace(input: { source: { kind: "managed_directory" }; title: string }): Promise<{
    workspace: { id: string; workspaceDirectory: string; projectId: string | null } | null;
    error: string | null;
  }>;
  archiveWorkspace(
    workspaceId: string,
  ): Promise<{ archivedAt: string | null; error: string | null }>;
  setWorkspaceLabel(input: {
    workspaceId: string;
    label: { name: string; color: string };
    assigned: boolean;
  }): Promise<unknown>;
}

export interface NoProjectWorkspace {
  workspaceId: string;
  title: string;
  directory: string;
}

/**
 * A daemon client that creates workspaces the way `paseo workspace create` does with no project:
 * it opts into workspaces without a project and asks the daemon for a managed directory.
 */
export interface NoProjectHost {
  createWorkspace(title: string): Promise<NoProjectWorkspace>;
  startIdleAgent(workspace: NoProjectWorkspace, title: string): Promise<{ id: string }>;
  /** Runs `git init` in the workspace directory, as a user would from a terminal, and commits one file on `main`. */
  initGitRepository(workspace: NoProjectWorkspace): void;
  addLabel(workspace: NoProjectWorkspace, name: string): Promise<void>;
  /** Archives every workspace it created that is still active, then disconnects. */
  close(): Promise<void>;
}

export async function connectNoProjectHost(): Promise<NoProjectHost> {
  const client = await connectDaemonClient<NoProjectDaemonClient>({
    clientIdPrefix: "no-project",
    capabilities: { [CLIENT_CAPS.projectlessWorkspaces]: true },
  });
  const created: NoProjectWorkspace[] = [];

  return {
    async createWorkspace(title) {
      const result = await client.createWorkspace({ source: { kind: "managed_directory" }, title });
      if (!result.workspace) throw new Error(result.error ?? `Failed to create ${title}`);
      expect(result.workspace.projectId).toBeNull();
      const workspace = {
        workspaceId: result.workspace.id,
        title,
        directory: result.workspace.workspaceDirectory,
      };
      created.push(workspace);
      return workspace;
    },
    startIdleAgent(workspace, title) {
      return createMockIdleAgent(client, {
        cwd: workspace.directory,
        workspaceId: workspace.workspaceId,
        title,
      });
    },
    initGitRepository(workspace) {
      const git = (...args: string[]) =>
        execFileSync("git", args, { cwd: workspace.directory, stdio: "ignore" });
      git("init", "-b", "main");
      git("config", "user.email", "e2e@paseo.test");
      git("config", "user.name", "Paseo E2E");
      writeFileSync(path.join(workspace.directory, "notes.md"), "# Notes\n");
      git("add", ".");
      git("commit", "-m", "Start notes");
    },
    async addLabel(workspace, name) {
      await client.setWorkspaceLabel({
        workspaceId: workspace.workspaceId,
        label: { name, color: "red" },
        assigned: true,
      });
    },
    async close() {
      for (const workspace of created) {
        await client.archiveWorkspace(workspace.workspaceId).catch(() => undefined);
      }
      await client.close().catch(() => undefined);
    },
  };
}

export function noProjectGroup(page: Page): Locator {
  return page.getByRole("group", { name: "No project", exact: true });
}

export function noProjectGroupHeader(page: Page): Locator {
  return page.getByTestId("sidebar-no-project-group-header");
}

type WorkspaceRef = Pick<NoProjectWorkspace, "workspaceId">;

export function sidebarRow(scope: Page | Locator, workspace: WorkspaceRef): Locator {
  return scope.getByTestId(`sidebar-workspace-row-${getServerId()}:${workspace.workspaceId}`);
}

export async function expectInNoProjectGroup(page: Page, workspace: WorkspaceRef): Promise<void> {
  await expect(sidebarRow(noProjectGroup(page), workspace)).toBeVisible({ timeout: 30_000 });
}

export async function toggleNoProjectGroup(page: Page, expanded: boolean): Promise<void> {
  await noProjectGroupHeader(page).click();
  await expectNoProjectGroupExpanded(page, expanded);
}

export async function expectNoProjectGroupExpanded(page: Page, expanded: boolean): Promise<void> {
  await expect(noProjectGroupHeader(page)).toHaveAttribute("aria-expanded", String(expanded), {
    timeout: 30_000,
  });
}

/** A Command Center row for a workspace with no project draws no project icon or name. */
export async function expectCommandCenterRowWithoutProject(row: Locator): Promise<void> {
  await expect(row).toBeVisible({ timeout: 30_000 });
  await expect(row.getByTestId("command-center-no-project-icon")).toBeVisible();
}

function workspaceProjectTrigger(page: Page): Locator {
  return page.getByRole("button", { name: "Workspace project" });
}

/** New workspace shows No project, and no Isolation or Base: there is no project to branch. */
export async function expectNewWorkspaceWithNoProject(page: Page): Promise<void> {
  await expect(page).toHaveURL(/\/new(?:\?.*)?$/, { timeout: 30_000 });
  await expect(workspaceProjectTrigger(page)).toContainText("No project", { timeout: 30_000 });
  await expect(page.getByTestId("workspace-create-isolation-trigger")).toHaveCount(0);
  await expect(page.getByTestId("new-workspace-ref-picker-trigger")).toHaveCount(0);
}

export async function expectNewWorkspaceProject(page: Page, label: string): Promise<void> {
  await expect(page).toHaveURL(/\/new(?:\?.*)?$/, { timeout: 30_000 });
  await expect(workspaceProjectTrigger(page)).toContainText(label, { timeout: 30_000 });
}

/** Sends the prompt with Enter and waits for the created workspace to open on it. */
export async function sendNewWorkspacePrompt(page: Page, prompt: string): Promise<WorkspaceRef> {
  const composer = page.getByRole("textbox", { name: "Message agent..." });
  await expect(composer).toBeEditable({ timeout: 30_000 });
  await composer.fill(prompt);
  await composer.press("Enter");
  await expect(page).toHaveURL(/\/workspace\//, { timeout: 30_000 });
  await expectUserMessage(page, prompt);
  const route = parseHostWorkspaceRouteFromPathname(new URL(page.url()).pathname);
  if (!route) throw new Error(`Expected a workspace route, got ${page.url()}`);
  return { workspaceId: route.workspaceId };
}

export async function expectUserMessage(page: Page, prompt: string): Promise<void> {
  await expect(
    page.getByTestId("user-message").filter({ visible: true }).filter({ hasText: prompt }),
  ).toBeVisible({ timeout: 30_000 });
}

/** Sends the prompt with Enter and expects New workspace to stay open with the error. */
export async function expectSendRefused(page: Page, prompt: string, error: string): Promise<void> {
  const composer = page.getByRole("textbox", { name: "Message agent..." });
  await expect(composer).toBeEditable({ timeout: 30_000 });
  await composer.fill(prompt);
  await composer.press("Enter");
  await expect(page.getByText(error, { exact: true }).filter({ visible: true })).toBeVisible({
    timeout: 30_000,
  });
  await expect(page).toHaveURL(/\/new(?:\?.*)?$/);
}

/**
 * The '+' on the No project header, revealed by hovering the header. It sits inside the header
 * button, so the accessibility tree does not expose it as a button of its own; like a project's
 * '+', it is found by test id.
 */
export async function startWorkspaceFromNoProjectGroup(page: Page): Promise<void> {
  await noProjectGroupHeader(page).hover();
  await page.getByTestId("sidebar-no-project-new-workspace").click();
  await expect(page).toHaveURL(/\/new\?.*noProject=1/, { timeout: 30_000 });
}

export async function startWorkspaceWithShortcut(page: Page): Promise<void> {
  await page.keyboard.press("ControlOrMeta+n");
  await expect(page).toHaveURL(/\/new(?:\?.*)?$/, { timeout: 30_000 });
}

export async function openWorkspaceFromSidebar(page: Page, workspace: WorkspaceRef): Promise<void> {
  await sidebarRow(page, workspace).click();
  await expect(page).toHaveURL(/\/workspace\//, { timeout: 30_000 });
}

/** Opens the Project picker and returns its option labels, top to bottom. */
export async function openProjectPicker(page: Page): Promise<Locator> {
  await workspaceProjectTrigger(page).click();
  const search = page.getByPlaceholder("Search projects");
  await expect(search).toBeVisible({ timeout: 30_000 });
  return page.getByRole("option");
}

/** No project sits first in the Project picker, set apart from the projects by a divider. */
export async function expectNoProjectPinnedFirst(page: Page, options: Locator): Promise<void> {
  await expect(options.first()).toHaveText("No project");
  await expect(page.getByTestId("combobox-pinned-separator").filter({ visible: true })).toHaveCount(
    1,
  );
}

export async function chooseProjectOption(options: Locator, label: string): Promise<void> {
  await options.filter({ hasText: label }).first().click();
}

export async function expectNoProjectOptionAbsent(page: Page, options: Locator): Promise<void> {
  await expect(options.first()).toBeVisible({ timeout: 30_000 });
  await expect(options.filter({ hasText: "No project" })).toHaveCount(0);
  await expect(page.getByTestId("combobox-pinned-separator")).toHaveCount(0);
}
