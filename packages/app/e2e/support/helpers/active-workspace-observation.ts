import { randomUUID } from "node:crypto";
import { execFileSync } from "node:child_process";
import {
  appendFileSync,
  mkdirSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { expect, type Page } from "@playwright/test";
import { gotoAppShell } from "./app";
import { connectDaemonClient } from "./daemon-client-loader";
import { buildCreateAgentPreferences, buildSeededHost } from "./daemon-registry";
import { startIsolatedHostDaemon, type IsolatedHostDaemon } from "./isolated-host-daemon";
import { createTempGitRepo } from "./workspace";
import { waitForSidebarHydration } from "./workspace-ui";

export interface SeededObservedWorkspace {
  workspaceId: string;
  cwd: string;
  branch: string;
  title: string;
}

export interface ObservationDaemonClient {
  connect(): Promise<void>;
  close(): Promise<void>;
  fetchWorkspaces(options?: { subscribe?: Record<string, never> }): Promise<{
    entries: Array<{ id: string }>;
  }>;
  getCheckoutStatus(cwd: string): Promise<{
    cwd: string;
    currentBranch: string | null;
    isDirty: boolean;
  }>;
  collectDiagnostics(): Promise<{ diagnostic: string }>;
}

export interface SeededManyWorktreeDaemon {
  serverId: string;
  daemon: IsolatedHostDaemon;
  activeWorkspace: SeededObservedWorkspace;
  idleWorkspaces: SeededObservedWorkspace[];
  cleanup(): Promise<void>;
}

const TRACKED_FILE = "notes.txt";

function addGitWorktree(repoRoot: string, targetDir: string, branch: string): string {
  execFileSync("git", ["worktree", "add", "-b", branch, targetDir, "HEAD"], {
    cwd: repoRoot,
    stdio: "pipe",
  });
  return realpathSync(targetDir);
}

/**
 * Seeds an isolated real daemon with 1 recent active worktree and `idleCount` old idle worktrees
 * so the daemon cold-starts with many unarchived workspaces and real filesystem watchers.
 */
export async function seedManyWorktreeDaemon(input: {
  serverId: string;
  idleCount: number;
}): Promise<SeededManyWorktreeDaemon> {
  const tempRepo = await createTempGitRepo("active-ws-obs-repo-");
  const repoRoot = realpathSync(tempRepo.path);
  writeFileSync(path.join(repoRoot, TRACKED_FILE), "initial line\n", "utf8");
  execFileSync("git", ["add", TRACKED_FILE], { cwd: repoRoot, stdio: "pipe" });
  execFileSync("git", ["commit", "-m", "Add tracked notes file"], { cwd: repoRoot, stdio: "pipe" });

  const worktreesBase = realpathSync(mkdtempSync(path.join(tmpdir(), "active-ws-obs-wts-")));
  const paseoHome = mkdtempSync(path.join(tmpdir(), "active-ws-obs-home-"));
  const projectsDir = path.join(paseoHome, "projects");
  mkdirSync(projectsDir, { recursive: true });

  const nowIso = new Date().toISOString();
  const projectId = `prj_obs_${randomUUID().slice(0, 8)}`;
  const project = {
    projectId,
    rootPath: repoRoot,
    kind: "git",
    displayName: "obs-repo",
    customName: null,
    projectKey: null,
    customIconRevision: null,
    createdAt: "2026-01-01T00:00:00.000Z",
    updatedAt: nowIso,
    archivedAt: null,
  };

  const activeBranch = "active-branch-00";
  const activeCwd = addGitWorktree(repoRoot, path.join(worktreesBase, activeBranch), activeBranch);
  const activeWorkspace: SeededObservedWorkspace = {
    workspaceId: "wks_obs_active_00",
    cwd: activeCwd,
    branch: activeBranch,
    title: "Active Workspace",
  };

  const persistedWorkspaces: Array<Record<string, unknown>> = [
    {
      workspaceId: activeWorkspace.workspaceId,
      projectId,
      cwd: activeWorkspace.cwd,
      kind: "worktree",
      displayName: activeBranch,
      title: activeWorkspace.title,
      branch: activeBranch,
      worktreeRoot: activeWorkspace.cwd,
      baseBranch: "main",
      isPaseoOwnedWorktree: false,
      isPaseoOwnedDirectory: false,
      mainRepoRoot: repoRoot,
      pinnedAt: nowIso,
      createdAt: nowIso,
      updatedAt: nowIso,
      archivedAt: null,
      background: false,
    },
  ];

  const idleWorkspaces: SeededObservedWorkspace[] = [];
  for (let index = 1; index <= input.idleCount; index += 1) {
    const suffix = String(index).padStart(2, "0");
    const branch = `idle-branch-${suffix}`;
    const cwd = addGitWorktree(repoRoot, path.join(worktreesBase, branch), branch);
    // Keep idle-01 newest among idle rows (still >24h old) so it renders right beneath Active.
    const idleIso = index === 1 ? "2026-02-01T00:00:00.000Z" : "2026-01-01T00:00:00.000Z";
    const workspace: SeededObservedWorkspace = {
      workspaceId: `wks_obs_idle_${suffix}`,
      cwd,
      branch,
      title: `Idle Workspace ${suffix}`,
    };
    idleWorkspaces.push(workspace);
    persistedWorkspaces.push({
      workspaceId: workspace.workspaceId,
      projectId,
      cwd: workspace.cwd,
      kind: "worktree",
      displayName: branch,
      title: workspace.title,
      branch,
      worktreeRoot: workspace.cwd,
      baseBranch: "main",
      isPaseoOwnedWorktree: false,
      isPaseoOwnedDirectory: false,
      mainRepoRoot: repoRoot,
      createdAt: idleIso,
      updatedAt: idleIso,
      archivedAt: null,
      background: false,
    });
  }

  writeFileSync(path.join(projectsDir, "projects.json"), JSON.stringify([project]), "utf8");
  writeFileSync(
    path.join(projectsDir, "workspaces.json"),
    JSON.stringify(persistedWorkspaces),
    "utf8",
  );

  const daemon = await startIsolatedHostDaemon(input.serverId, {
    paseoHome,
    preserveHome: true,
  });

  return {
    serverId: input.serverId,
    daemon,
    activeWorkspace,
    idleWorkspaces,
    cleanup: async () => {
      await daemon.close().catch(() => undefined);
      rmSync(paseoHome, { recursive: true, force: true });
      rmSync(worktreesBase, { recursive: true, force: true });
      await tempRepo.cleanup().catch(() => undefined);
    },
  };
}

export async function connectObservationClient(port: number): Promise<ObservationDaemonClient> {
  return await connectDaemonClient<ObservationDaemonClient>({
    port,
    clientIdPrefix: "active-ws-obs",
  });
}

export async function readDaemonGitObservationCount(
  client: ObservationDaemonClient,
): Promise<number> {
  const { diagnostic } = await client.collectDiagnostics();
  const match = diagnostic.match(/Git observations:\s*(\d+)/);
  if (!match) {
    throw new Error(`Missing "Git observations" metric in daemon diagnostics:\n${diagnostic}`);
  }
  return Number.parseInt(match[1] ?? "", 10);
}

export async function expectDaemonGitObservationCount(
  client: ObservationDaemonClient,
  expectedCount: number,
): Promise<void> {
  await expect
    .poll(() => readDaemonGitObservationCount(client), { timeout: 15_000 })
    .toBe(expectedCount);
}

export async function openAppWithBranchAndDiffColumns(
  page: Page,
  input: { serverId: string; port: number },
): Promise<void> {
  const nowIso = new Date().toISOString();
  await page.addInitScript(
    ({ host, preferences, settings }) => {
      localStorage.setItem("@paseo:e2e", "1");
      localStorage.setItem("@paseo:daemon-registry", JSON.stringify([host]));
      localStorage.setItem("@paseo:settings", JSON.stringify(settings));
      localStorage.setItem("@paseo:create-agent-preferences", JSON.stringify(preferences));
    },
    {
      host: buildSeededHost({
        serverId: input.serverId,
        endpoint: `127.0.0.1:${input.port}`,
        label: "observation daemon",
        nowIso,
      }),
      preferences: buildCreateAgentPreferences(),
      settings: {
        sidebarRowItems: { branch: true },
        sidebarWorkspaceTrailing: "diff",
      },
    },
  );
  await gotoAppShell(page);
  await waitForSidebarHydration(page);
}

export function appendExternalGitEdit(cwd: string, lines: string[]): void {
  appendFileSync(path.join(cwd, TRACKED_FILE), `${lines.join("\n")}\n`, "utf8");
}

export async function expectSidebarRowShowsBranch(
  page: Page,
  input: { serverId: string; workspaceId: string; branch: string },
): Promise<void> {
  const row = page.getByTestId(`sidebar-workspace-row-${input.serverId}:${input.workspaceId}`);
  await expect(row).toBeVisible({ timeout: 30_000 });
  await expect(row).toContainText(input.branch, { timeout: 15_000 });
}

export async function expectSidebarRowShowsAdditions(
  page: Page,
  input: { serverId: string; workspaceId: string; additions: number },
): Promise<void> {
  const row = page.getByTestId(`sidebar-workspace-row-${input.serverId}:${input.workspaceId}`);
  await expect(row).toContainText(`+${input.additions}`, { timeout: 30_000 });
}
