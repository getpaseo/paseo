import { execFileSync, spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { mkdir, mkdtemp, readFile, rm, symlink, unlink, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import path from "node:path";
import { type Locator, type Page } from "@playwright/test";
import { buildHostWorkspaceRoute, buildSettingsSectionRoute } from "../../src/utils/host-routes";
import { test, expect } from "../support/fixtures";
import { daemonWsRoutePattern } from "../support/helpers/daemon-port";
import {
  createWsFrameAssembler,
  parseWsJsonFrame,
  sendWsFrames,
} from "../support/helpers/ws-frames";
import { getServerId } from "../support/helpers/server-id";
import { connectSeedClient } from "../support/helpers/seed-client";
import { createTempGitRepo, resolveTempRoot } from "../support/helpers/workspace";
import {
  dragWorkspaceFileToComposer,
  openFileExplorer,
  openFileFromExplorer,
} from "../support/helpers/file-explorer";
import {
  createAgentTabFromMenu,
  openChangesPanel,
  openChangesTreePanel,
  scrollDiffToEnd,
  waitForWorkspaceTabsVisible,
} from "../support/helpers/workspace-tabs";
import { buildPullRequest, servePullRequest } from "../support/helpers/pull-request";
import { expectOneVisibleComposer } from "../support/helpers/composer";
import { runCommandCenterItem } from "../support/helpers/command-center";

interface DirtyWorkspace {
  id: string;
  repoPath: string;
}

interface WorkspaceFixtureOptions {
  workspaceSubdirectory?: string;
  openViaSymlink?: boolean;
  includeDeletedFile?: boolean;
  includeNestedFolders?: boolean;
  includeRenamedFile?: boolean;
  // A root-level file whose name sorts BEFORE the root-level "src" directory.
  // zz-untracked.txt cannot stand in for it: "src" < "zz", so that file lands
  // last whether paths are compared whole or segment by segment.
  includeRootFileSortingFirst?: boolean;
  includeOutsideNestedFile?: boolean;
  includeUntrackedFile?: boolean;
}

interface CleanupTask {
  run: () => Promise<void>;
}

const cleanupTasks: CleanupTask[] = [];
const APP_SETTINGS_KEY = "@paseo:app-settings";

function changesTree(page: Page) {
  return page.getByTestId("changes-file-tree").filter({ visible: true });
}

function diffHeaderForPath(panel: Locator, filePath: string): Locator {
  return panel.locator(`[data-diff-header-path="${filePath}"]`).getByTestId(/^diff-file-\d+$/);
}

async function readFileIfPresent(filePath: string): Promise<string | null> {
  try {
    return await readFile(filePath, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") {
      return null;
    }
    throw error;
  }
}

async function failNextDiscardRequest(page: Page): Promise<void> {
  await page.routeWebSocket(daemonWsRoutePattern(), (browserSocket) => {
    const serverSocket = browserSocket.connectToServer();
    browserSocket.onMessage((message) => {
      const envelope = parseWsJsonFrame<{
        message?: { type?: string; cwd?: string; requestId?: string };
      }>(message);
      if (envelope?.message?.type === "checkout.discard_changes.request") {
        browserSocket.send(
          JSON.stringify({
            type: "session",
            message: {
              type: "checkout.discard_changes.response",
              payload: {
                cwd: envelope.message.cwd,
                success: false,
                error: { code: "UNKNOWN", message: "Injected revert failure" },
                requestId: envelope.message.requestId,
              },
            },
          }),
        );
        return;
      }
      serverSocket.send(message);
    });
    serverSocket.onMessage((message) => browserSocket.send(message));
  });
}

const CHANGES_PREFERENCES_KEY = "@paseo:changes-preferences";

const BEFORE = `import { useLayoutEffect, useMemo, useRef, useState } from "react";

interface UseMountedTabSetInput {
  activeTabId: string | null;
  allTabIds: string[];
  cap: number;
}

interface UseMountedTabSetResult {
  mountedTabIds: Set<string>;
}

function createInitialMountedTabIds(input: UseMountedTabSetInput): Set<string> {
  if (!input.activeTabId || !input.allTabIds.includes(input.activeTabId)) {
    return new Set<string>();
  }
  return new Set<string>([input.activeTabId]);
}

function setsEqual(left: Set<string>, right: Set<string>): boolean {
  if (left.size !== right.size) {
    return false;
  }
  for (const value of left) {
    if (!right.has(value)) {
      return false;
    }
  }
  return true;
}

export function useMountedTabSet(input: UseMountedTabSetInput): UseMountedTabSetResult {
  const { activeTabId, allTabIds, cap } = input;
  const allTabIdsKey = allTabIds.join("\\u0000");
  const availableTabIds = useMemo(() => {
    void allTabIdsKey;
    return new Set(allTabIds);
  }, [allTabIds, allTabIdsKey]);
  const [mountedTabIds, setMountedTabIds] = useState(() => createInitialMountedTabIds(input));
  const lruRef = useRef(activeTabId && allTabIds.includes(activeTabId) ? [activeTabId] : []);

  useLayoutEffect(() => {
    const nextLru = lruRef.current.filter((tabId) => availableTabIds.has(tabId));
    if (activeTabId && availableTabIds.has(activeTabId)) {
      const existingIndex = nextLru.indexOf(activeTabId);
      if (existingIndex >= 0) {
        nextLru.splice(existingIndex, 1);
      }
      nextLru.unshift(activeTabId);
    }
    if (nextLru.length > cap) {
      nextLru.length = cap;
    }

    lruRef.current = nextLru;
    setMountedTabIds((previousMountedTabIds) => {
      const nextMountedTabIds = new Set(nextLru);
      return setsEqual(previousMountedTabIds, nextMountedTabIds)
        ? previousMountedTabIds
        : nextMountedTabIds;
    });
  }, [activeTabId, availableTabIds, cap]);

  return { mountedTabIds };
}
`;

const AFTER = `import { useLayoutEffect, useMemo, useRef, useState } from "react";

interface UseMountedTabSetInput {
  activeTabId: string | null;
  allTabIds: string[];
  cap: number;
}

interface UseMountedTabSetResult {
  mountedTabIds: Set<string>;
}

interface DeriveRenderMountedTabIdsInput {
  activeTabId: string | null;
  availableTabIds: Set<string>;
  cap: number;
  mountedTabIds: Set<string>;
}

function createInitialMountedTabIds(input: UseMountedTabSetInput): Set<string> {
  if (!input.activeTabId || !input.allTabIds.includes(input.activeTabId)) {
    return new Set<string>();
  }
  return new Set<string>([input.activeTabId]);
}

function setsEqual(left: Set<string>, right: Set<string>): boolean {
  if (left.size !== right.size) {
    return false;
  }
  for (const value of left) {
    if (!right.has(value)) {
      return false;
    }
  }
  return true;
}

function deriveRenderMountedTabIds(input: DeriveRenderMountedTabIdsInput): Set<string> {
  const { activeTabId, availableTabIds, cap, mountedTabIds } = input;
  if (!activeTabId || !availableTabIds.has(activeTabId) || mountedTabIds.has(activeTabId)) {
    return mountedTabIds;
  }

  const next = new Set<string>([activeTabId]);
  const maxSize = Math.max(1, cap);
  for (const tabId of mountedTabIds) {
    if (next.size >= maxSize) {
      break;
    }
    if (availableTabIds.has(tabId)) {
      next.add(tabId);
    }
  }
  return next;
}

export function useMountedTabSet(input: UseMountedTabSetInput): UseMountedTabSetResult {
  const { activeTabId, allTabIds, cap } = input;
  const allTabIdsKey = allTabIds.join("\\u0000");
  const availableTabIds = useMemo(() => {
    void allTabIdsKey;
    return new Set(allTabIds);
  }, [allTabIds, allTabIdsKey]);
  const [mountedTabIds, setMountedTabIds] = useState(() => createInitialMountedTabIds(input));
  const lruRef = useRef(activeTabId && allTabIds.includes(activeTabId) ? [activeTabId] : []);
  const renderMountedTabIds = useMemo(
    () =>
      deriveRenderMountedTabIds({
        activeTabId,
        availableTabIds,
        cap,
        mountedTabIds,
      }),
    [activeTabId, availableTabIds, cap, mountedTabIds],
  );

  useLayoutEffect(() => {
    const nextLru = lruRef.current.filter((tabId) => availableTabIds.has(tabId));
    if (activeTabId && availableTabIds.has(activeTabId)) {
      const existingIndex = nextLru.indexOf(activeTabId);
      if (existingIndex >= 0) {
        nextLru.splice(existingIndex, 1);
      }
      nextLru.unshift(activeTabId);
    }
    if (nextLru.length > cap) {
      nextLru.length = cap;
    }

    lruRef.current = nextLru;
    setMountedTabIds((previousMountedTabIds) => {
      const nextMountedTabIds = new Set(nextLru);
      return setsEqual(previousMountedTabIds, nextMountedTabIds)
        ? previousMountedTabIds
        : nextMountedTabIds;
    });
  }, [activeTabId, availableTabIds, cap]);

  return { mountedTabIds: renderMountedTabIds };
}
`;

test.afterEach(async () => {
  for (const task of cleanupTasks.splice(0)) {
    await task.run();
  }
});

test("Changes without a comparison base explains how to view pending changes", async ({ page }) => {
  const workspace = await createWorkspaceWithManyTinyDiffs(2, "dev");
  // A sole branch such as dev is the repository default. With several custom branches, no
  // remote and a detached HEAD, nothing says which branch to compare against.
  execFileSync("git", ["branch", "release"], { cwd: workspace.repoPath });
  execFileSync("git", ["checkout", "--detach"], { cwd: workspace.repoPath, stdio: "ignore" });
  await openWorkspaceChangesTree(page, workspace);
  await expect(
    page.getByText("Comparison base is unavailable. Select Uncommitted to view pending changes."),
  ).toBeVisible();
  await selectChangesComparison(page, "Uncommitted");
  await expect(changesTree(page).getByText("file-0000.ts", { exact: true })).toBeVisible();
});
async function openWorkspaceChangesTree(page: Page, workspace: DirtyWorkspace): Promise<void> {
  await page.setViewportSize({ width: 1400, height: 900 });
  await page.goto(buildHostWorkspaceRoute(getServerId(), workspace.id));
  await waitForWorkspaceTabsVisible(page);
  await openChangesTreePanel(page);
}

test("streamed Changes shows the tree before completion and applies a one-file refresh", async ({
  page,
}) => {
  test.setTimeout(120_000);
  const workspace = await createLargeStreamedWorkspace();
  await addOversizedSibling(workspace);
  const stream = await holdDiffCompletion(page);
  await openWorkspaceChangesSurface(page, workspace, 90_000);
  await expectAnnouncedTreeAndLoader(page);
  stream.finish();
  await expect.poll(() => stream.completed, { timeout: 60_000 }).toBeGreaterThan(0);
  await expect(page.getByRole("progressbar", { name: "Loading..." })).toHaveCount(0);
  const connections = stream.connections;
  const panel = page.getByTestId("working-diff-panel").filter({ visible: true });
  await expect(panel.getByTestId("diff-file-0")).toHaveAccessibleName("src/file-0000.ts, +90, -1");
  await addOneLineToFirstFile(workspace);
  await expect.poll(() => stream.changedBodies.at(-1), { timeout: 30_000 }).toBe(1);
  await expect(panel.getByTestId("diff-file-0")).toHaveAccessibleName("src/file-0000.ts, +91, -1");
  await expect(page.getByRole("progressbar", { name: "Loading..." })).toHaveCount(0);
  expect(stream.connections).toBe(connections);
});

test("reopening compact Changes keeps the painted diff while it resubscribes", async ({ page }) => {
  const workspace = await createWorkspaceWithMountedTabDiff();
  const stream = await holdDiffCompletion(page);
  const explorer = await openCompactChanges(page, workspace);
  stream.finish();
  const firstFile = explorer.getByTestId("diff-file-0");
  await expect(firstFile).toBeVisible({ timeout: 30_000 });
  const painted = await firstFile.getAttribute("aria-label");

  await explorer.getByTestId("workspace-tab-files").click();
  stream.hold();
  await explorer.getByTestId("workspace-tab-changes_tree").click();
  await expect.poll(() => stream.held, { timeout: 30_000 }).toBeGreaterThan(0);
  await expect(page.getByRole("progressbar", { name: "Loading..." })).toHaveCount(0);
  await expect(firstFile).toHaveAccessibleName(painted ?? "");
  stream.finish();
});

async function createLargeStreamedWorkspace(): Promise<DirtyWorkspace> {
  const workspace = await createWorkspaceWithManyTinyDiffs(252);
  await Promise.all(
    Array.from({ length: 252 }, (_, file) =>
      writeFile(
        path.join(workspace.repoPath, `src/file-${String(file).padStart(4, "0")}.ts`),
        Array.from(
          { length: 90 },
          (_unused, line) =>
            `export const fn${line} = (param: string) => ({ key: param, value: ${file} });`,
        ).join("\n") + "\n",
      ),
    ),
  );
  return workspace;
}
async function addOversizedSibling(workspace: DirtyWorkspace): Promise<void> {
  await writeFile(path.join(workspace.repoPath, "zz-too-large.txt"), "x".repeat(1024 * 1024 + 1));
}
async function addOneLineToFirstFile(workspace: DirtyWorkspace): Promise<void> {
  const file = path.join(workspace.repoPath, "src/file-0000.ts");
  await writeFile(file, (await readFile(file, "utf8")) + "export const refreshed = true;\n");
}
async function holdDiffCompletion(page: Page) {
  const { decodeDiffFrame, DiffOpcode } = await import("@getpaseo/protocol/binary-frames/index");
  let holding = true;
  let connections = 0;
  let completed = 0;
  const completions: Array<() => void> = [];
  const changedBodies: number[] = [];
  const bodyCounts = new Map<number, number>();
  await page.routeWebSocket(daemonWsRoutePattern(), (browserSocket) => {
    connections++;
    const serverSocket = browserSocket.connectToServer();
    const assembleServer = createWsFrameAssembler();
    browserSocket.onMessage((message) => serverSocket.send(message));
    serverSocket.onMessage((raw) => {
      const assembled = assembleServer(raw);
      if (!assembled) return;
      const binary = assembled.binary;
      if (binary && binary[0] >= DiffOpcode.Begin && binary[0] <= DiffOpcode.End) {
        const frame = decodeDiffFrame(binary);
        if (frame.opcode === DiffOpcode.Begin) bodyCounts.set(frame.slot, 0);
        else if (frame.opcode === DiffOpcode.Bodies)
          bodyCounts.set(frame.slot, (bodyCounts.get(frame.slot) ?? 0) + frame.files.length);
        else {
          completed++;
          changedBodies.push(bodyCounts.get(frame.slot) ?? 0);
        }
      }
      if (holding && binary && binary[0] === DiffOpcode.End) {
        completions.push(() => sendWsFrames(browserSocket, assembled.frames));
        return;
      }
      sendWsFrames(browserSocket, assembled.frames);
    });
  });
  return {
    changedBodies,
    get connections() {
      return connections;
    },
    get completed() {
      return completed;
    },
    get held() {
      return completions.length;
    },
    hold: () => {
      holding = true;
    },
    finish: () => {
      holding = false;
      completions.splice(0).forEach((send) => send());
    },
  };
}
async function expectWorkingDiffLoaded(page: Page, timeout: number): Promise<void> {
  const panel = page.getByTestId("working-diff-panel").filter({ visible: true });
  await expect(panel.getByTestId("diff-file-0")).toBeAttached({ timeout });
}
async function expectAnnouncedTreeAndLoader(page: Page): Promise<void> {
  await expect(changesTree(page).first()).toBeVisible();
  await expect(page.getByRole("progressbar", { name: "Loading..." }).first()).toBeVisible();
}

test("clean committed checkout opens All changes, switches comparisons, and links empty Uncommitted back to Committed", async ({
  page,
}) => {
  const workspace = await createWorkspaceWithCommittedDiff();

  await openWorkspaceChangesSurface(page, workspace, 90_000);

  const panel = page.getByTestId("working-diff-panel").filter({ visible: true });
  const tree = page.getByTestId("changes-tree-panel").filter({ visible: true });
  const mode = tree.getByTestId("changes-diff-status-trigger");

  await test.step("opens All changes with no worktree base on a regular checkout", async () => {
    await expect(mode).toContainText("All changes");
    await expect(panel.getByTestId("diff-file-0")).toHaveAccessibleName(
      "committed-only.ts, +1, -0",
    );
    const header = page.getByTestId("changes-repository-header").filter({ visible: true });
    await expect(header).toContainText("feature");
    await expect(header).not.toContainText("main");
    await expect(page.getByTestId("workspace-base-branch-trigger")).toHaveCount(0);
    await expect(page.getByRole("button", { name: "Jump to file" })).toHaveCount(0);
  });

  await test.step("switches between Committed and Uncommitted and links empty state back to Committed", async () => {
    await mode.click();
    await page.getByTestId("changes-diff-mode-committed").click();
    await expect(panel.getByTestId("diff-file-0")).toHaveAccessibleName(
      "committed-only.ts, +1, -0",
    );
    await expect(tree.getByTestId("changes-selected-diff-stat")).toHaveText("+1-0");

    await mode.click();
    await page.getByTestId("changes-diff-mode-uncommitted").click();
    await expect(tree.getByText("No changes to display", { exact: true })).toBeVisible();
    await expect(tree.getByTestId("changes-selected-diff-stat")).toHaveCount(0);
    await expect(panel.getByText("No changes to display", { exact: true })).toBeVisible();

    const seeCommitted = tree.getByRole("button", { name: "See committed changes" });
    await expect(seeCommitted).toBeVisible();
    await seeCommitted.click();
    await expect(mode).toContainText("Committed");
    await expect(panel.getByTestId("diff-file-0")).toHaveAccessibleName(
      "committed-only.ts, +1, -0",
    );
  });

  await test.step("compact Changes shows Jump to file only when the comparison is populated", async () => {
    const explorer = await openCompactChanges(page, workspace);
    await expect(explorer.getByRole("button", { name: "Jump to file" })).toBeVisible();
    await selectEmptyUncommittedComparison(page, explorer);
    await expect(page.getByRole("button", { name: "Jump to file" })).toHaveCount(0);
  });
});

test("All changes combines committed and pending edits and preserves an unfinished review", async ({
  page,
  context,
}) => {
  const workspace = await createWorkspaceWithNetDiff();
  await context.grantPermissions(["clipboard-read", "clipboard-write"]);
  await configureDiffPresentation(page, { layout: "unified", wrapLines: false });
  await openWorkspaceChangesSurface(page, workspace);
  const tree = page.getByTestId("changes-tree-panel").filter({ visible: true });
  const panel = page.getByTestId("working-diff-panel").filter({ visible: true });
  const mode = tree.getByRole("button", { name: "Diff mode", exact: true });
  await expect(mode).toContainText("All changes");
  await expectNetComparisonFiles(page, ["a-tracked.ts", "b-committed.ts"]);
  await expectRenderedAddedLine(page, "committed");

  await test.step("an unfinished review survives the first dirty edit", async () => {
    await startReviewOnFirstChangedLine(page);
    await page
      .getByRole("textbox", { name: "Review comment" })
      .fill("Unfinished review stays here");
    await writeFile(path.join(workspace.repoPath, "c-untracked.txt"), "untracked\n");
    await expectNetComparisonFiles(page, ["a-tracked.ts", "b-committed.ts", "c-untracked.txt"]);
    await expect(mode).toContainText("All changes");
    await expect(page.getByRole("textbox", { name: "Review comment" })).toHaveValue(
      "Unfinished review stays here",
    );
    await cancelInlineReview(page);
  });
  await test.step("pending edits form a live net patch over the committed edit", async () => {
    await writeFile(path.join(workspace.repoPath, "a-tracked.ts"), "working\n");
    await expectRenderedAddedLine(page, "working");
    await expect(panel.getByTestId("diff-file-0")).toHaveAccessibleName("a-tracked.ts, +1, -1");
  });
  await test.step("committing the same contents preserves the rendered comparison", async () => {
    execFileSync("git", ["add", "--all"], { cwd: workspace.repoPath });
    execFileSync("git", ["commit", "-m", "Commit pending changes"], { cwd: workspace.repoPath });
    await expect(page.getByTestId("changes-primary-cta")).toContainText("Merge", {
      timeout: 30_000,
    });
    await expect(mode).toContainText("All changes");
    await expectNetComparisonFiles(page, ["a-tracked.ts", "b-committed.ts", "c-untracked.txt"]);
    await expectRenderedAddedLine(page, "working");
  });
  await test.step("undoing to the comparison base removes the net change", async () => {
    await writeFile(path.join(workspace.repoPath, "a-tracked.ts"), "base\n");
    await expectNetComparisonFiles(page, ["b-committed.ts", "c-untracked.txt"]);
    await expect(mode).toContainText("All changes");
  });
});

test("Changes offers Publish for a branch that was never pushed and publishing sets its upstream", async ({
  page,
}) => {
  const workspace = await createWorkspaceWithRemote((repoPath) => {
    execFileSync("git", ["checkout", "-b", "feature"], { cwd: repoPath });
  });
  await openWorkspaceChangesSurface(page, workspace);
  const primary = page.getByTestId("changes-primary-cta");

  await test.step("committing the edit makes Publish the primary action", async () => {
    await expect(primary).toHaveAccessibleName("Commit", { timeout: 30_000 });
    commitAllWithGit(workspace.repoPath, "Feature work");
    await expect(primary).toHaveAccessibleName("Publish", { timeout: 30_000 });
  });
  await test.step("Publish sends the branch and sets its upstream", async () => {
    await primary.click();
    await expect
      .poll(() => remoteBranchHead(workspace, "feature"), { timeout: 30_000 })
      .toBe(localHead(workspace));
    // git writes the upstream after the remote has the branch, so wait for it too.
    await expect
      .poll(() => branchUpstream(workspace, "feature"), { timeout: 30_000 })
      .toBe("origin/feature");
    await expect(primary).not.toHaveAccessibleName("Publish", { timeout: 30_000 });
  });
});

test("a rejected push offers the Git output behind View Log and copies it", async ({
  page,
  context,
}) => {
  await context.grantPermissions(["clipboard-read", "clipboard-write"]);
  const workspace = await createWorkspaceWithRemote((repoPath) => {
    const hook = path.join(repoPath, "remote.git/hooks/pre-receive");
    writeFileSync(hook, "#!/bin/sh\necho 'pushes are frozen' >&2\nexit 1\n", { mode: 0o755 });
  });
  await openWorkspaceChangesSurface(page, workspace);
  const primary = page.getByTestId("changes-primary-cta");
  await expect(primary).toHaveAccessibleName("Commit", { timeout: 30_000 });
  commitAllWithGit(workspace.repoPath, "Frozen work");
  await expect(primary).toHaveAccessibleName("Push", { timeout: 30_000 });

  await primary.click();
  await expect(page.getByTestId("app-toast-message")).toContainText("Failed to push", {
    timeout: 30_000,
  });
  await expect(page.getByTestId("app-toast-message")).not.toContainText("pushes are frozen");
  await page.getByTestId("git-error-toast-view-log").click();
  const log = page.getByTestId("git-error-log-sheet");
  await expect(log).toContainText("pushes are frozen");
  await log.getByRole("button", { name: "Copy log" }).click();
  await expect
    .poll(() => page.evaluate(() => navigator.clipboard.readText()))
    .toContain("pushes are frozen");

  await test.step("on a phone the error leaves Push free to try again", async () => {
    const explorer = await openCompactChanges(page, workspace);
    const push = explorer.getByRole("button", { name: "Push", exact: true });
    await push.click();
    await expect(page.getByTestId("app-toast-message")).toContainText("Failed to push", {
      timeout: 30_000,
    });
    // A trial click fails while anything covers the button.
    await push.click({ trial: true, timeout: 1_000 });
  });
});

test("a conflicted merge blocks Commit until it is resolved", async ({ page }) => {
  const workspace = await createWorkspaceWithRemote(() => {});
  commitAllWithGit(workspace.repoPath, "Local work");
  pushTeammateEdit(workspace, "tracked.ts", "export const tracked = 3;\n");
  mergeRemoteWithConflicts(workspace);
  await openWorkspaceChangesSurface(page, workspace);
  const tree = page.getByTestId("changes-tree-panel").filter({ visible: true });

  await expect(tree.getByTestId("changes-conflicts")).toHaveText("1 conflict", { timeout: 30_000 });
  await expect(tree.getByTestId("changes-branch-status")).toHaveText("↓1 ↑1");
  await tree.getByRole("button", { name: "Commit", exact: true }).click();
  await expect(page.getByTestId("app-toast-message")).toHaveText(
    "Resolve merge conflicts before committing",
  );
  await tree.getByTestId("changes-primary-cta-caret").click();
  await expect(page.getByTestId("changes-menu-commit")).toContainText(
    "Resolve merge conflicts before committing",
  );
  await page.keyboard.press("Escape");

  await writeFile(path.join(workspace.repoPath, "tracked.ts"), "export const tracked = 4;\n");
  execFileSync("git", ["add", "--all"], { cwd: workspace.repoPath });

  await expect(tree.getByTestId("changes-conflicts")).toHaveCount(0, { timeout: 30_000 });
  await tree.getByRole("button", { name: "Commit", exact: true }).click();
  await expect(tree.getByTestId("changes-branch-status")).toHaveText("↑2", { timeout: 60_000 });
});

test("a failed sign-in says so beside the branch, and pressing it fetches again", async ({
  page,
}) => {
  const workspace = await createWorkspaceWithRemote(() => {});
  const remote = await serveRemoteThatRefusesSignIn();
  setRemoteUrl(workspace, remote.url);
  await openWorkspaceChangesSurface(page, workspace);
  const tree = page.getByTestId("changes-tree-panel").filter({ visible: true });
  const status = tree.getByTestId("changes-branch-status");

  await test.step("a refused fetch names the problem and keeps the detail in its tooltip", async () => {
    await tree.getByTestId("changes-primary-cta-caret").click();
    await page.getByTestId("changes-menu-fetch").click();
    await expect(status).toHaveText("Sign-in failed", { timeout: 30_000 });
    await page.keyboard.press("Escape");
    await tree.getByRole("button", { name: "Sign-in failed" }).hover();
    await expect(page.getByRole("tooltip")).toContainText("fatal:");
  });

  await test.step("pressing it once the remote accepts the user recovers", async () => {
    setRemoteUrl(workspace, workspace.remotePath);
    await tree.getByRole("button", { name: "Sign-in failed" }).click();
    await expect(status).toHaveText("Up to date", { timeout: 30_000 });
  });
});

test("Changes shows the branch's pull request, which opens in Paseo or on its forge", async ({
  page,
  context,
}) => {
  await context.route("https://github.com/**", (route) => route.fulfill({ body: "GitHub" }));
  const forge = await servePullRequest(page, buildPullRequest({ mergeable: "CONFLICTING" }));
  const workspace = await createWorkspaceWithRemote(() => {});
  await openWorkspaceChangesSurface(page, workspace);
  const tree = page.getByTestId("changes-tree-panel").filter({ visible: true });

  await test.step("Git actions live in Changes, and the workspace header has none", async () => {
    await expect(tree.getByTestId("changes-primary-cta")).toHaveAccessibleName("Commit");
    await expect(page.getByRole("button", { name: "Commit", exact: true })).toHaveCount(1);
    await page.getByTestId("workspace-header-menu-trigger").filter({ visible: true }).click();
    const menu = page.getByTestId("workspace-header-menu");
    await expect(menu.getByRole("menuitem", { name: "Copy workspace path" })).toBeVisible();
    await expect(menu.getByRole("menuitem", { name: "Commit" })).toHaveCount(0);
    await page.keyboard.press("Escape");
  });

  await test.step("the trailing link opens the forge and leaves Changes open", async () => {
    const popup = page.waitForEvent("popup");
    await tree.getByRole("button", { name: "Open on GitHub" }).click();
    expect((await popup).url()).toBe("https://github.com/acme/web/pull/128");
    await expect(tree).toBeVisible();
  });

  await test.step("the row opens the pull request tab, which explains the conflicts", async () => {
    await tree.getByRole("button", { name: "Pull request #128, Open, Merge conflicts" }).click();
    const pullRequest = page.getByTestId("pr-pane").filter({ visible: true });
    await expect(pullRequest).toContainText("Merge conflicts");
    await expect(pullRequest).toContainText("Update from main and resolve them");
  });

  await test.step("a merged pull request keeps its row and a branch without one has none", async () => {
    forge.show(buildPullRequest({ state: "merged", isMerged: true }));
    await reopenChangesTree(page);
    await expect(
      tree.getByRole("button", { name: "Pull request #128, Merged", exact: true }),
    ).toBeVisible({ timeout: 30_000 });

    forge.show(null);
    await reopenChangesTree(page);
    await expect(tree.getByTestId("changes-branch-status")).toBeVisible();
    await expect(tree.getByTestId("changes-pull-request-row")).toHaveCount(0);
  });
});

test("Fetch from the Command Center reaches the active workspace's remote", async ({ page }) => {
  const workspace = await createWorkspaceWithRemote(() => {});
  await openWorkspaceChangesSurface(page, workspace);
  const primary = page.getByTestId("changes-primary-cta");
  await expect(primary).toHaveAccessibleName("Commit", { timeout: 30_000 });
  commitAllWithGit(workspace.repoPath, "Local work");
  await expect(primary).toHaveAccessibleName("Push", { timeout: 30_000 });
  pushTeammateCommits(workspace, ["Teammate work"]);

  await runCommandCenterItem(page, "Fetch");

  await expect(page.getByText("Fetched", { exact: true })).toBeVisible({ timeout: 30_000 });
  await expect(primary).toHaveAccessibleName("Pull", { timeout: 30_000 });
});

test("Changes pushes and pulls a branch whose only remote is not named origin", async ({
  page,
}) => {
  const workspace = await createWorkspaceWithRemote((repoPath) => {
    execFileSync("git", ["remote", "rename", "origin", "doras-mono"], { cwd: repoPath });
    // git pull stops on a branch that is both ahead and behind until it is told how to combine them.
    execFileSync("git", ["config", "pull.rebase", "false"], { cwd: repoPath });
  });
  await openWorkspaceChangesSurface(page, workspace);
  const primary = page.getByTestId("changes-primary-cta");

  await test.step("a branch that is ahead offers Push and the push updates the remote", async () => {
    await expect(primary).toHaveAccessibleName("Commit", { timeout: 30_000 });
    commitAllWithGit(workspace.repoPath, "Local work");
    expect(trackingStatus(workspace)).toBe("## main...doras-mono/main [ahead 1]");
    await expect(primary).toHaveAccessibleName("Push", { timeout: 30_000 });
    await primary.click();
    await expectInSyncWithRemote(workspace);
    expect(remoteBranchSubjects(workspace, "main")).toContain("Local work");
    await expectOnlyFetchLeft(page);
  });
  await test.step("a branch that is behind offers Pull and the pull brings the commits in", async () => {
    pushTeammateCommits(workspace, ["Teammate one", "Teammate two"]);
    fetchRemote(workspace, "doras-mono");
    expect(trackingStatus(workspace)).toBe("## main...doras-mono/main [behind 2]");
    await expect(primary).toHaveAccessibleName("Pull", { timeout: 30_000 });
    await primary.click();
    await expectInSyncWithRemote(workspace);
    expect(localBranchSubjects(workspace)).toEqual(
      expect.arrayContaining(["Local work", "Teammate one", "Teammate two"]),
    );
    await expectOnlyFetchLeft(page);
  });
  await test.step("a branch that is ahead and behind syncs", async () => {
    await writeFile(path.join(workspace.repoPath, "tracked.ts"), "export const tracked = 3;\n");
    commitAllWithGit(workspace.repoPath, "More local work");
    pushTeammateCommits(workspace, ["Teammate three", "Teammate four"]);
    fetchRemote(workspace, "doras-mono");
    expect(trackingStatus(workspace)).toBe("## main...doras-mono/main [ahead 1, behind 2]");
    await expect(primary).toHaveAccessibleName("Pull", { timeout: 30_000 });
    await page.getByTestId("changes-primary-cta-caret").click();
    await page.getByTestId("changes-menu-sync").click();
    await expectInSyncWithRemote(workspace);
    expect(remoteBranchSubjects(workspace, "main")).toEqual(
      expect.arrayContaining(["More local work", "Teammate three", "Teammate four"]),
    );
    await expectOnlyFetchLeft(page);
  });
});

test("worktree base branch selection, failure retry, reload persistence, and compact sheet", async ({
  page,
}) => {
  const workspace = await createWorktreeWithCommittedDiff();
  execFileSync("git", ["branch", "release"], { cwd: workspace.repoPath });
  execFileSync("git", ["update-ref", "refs/remotes/upstream/release", "main"], {
    cwd: workspace.repoPath,
  });
  const head = execFileSync("git", ["rev-parse", "HEAD"], { cwd: workspace.repoPath }).toString();
  await openWorkspaceChangesSurface(page, workspace);
  const tree = page.getByTestId("changes-tree-panel").filter({ visible: true });
  const picker = tree.getByTestId("workspace-base-branch-trigger");

  await test.step("selects local and remote bases and retains selection after reload", async () => {
    await expect(picker).toBeVisible();
    await picker.click();
    await expect(page.getByRole("option", { name: "release", exact: true })).toBeVisible();
    await page.getByRole("option", { name: "release", exact: true }).click();
    await expect(picker).toContainText("release");
    await expect(tree.getByText("No changes to display", { exact: true })).toBeVisible();
    await picker.click();
    await page.getByRole("option", { name: "upstream/release", exact: true }).click();
    await expect(picker).toContainText("upstream/release");
    await expect(tree.getByText("committed-only.ts", { exact: true })).toBeVisible();
    await page.reload();
    await waitForWorkspaceTabsVisible(page);
    await expect(picker).toContainText("upstream/release");
    expect(execFileSync("git", ["rev-parse", "HEAD"], { cwd: workspace.repoPath }).toString()).toBe(
      head,
    );
  });

  await test.step("shows a failed base selection and lets the user retry", async () => {
    await picker.click();
    const option = page.getByRole("option", { name: "release", exact: true });
    await expect(option).toBeVisible();
    execFileSync("git", ["branch", "-D", "release"], { cwd: workspace.repoPath });
    await option.click();
    await expect(page.getByTestId("workspace-base-branch-error")).toContainText(
      "Base branch not found",
    );
    await expect(picker).toContainText("upstream/release");
    execFileSync("git", ["branch", "release"], { cwd: workspace.repoPath });
    await option.click();
    await expect(page.getByTestId("workspace-base-branch-error")).toHaveCount(0);
    await expect(picker).toHaveText("vs release");
    await expect(tree.getByText("No changes to display", { exact: true })).toBeVisible();
  });

  await test.step("lets a compact workspace change its base in a sheet", async () => {
    await openCompactChanges(page, workspace);
    const compactPicker = page
      .getByRole("button", { name: "Change base" })
      .filter({ visible: true });
    await compactPicker.click();
    await expect(page.getByText("Change base", { exact: true })).toBeVisible();
    const upstreamRelease = page.getByRole("button", { name: "upstream/release", exact: true });
    await expect(upstreamRelease).toBeVisible();
    await upstreamRelease.click();
    await expect(compactPicker).toContainText("upstream/release");
  });
});

test("Changes treats a worktree on the default branch as on its base and labels a local pin", async ({
  page,
}) => {
  const workspace = await createWorktreeCheckedOutOnMain();
  await openWorkspaceChangesTree(page, workspace);
  const tree = page.getByTestId("changes-tree-panel").filter({ visible: true });
  const picker = tree.getByTestId("workspace-base-branch-trigger");

  await test.step("a worktree on main compares against origin and offers no feature actions", async () => {
    await expect(picker).toHaveText("vs main");
    await expectNoFeatureActions(page);
  });

  await test.step("pinning local main reads as local next to origin", async () => {
    await chooseBase(page, picker, "main");
    await expect(picker).toHaveText("vs main (local)");
    await expectNoFeatureActions(page);
  });

  await test.step("pinning origin main drops the qualifier again", async () => {
    await chooseBase(page, picker, "origin/main");
    await expect(picker).toHaveText("vs main");
  });
});

test("Changes shows the base as text on a host without the base-branch capability", async ({
  page,
}) => {
  let baseRequests = 0;
  await page.routeWebSocket(daemonWsRoutePattern(), (browser) => {
    const server = browser.connectToServer();
    browser.onMessage((frame) => {
      const envelope = parseWsJsonFrame<{ message?: { type?: string } }>(frame);
      if (envelope?.message?.type === "workspace.base_branch.set.request") baseRequests += 1;
      server.send(frame);
    });
    server.onMessage((frame) => {
      const envelope = parseWsJsonFrame<{
        message?: { payload?: { status?: string; features?: Record<string, unknown> } };
      }>(frame);
      const payload = envelope?.message?.payload;
      if (payload?.status === "server_info" && payload.features) {
        delete payload.features.workspaceBaseBranch;
        browser.send(JSON.stringify(envelope));
        return;
      }
      browser.send(frame);
    });
  });
  const workspace = await createWorktreeWithCommittedDiff();
  await openWorkspaceChangesSurface(page, workspace);
  await expect(page.getByTestId("workspace-base-branch-trigger")).toHaveCount(0);
  expect(baseRequests).toBe(0);
});

test("Changes keeps a manual comparison when checkout dirtiness changes", async ({ page }) => {
  const workspace = await createWorkspaceWithMountedTabDiff();
  await openWorkspaceChanges(page, workspace);

  const tree = page.getByTestId("changes-tree-panel").filter({ visible: true });
  const mode = tree.getByTestId("changes-diff-status-trigger");
  await expect(mode).toContainText("All changes");

  await mode.click();
  await page.getByTestId("changes-diff-mode-committed").click();
  await expect(mode).toContainText("Committed");
  await expect(tree.getByRole("button", { name: "See uncommitted changes" })).toBeVisible();

  execFileSync("git", ["add", "--all"], { cwd: workspace.repoPath });
  execFileSync("git", ["commit", "-m", "Commit working changes"], { cwd: workspace.repoPath });
  await expect(mode).toContainText("Committed");
  await expect(tree.getByRole("button", { name: "See uncommitted changes" })).toHaveCount(0, {
    timeout: 30_000,
  });

  await writeFile(path.join(workspace.repoPath, "new-working-change.txt"), "uncommitted\n");
  await expect(tree.getByRole("button", { name: "See uncommitted changes" })).toBeVisible({
    timeout: 30_000,
  });
  await expect(mode).toContainText("Committed");

  await selectChangesComparison(page, "Uncommitted");
  execFileSync("git", ["add", "--all"], { cwd: workspace.repoPath });
  execFileSync("git", ["commit", "-m", "Commit new working change"], { cwd: workspace.repoPath });
  await expect(tree.getByText("No changes to display", { exact: true })).toBeVisible({
    timeout: 30_000,
  });
  await expect(mode).toContainText("Uncommitted");
  await writeFile(path.join(workspace.repoPath, "another-working-change.txt"), "pending\n");
  await expect(tree.getByText("another-working-change.txt", { exact: true })).toBeVisible({
    timeout: 30_000,
  });
  await expect(mode).toContainText("Uncommitted");
});

test("legacy diff hosts keep All, Committed and Uncommitted comparisons", async ({ page }) => {
  await useLegacyDiffHost(page);
  const workspace = await createWorkspaceWithScrollableComparisons();
  await openWorkspaceChangesSurface(page, workspace);
  await expect(changesTree(page).getByText("committed", { exact: true })).toBeVisible();
  await expect(changesTree(page).getByText("uncommitted", { exact: true })).toBeVisible();
  await selectChangesComparison(page, "Committed");
  await expectWorkingComparisonFiles(page, "committed");
  await selectChangesComparison(page, "Uncommitted");
  await expectWorkingComparisonFiles(page, "uncommitted");
});
async function useLegacyDiffHost(page: Page): Promise<void> {
  await page.routeWebSocket(daemonWsRoutePattern(), (browserSocket) => {
    const serverSocket = browserSocket.connectToServer();
    browserSocket.onMessage((message) => serverSocket.send(message));
    serverSocket.onMessage((message) => {
      const envelope = parseWsJsonFrame<{
        message?: { payload?: { status?: string; features?: Record<string, unknown> } };
      }>(message);
      if (
        envelope?.message?.payload?.status === "server_info" &&
        envelope.message.payload.features
      ) {
        delete envelope.message.payload.features.diffSubscription;
        browserSocket.send(JSON.stringify(envelope));
        return;
      }
      browserSocket.send(message);
    });
  });
}

test("Changes comparison controls the working diff and tree selection focuses its file", async ({
  page,
}) => {
  const workspace = await createWorkspaceWithScrollableComparisons();
  await openWorkspaceChangesSurface(page, workspace);

  await selectChangesComparison(page, "Committed");
  await expectWorkingComparisonFiles(page, "committed");
  await selectChangedFileAndExpectFocused(page, "committed/50-target.ts");

  await selectChangesComparison(page, "Uncommitted");
  await expectWorkingComparisonFiles(page, "uncommitted");
  await selectChangedFileAndExpectFocused(page, "uncommitted/50-target.ts");
});

test("changes file actions open below the right-click without a reserved kebab", async ({
  page,
}) => {
  const workspace = await createWorkspaceWithMountedTabDiff({ includeDeletedFile: true });
  await useUnwrappedDiffLines(page);
  await openWorkspaceChanges(page, workspace);

  const deletedFileName = page.getByTestId("diff-file-1");
  await expect(deletedFileName).toHaveAccessibleName(/zz-deleted\.ts/);
  await deletedFileName.dblclick();
  expect(await page.evaluate(() => window.getSelection()?.toString() ?? "")).toBe("");
  await expect(page.getByTestId(/diff-file-\d+-actions/)).toHaveCount(0);
  await page.getByTestId("diff-file-1-toggle").click({ button: "right" });
  await expect(page.getByText("Copy path")).toBeVisible();
  await page.getByText("Copy path", { exact: true }).click({ button: "right" });
  await expect(page.getByText("Copy path")).toBeVisible();
  await expect(page.getByTestId("diff-file-1-open-file")).toHaveCount(0);
  await page.keyboard.press("Escape");

  const fileRow = page.getByTestId("diff-file-0-toggle");
  const fileRowBounds = await fileRow.boundingBox();
  expect(fileRowBounds).not.toBeNull();
  await fileRow.click({ button: "right", position: { x: 80, y: 10 } });
  await expect(page.getByTestId("diff-file-0-open-file")).toBeVisible();
  const menuBounds = await page.getByTestId("diff-file-0-context-menu").boundingBox();
  expect(menuBounds).not.toBeNull();
  expect(menuBounds!.y).toBeGreaterThan(fileRowBounds!.y + 10);
  await page.getByTestId("diff-file-0-open-file").click();

  await expect(page.getByTestId("workspace-file-pane")).toBeVisible();
  await expect(page.getByTestId("workspace-tab-file_src/use-mounted-tab-set.ts")).toBeVisible();
});

test("changes file actions resolve a file outside the project subfolder", async ({
  page,
  context,
}) => {
  const filePath = "packages/other/outside.ts";
  const workspace = await createWorkspaceWithMountedTabDiff({
    workspaceSubdirectory: "src",
    includeOutsideNestedFile: true,
  });
  await context.grantPermissions(["clipboard-read", "clipboard-write"]);
  await openWorkspaceChanges(page, workspace);
  const header = changedFileToggle(page, filePath);

  await header.click({ button: "right" });
  await test.step("Duplicate creates a copy next to the source", async () => {
    const file = path.parse(filePath);
    const copyPath = path.join(workspace.repoPath, file.dir, `${file.name} copy${file.ext}`);
    await page.getByRole("menuitem", { name: "Duplicate", exact: true }).click();
    await expect
      .poll(() => readFileIfPresent(copyPath), { message: `Expected duplicate at ${copyPath}` })
      .toBe("export const outside = true;\n");
  });

  await expectCopiedMenuTarget(page, header, "Copy relative path", filePath);
  await expectCopiedMenuTarget(page, header, "Copy path", path.join(workspace.repoPath, filePath));
  await expectChangedFileDownload(
    page,
    header,
    path.basename(filePath),
    "export const outside = true;\n",
  );

  await openChangedFile(page, filePath, "outside");

  await addTreeFileToChat(page, path.basename(filePath), path.join(workspace.repoPath, filePath));
});

test("changes folder actions and drag-to-chat resolve without doubling prefix in a subfolder project", async ({
  page,
  context,
}) => {
  const workspace = await createWorkspaceWithMountedTabDiff({
    workspaceSubdirectory: "src",
    includeNestedFolders: true,
  });
  await context.grantPermissions(["clipboard-read", "clipboard-write"]);
  await page.setViewportSize({ width: 1400, height: 900 });
  await page.goto(buildHostWorkspaceRoute(getServerId(), workspace.id));
  await waitForWorkspaceTabsVisible(page);
  await createAgentTabFromMenu(page);
  await openChangesTreePanel(page);

  const tree = changesTree(page);
  const folderToggle = tree.getByTestId("diff-folder-src/zz-folder-toggle");
  await expectCopiedMenuTarget(page, folderToggle, "Copy relative path", "zz-folder");
  await expectCopiedMenuTarget(
    page,
    folderToggle,
    "Copy path",
    path.join(workspace.repoPath, "src/zz-folder"),
  );

  await chooseChangesMenuAction(page, folderToggle, "Duplicate");
  await expect
    .poll(() =>
      readFileIfPresent(path.join(workspace.repoPath, "src/zz-folder copy/nested/changed.ts")),
    )
    .toBe("export const nested = 2;\n");

  const fileDragSource = tree
    .getByTestId(/^diff-tree-file-\d+$/)
    .filter({ hasText: "use-mounted-tab-set.ts" })
    .getByTestId(/^diff-tree-file-\d+-header-content$/)
    .first();
  await dragWorkspaceFileToComposer(page, fileDragSource, {
    expectedPreview: "use-mounted-tab-set.ts",
  });
  const attachment = page.getByTestId("composer-workspace-file-attachment-pill");
  await expect(attachment).toContainText("use-mounted-tab-set.ts");
  await expect(attachment).not.toContainText("src/use-mounted-tab-set.ts");
});

test("Changes and Files reuse a retained file tab in a subfolder project", async ({ page }) => {
  const workspace = await createWorkspaceWithMountedTabDiff({ workspaceSubdirectory: "src" });
  await openWorkspaceChanges(page, workspace);
  await openChangedFile(page, "src/use-mounted-tab-set.ts");
  await editAndSaveChangedFile(page, workspace);
  await openChangesPanel(page);
  await openFileExplorer(page);
  await openFileFromExplorer(page, "use-mounted-tab-set.ts");

  await expect(page.getByTestId(/^workspace-tab-file_/).filter({ visible: true })).toHaveCount(1);
  await expect(page.getByTestId("workspace-tab-file_use-mounted-tab-set.ts")).toHaveAttribute(
    "aria-selected",
    "true",
  );
  await expect(visibleFileEditor(page)).toContainText("// retained file tab");
});

test("Changes and Files reuse one file tab when a repository root is opened through a symlink", async ({
  page,
  context,
}) => {
  const workspace = await createWorkspaceWithMountedTabDiff({ openViaSymlink: true });
  await context.grantPermissions(["clipboard-read", "clipboard-write"]);
  await navigateToWorkspaceChanges(page, workspace);

  await openFileExplorer(page);
  await openFileFromExplorer(page, "src");
  await openFileFromExplorer(page, "use-mounted-tab-set.ts");
  await expect(visibleFileEditor(page)).toContainText("interface DeriveRenderMountedTabIdsInput");

  await openChangesPanel(page);
  const header = changedFileToggle(page, "src/use-mounted-tab-set.ts");
  await expectCopiedMenuTarget(page, header, "Copy relative path", "src/use-mounted-tab-set.ts");
  await expectCopiedMenuTarget(
    page,
    header,
    "Copy path",
    path.join(workspace.repoPath, "src/use-mounted-tab-set.ts"),
  );
  await openChangedFile(page, "src/use-mounted-tab-set.ts");

  await expect(page.getByTestId(/^workspace-tab-file_/).filter({ visible: true })).toHaveCount(1);
  await expect(page.getByTestId("workspace-tab-file_src/use-mounted-tab-set.ts")).toHaveAttribute(
    "aria-selected",
    "true",
  );

  await addTreeFileToChat(page, "use-mounted-tab-set.ts", "src/use-mounted-tab-set.ts");
});

function changedFileToggle(page: Page, filePath: string): Locator {
  const panel = page.getByTestId("working-diff-panel").filter({ visible: true });
  return diffHeaderForPath(panel, filePath).getByTestId(/^diff-file-\d+-toggle$/);
}

async function chooseChangesMenuAction(
  page: Page,
  target: Locator,
  actionName: string,
): Promise<void> {
  await target.click({ button: "right" });
  await page.getByRole("menuitem", { name: actionName, exact: true }).click();
}

async function expectCopiedMenuTarget(
  page: Page,
  target: Locator,
  actionName: string,
  expectedText: string,
): Promise<void> {
  await chooseChangesMenuAction(page, target, actionName);
  await expectClipboardText(page, expectedText);
}

async function expectChangedFileDownload(
  page: Page,
  target: Locator,
  fileName: string,
  expectedContent: string,
): Promise<void> {
  await target.click({ button: "right" });
  const downloaded = page.waitForEvent("download");
  await page.getByRole("menuitem", { name: "Download", exact: true }).click();
  const download = await downloaded;
  expect(download.suggestedFilename()).toBe(fileName);
  expect(await readFile((await download.path())!, "utf8")).toBe(expectedContent);
}

async function addTreeFileToChat(
  page: Page,
  fileName: string,
  expectedTarget: string,
): Promise<void> {
  await createAgentTabFromMenu(page);
  await expectOneVisibleComposer(page);
  await openChangesTreePanel(page);
  const treeHeader = changesTree(page)
    .getByTestId(/^diff-tree-file-\d+$/)
    .filter({ hasText: fileName })
    .getByTestId(/^diff-tree-file-\d+-toggle$/)
    .first();
  await chooseChangesMenuAction(page, treeHeader, "Add to chat");
  const attachment = page.getByTestId("composer-workspace-file-attachment-pill");
  await expect(attachment).toContainText(fileName);
  await attachment.click();
  await expect(page.getByTestId("attachment-list")).toContainText(expectedTarget);
  await page.keyboard.press("Escape");
}

async function openChangedFile(
  page: Page,
  filePath: string,
  expectedText = "interface DeriveRenderMountedTabIdsInput",
): Promise<void> {
  await chooseChangesMenuAction(page, changedFileToggle(page, filePath), "Open file");
  await expect(visibleFileEditor(page)).toContainText(expectedText);
}

function visibleFileEditor(page: Page): Locator {
  return page.getByTestId("workspace-file-pane").filter({ visible: true }).locator(".cm-content");
}

async function editAndSaveChangedFile(page: Page, workspace: DirtyWorkspace): Promise<void> {
  const content = `${AFTER}\n// retained file tab\n`;
  await visibleFileEditor(page).fill(content);
  await expect(visibleFileEditor(page)).toContainText("// retained file tab");
  await expect
    .poll(() => readFile(path.join(workspace.repoPath, "src/use-mounted-tab-set.ts"), "utf8"))
    .toBe(content);
}

test("canvas file headers select without toggling for context menu and long press", async ({
  page,
}) => {
  const workspace = await createWorkspaceWithMountedTabDiff({ includeDeletedFile: true });
  await useUnwrappedDiffLines(page);
  await openWorkspaceChanges(page, workspace);

  const firstFile = page.getByTestId("diff-file-0-toggle");
  const deletedFile = page.getByTestId("diff-file-1-toggle");
  await deletedFile.click({ button: "right" });
  await expect(deletedFile).toHaveAttribute("aria-selected", "true");
  await expect(deletedFile).toHaveAttribute("aria-expanded", "true");
  await expect(page.getByText("Copy path")).toBeVisible();
  await page.keyboard.press("Escape");

  await longPressFileHeader(page, firstFile);
  await expect(firstFile).toHaveAttribute("aria-selected", "true");
  await expect(deletedFile).toHaveAttribute("aria-selected", "false");
  await expect(firstFile).toHaveAttribute("aria-expanded", "true");
});

test("changes context menus duplicate files and folders", async ({ page }) => {
  const workspace = await createWorkspaceWithMountedTabDiff();
  await useUnwrappedDiffLines(page);
  await openWorkspaceChanges(page, workspace);

  await page.getByTestId("diff-file-0-toggle").click({ button: "right" });
  await page.getByTestId("diff-file-0-duplicate").click();
  await expect
    .poll(() => readFileIfPresent(path.join(workspace.repoPath, "src/use-mounted-tab-set copy.ts")))
    .toBe(AFTER);

  await changesTree(page).getByTestId("diff-folder-src-toggle").click({ button: "right" });
  await page.getByTestId("diff-folder-src-duplicate").click();
  await expect
    .poll(() => readFileIfPresent(path.join(workspace.repoPath, "src copy/use-mounted-tab-set.ts")))
    .toBe(AFTER);
});

test("changes tree shows file statuses for modified, deleted, and new files", async ({ page }) => {
  const workspace = await createWorkspaceWithMountedTabDiff({
    includeDeletedFile: true,
    includeUntrackedFile: true,
  });
  await useUnwrappedDiffLines(page);
  await openWorkspaceChanges(page, workspace);
  const tree = changesTree(page);
  const modifiedRow = tree.getByTestId("diff-tree-file-0");
  const deletedRow = tree.getByTestId("diff-tree-file-1");
  const addedRow = tree.getByTestId("diff-tree-file-2");
  await expect(modifiedRow.getByRole("img", { name: "Modified" })).toBeVisible();
  await expect(deletedRow.getByRole("img", { name: "Deleted" })).toBeVisible();
  await expect(addedRow.getByRole("img", { name: "New" })).toBeVisible();
});

test("the scrolling diff lists files in changes tree order", async ({ page }) => {
  const workspace = await createWorkspaceWithMountedTabDiff({
    includeNestedFolders: true,
    includeRootFileSortingFirst: true,
  });
  await useUnwrappedDiffLines(page);
  await openWorkspaceChanges(page, workspace);

  const tree = changesTree(page);
  const treeNames = tree.locator('[data-testid^="diff-tree-file-"][data-testid$="-name"]');
  const panel = page.getByTestId("working-diff-panel").filter({ visible: true });
  const diffHeaders = panel.getByTestId(/^diff-file-\d+$/);

  // Directories sort before files at every level, so the root note lands last
  // even though "a-root-note.txt" compares below "src/..." as a whole string.
  const expected = ["changed.ts", "root.ts", "use-mounted-tab-set.ts", "a-root-note.txt"];

  // Equal counts also prove no folder is collapsed: flattenDiffTree drops the
  // descendants of a collapsed folder, which would make the tree a subsequence
  // of the diff rather than a match, and mask a real ordering difference.
  await expect(treeNames).toHaveCount(expected.length);
  await expect(diffHeaders).toHaveCount(expected.length);
  await expect(treeNames).toHaveText(expected);
  const expectedHeaderNames = [
    "src/zz-folder/nested/changed.ts, +1, -1",
    "src/zz-folder/root.ts, +1, -1",
    "src/use-mounted-tab-set.ts, +37, -1",
    "a-root-note.txt, +1, -0",
  ];
  for (const [index, accessibleName] of expectedHeaderNames.entries()) {
    await expect(diffHeaders.nth(index)).toHaveAccessibleName(accessibleName);
  }
});

test("changes context menu recursively collapses descendant folders", async ({ page }) => {
  const workspace = await createWorkspaceWithMountedTabDiff({ includeNestedFolders: true });
  await useUnwrappedDiffLines(page);
  await openWorkspaceChanges(page, workspace);

  const tree = changesTree(page);
  await expect(tree.getByTestId("diff-folder-src/zz-folder")).toBeVisible();
  await expect(tree.getByTestId("diff-folder-src/zz-folder/nested")).toBeVisible();

  await tree.getByTestId("diff-folder-src-toggle").click({ button: "right" });
  await page.getByTestId("diff-folder-src-collapse-folder").click();
  await expect(tree.getByTestId("diff-folder-src/zz-folder")).toHaveCount(0);

  await tree.getByTestId("diff-folder-src-toggle").click();
  await expect(tree.getByTestId("diff-folder-src/zz-folder")).toBeVisible();
  await expect(tree.getByText("root.ts", { exact: true })).toHaveCount(0);

  await tree.getByTestId("diff-folder-src/zz-folder-toggle").click();
  await expect(tree.getByText("root.ts", { exact: true })).toBeVisible();
  await expect(tree.getByTestId("diff-folder-src/zz-folder/nested")).toBeVisible();
  await expect(tree.getByText("changed.ts", { exact: true })).toHaveCount(0);

  await tree.getByTestId("diff-folder-src/zz-folder/nested-toggle").click();
  await expect(tree.getByText("changed.ts", { exact: true })).toBeVisible();
});

test("changes context menus expose folder revert and restore a file after confirmation", async ({
  page,
}) => {
  const workspace = await createWorkspaceWithMountedTabDiff();
  await useUnwrappedDiffLines(page);
  await openWorkspaceChanges(page, workspace);
  await selectChangesComparison(page, "Uncommitted");

  const tree = changesTree(page);
  await tree.getByTestId("diff-folder-src-toggle").click({ button: "right" });
  const folderRevert = page.getByTestId("diff-folder-src-revert");
  await expect(folderRevert).toBeVisible();
  await page.keyboard.press("Escape");

  await tree.getByTestId("diff-tree-file-0-toggle").click({ button: "right" });
  const cancelledConfirmation = new Promise<string>((resolve) => {
    page.once("dialog", async (dialog) => {
      const message = dialog.message();
      await dialog.dismiss();
      resolve(message);
    });
  });
  await page.getByTestId("diff-tree-file-0-revert").click();
  expect(await cancelledConfirmation).toContain("src/use-mounted-tab-set.ts");
  await expect(tree.getByTestId("diff-tree-file-0")).toBeVisible();
  await expect
    .poll(() => readFile(path.join(workspace.repoPath, "src/use-mounted-tab-set.ts"), "utf8"))
    .toBe(AFTER);

  await tree.getByTestId("diff-tree-file-0-toggle").click({ button: "right" });
  const confirmation = new Promise<string>((resolve) => {
    page.once("dialog", async (dialog) => {
      const message = dialog.message();
      await dialog.accept();
      resolve(message);
    });
  });
  await page.getByTestId("diff-tree-file-0-revert").click();
  expect(await confirmation).toContain("src/use-mounted-tab-set.ts");

  await expect(tree.getByTestId("diff-tree-file-0")).toHaveCount(0, { timeout: 30_000 });
  await expect
    .poll(() => readFile(path.join(workspace.repoPath, "src/use-mounted-tab-set.ts"), "utf8"))
    .toBe(BEFORE);
});

test("discarding a staged rename restores its source path", async ({ page }) => {
  const workspace = await createWorkspaceWithMountedTabDiff({ includeRenamedFile: true });
  await useUnwrappedDiffLines(page);
  await openWorkspaceChanges(page, workspace);
  await selectChangesComparison(page, "Uncommitted");

  const panel = page.getByTestId("working-diff-panel").filter({ visible: true });
  const renamedHeader = diffHeaderForPath(panel, "src/zz-renamed.ts");
  await expect(renamedHeader).toHaveAccessibleName("src/zz-renamed.ts, +0, -0");
  const renamedToggle = renamedHeader.getByTestId(/^diff-file-\d+-toggle$/);
  const toggleTestId = await renamedToggle.getAttribute("data-testid");
  expect(toggleTestId).not.toBeNull();
  const rowTestId = toggleTestId!.slice(0, -"-toggle".length);
  await renamedToggle.click({ button: "right" });
  const confirmation = new Promise<void>((resolve) => {
    page.once("dialog", async (dialog) => {
      await dialog.accept();
      resolve();
    });
  });
  await page.getByTestId(`${rowTestId}-revert`).click();
  await confirmation;

  await expect(page.getByText("zz-renamed.ts", { exact: true })).toHaveCount(0, {
    timeout: 30_000,
  });
  await expect
    .poll(() => readFile(path.join(workspace.repoPath, "src/rename-source.ts"), "utf8"))
    .toBe("export const renamed = true;\n");
});

test("discarding an untracked file removes it from the working tree", async ({ page }) => {
  const workspace = await createWorkspaceWithMountedTabDiff({ includeUntrackedFile: true });
  await useUnwrappedDiffLines(page);
  await openWorkspaceChanges(page, workspace);
  await selectChangesComparison(page, "Uncommitted");

  const panel = page.getByTestId("working-diff-panel").filter({ visible: true });
  const untrackedHeader = diffHeaderForPath(panel, "zz-untracked.txt");
  await expect(untrackedHeader).toHaveAccessibleName("zz-untracked.txt, +1, -0");
  const untrackedToggle = untrackedHeader.getByTestId(/^diff-file-\d+-toggle$/);
  const toggleTestId = await untrackedToggle.getAttribute("data-testid");
  expect(toggleTestId).not.toBeNull();
  const rowTestId = toggleTestId!.slice(0, -"-toggle".length);
  await untrackedToggle.click({ button: "right" });
  const confirmation = new Promise<void>((resolve) => {
    page.once("dialog", async (dialog) => {
      await dialog.accept();
      resolve();
    });
  });
  await page.getByTestId(`${rowTestId}-revert`).click();
  await confirmation;

  await expect(page.getByText("zz-untracked.txt", { exact: true })).toHaveCount(0, {
    timeout: 30_000,
  });
  await expect(
    readFile(path.join(workspace.repoPath, "zz-untracked.txt"), "utf8"),
  ).rejects.toThrow();
});

test("shows a revert error returned by the daemon", async ({ page }) => {
  const workspace = await createWorkspaceWithMountedTabDiff();
  await failNextDiscardRequest(page);
  await useUnwrappedDiffLines(page);
  await openWorkspaceChanges(page, workspace);
  await selectChangesComparison(page, "Uncommitted");

  await page.getByTestId("diff-file-0-toggle").click({ button: "right" });
  const confirmation = new Promise<void>((resolve) => {
    page.once("dialog", async (dialog) => {
      await dialog.accept();
      resolve();
    });
  });
  await page.getByTestId("diff-file-0-revert").click();
  await confirmation;

  await expect(page.getByText("Injected revert failure", { exact: true })).toBeVisible({
    timeout: 30_000,
  });
  await expect(page.getByTestId("diff-file-0")).toBeVisible();
  await expect
    .poll(() => readFile(path.join(workspace.repoPath, "src/use-mounted-tab-set.ts"), "utf8"))
    .toBe(AFTER);
});

test("Changes keeps review navigation and controls inside its workspace tab", async ({ page }) => {
  const workspace = await createWorkspaceWithMountedTabDiff({ includeDeletedFile: true });
  await useUnwrappedDiffLines(page);
  await openWorkspaceChanges(page, workspace);

  const visiblePanel = page.getByTestId("working-diff-panel").filter({ visible: true });
  await expect(visiblePanel).toBeVisible();
  await expect(visiblePanel.getByTestId("changes-repository-header")).toHaveCount(0);
  await expect(visiblePanel.getByTestId("changes-branch-switcher")).toHaveCount(0);
  await expect(visiblePanel.getByTestId("changes-diff-status-trigger")).toHaveCount(0);
  await expect(visiblePanel.getByTestId("changes-selected-diff-stat")).toHaveCount(0);
  await expect(visiblePanel.getByTestId("changes-header")).toHaveCount(1);
  await expect(diffHeaderForPath(visiblePanel, "src/use-mounted-tab-set.ts")).toHaveAccessibleName(
    "src/use-mounted-tab-set.ts, +37, -1",
  );
  await expect(diffHeaderForPath(visiblePanel, "src/zz-deleted.ts")).toHaveAccessibleName(
    "src/zz-deleted.ts, +0, -1",
  );
  await expect(visiblePanel.getByTestId("changes-primary-cta")).toHaveCount(0);
  await expect(page.getByTestId("changes-primary-cta")).toHaveCount(1);
  await expect(page.getByTestId("changes-primary-cta")).toContainText("Commit");
  await expect(visiblePanel.getByTestId("diff-file-0-body")).toBeVisible();
  await visiblePanel.getByTestId("diff-file-0-toggle").click();
  await expect(visiblePanel.getByTestId("diff-file-0-body")).not.toBeVisible();

  await expect(visiblePanel.getByRole("button", { name: "Diff options" })).toHaveCount(0);
  await expect(page.getByTestId("changes-open-tab")).toHaveCount(0);
  const collapseFiles = visiblePanel.getByTestId("changes-toggle-collapse-all");
  await expect(collapseFiles).toHaveAttribute("aria-label", "Collapse all files");
  await collapseFiles.click();
  await expect(collapseFiles).toHaveAttribute("aria-label", "Expand all files");
  await collapseFiles.click();
  await expect(visiblePanel.getByTestId("diff-file-0-body")).toBeVisible();

  const layout = visiblePanel.getByTestId("changes-toggle-layout");
  await expect(layout).toHaveAttribute("aria-label", "Switch to side-by-side diff");
  await layout.click();
  await expect(layout).toHaveAttribute("aria-label", "Switch to unified diff");

  const whitespace = visiblePanel.getByTestId("changes-toggle-whitespace");
  await expect(whitespace).toHaveAttribute("aria-label", "Hide whitespace");
  const wrapLines = visiblePanel.getByTestId("changes-toggle-wrap-lines");
  await expect(wrapLines).toHaveAttribute("aria-label", "Wrap long lines");
  await expect(visiblePanel.getByTestId("changes-refresh")).toHaveAttribute(
    "aria-label",
    "Refresh",
  );
  await wrapLines.click();
  await expect(wrapLines).toHaveAttribute("aria-label", "Scroll long lines");
  await expect(page.getByTestId(/^workspace-working-diff-close-/)).toHaveCount(1);

  await writeFile(path.join(workspace.repoPath, "src/use-mounted-tab-set.ts"), BEFORE);
  await expect(
    visiblePanel.locator('[data-diff-header-path="src/use-mounted-tab-set.ts"]'),
  ).toHaveCount(0, { timeout: 30_000 });
  await expect(visiblePanel.locator('[data-diff-header-path="src/zz-deleted.ts"]')).toBeVisible();
  await writeFile(path.join(workspace.repoPath, "src/use-mounted-tab-set.ts"), AFTER);
  await expect(diffHeaderForPath(visiblePanel, "src/use-mounted-tab-set.ts")).toHaveAccessibleName(
    "src/use-mounted-tab-set.ts, +37, -1",
    { timeout: 30_000 },
  );
  await expect(diffHeaderForPath(visiblePanel, "src/zz-deleted.ts")).toHaveAccessibleName(
    "src/zz-deleted.ts, +0, -1",
  );
});

test("compact Changes offers the next Git action, every other one, and the diff's options", async ({
  page,
}) => {
  const workspace = await createWorkspaceWithMountedTabDiff();
  await useUnwrappedDiffLines(page);
  const explorer = await openCompactChanges(page, workspace);

  await test.step("the menu lists the next action once, in its usual place", async () => {
    await expect(explorer.getByRole("button", { name: "Commit", exact: true })).toBeVisible();
    await explorer.getByTestId("changes-primary-cta-caret").click();
    const menu = page.getByTestId("changes-primary-cta-menu");
    await expect(menu.getByRole("menuitem", { name: "Commit", exact: true })).toHaveCount(1);
    await expect(menu.getByRole("menuitem").first()).toContainText("Fetch");
    await page.keyboard.press("Escape");
  });

  await test.step("the view menu holds the diff's options", async () => {
    const view = explorer.getByRole("button", { name: "Diff mode", exact: true });
    await view.click();
    await page.getByRole("menuitem", { name: "Wrap long lines" }).click();
    await view.click();
    await expect(page.getByRole("menuitem", { name: "Scroll long lines" })).toBeVisible();
  });
});

test("compact Explorer renders inline hunks with a saved tree-only desktop preference", async ({
  page,
}) => {
  const workspace = await createWorkspaceWithMountedTabDiff();
  await page.addInitScript(
    ({ key }) => {
      localStorage.setItem(key, JSON.stringify({ inlineDiff: false, layout: "split" }));
    },
    { key: CHANGES_PREFERENCES_KEY },
  );
  const explorer = await openCompactChanges(page, workspace);
  await explorer.getByRole("button", { name: "Diff mode", exact: true }).click();
  await page.getByRole("menuitem", { name: "Uncommitted", exact: true }).click();
  await expect(explorer.getByTestId("git-diff-canvas")).toBeVisible();
  await expect(explorer.getByTestId("diff-file-0-toggle")).toBeVisible();
  await explorer.getByTestId("diff-file-0-toggle").click({ button: "right" });
  page.once("dialog", (dialog) => dialog.accept());
  await page.getByTestId("diff-file-0-revert").click();
  await expect
    .poll(() => readFile(path.join(workspace.repoPath, "src/use-mounted-tab-set.ts"), "utf8"))
    .toBe(BEFORE);
});

test("compact Changes jumps to a file from the changed-files sheet", async ({ page }) => {
  const workspace = await createWorkspaceWithMountedTabDiff({ includeNestedFolders: true });
  await useUnwrappedDiffLines(page);
  const explorer = await openCompactChanges(page, workspace);

  await openChangedFilesOverview(page);
  await test.step("reopening the overview expands folders again", async () => {
    await expectOverviewReopensExpanded(page, "zz-folder", "changed.ts");
  });
  await test.step("jumping to a nested file closes the overview and scrolls to its diff", async () => {
    await jumpToOverviewFile(page, explorer, "src/zz-folder/nested/changed.ts");
  });
});

test("changes diff waits for configured fonts before rendering and preserves updated font settings", async ({
  page,
}) => {
  const workspace = await createWorkspaceWithMountedTabDiff();
  await useCodeFont(page, 12);
  await useUnwrappedDiffLines(page);
  await holdBrowserFontLoads(page);
  await navigateToWorkspaceChanges(page, workspace);

  await test.step("defers rendering diff body until configured fonts finish loading", async () => {
    await expect(page.getByTestId("git-diff-canvas")).toBeVisible();
    await expect(page.getByTestId("diff-file-0-body")).toHaveCount(0);
    await releaseBrowserFontLoads(page);
    await expectExpandedMountedTabDiff(page);
  });

  await changeCodeTypographyFromSettings(page, {
    fontSize: 18,
    fontFamily: "Courier New, Courier, monospace",
  });
  await returnToWorkspaceChanges(page);
  await expectStoredCodeFontSize(page, 18);
  await scrollToLowerUnwrappedDiffRows(page);
  await expectExpandedMountedTabDiff(page);
});

test("creates, cancels, edits, and deletes a review while keeping Changes focused", async ({
  page,
}) => {
  const workspace = await createWorkspaceWithMountedTabDiff();
  await useUnwrappedDiffLines(page);
  await openWorkspaceChanges(page, workspace);
  const changesTab = page.getByTestId("workspace-tab-working_diff").filter({ visible: true });

  await test.step("start a focused review with the browser text menu", async () => {
    await startReviewOnFirstChangedLine(page);
    await expect(page.getByTestId("inline-review-editor-input")).toBeFocused();
    await expect(changesTab).toHaveAttribute("aria-selected", "true");
    await page.getByTestId("inline-review-editor-input").click({ button: "right" });
    await expect(page.getByTestId("diff-source-context-menu")).toHaveCount(0);
    await cancelInlineReview(page);
  });
  await test.step("save, edit, and delete the review", async () => {
    await startReviewOnFirstChangedLine(page);
    await saveInlineReview(page, "Please keep this branch explicit");
    await editInlineReview(page, "Please keep this branch named explicitly");
    await deleteInlineReview(page);
  });
});

test("split canvas creates, saves, and cancels a review on the changed side", async ({ page }) => {
  const workspace = await createWorkspaceWithMountedTabDiff();
  await configureDiffPresentation(page, { layout: "split", wrapLines: false });
  await openWorkspaceChanges(page, workspace);
  await setOpenChangesPresentation(page, { layout: "split", wrapLines: false });
  await startReviewOnFirstChangedLine(page, "right");
  await expect(page.getByTestId("inline-review-editor")).toBeVisible();
  await cancelInlineReview(page);
});

test("review affordance reveals on row hover and clears on scroll", async ({ page }) => {
  const workspace = await createWorkspaceWithMountedTabDiff();
  await useUnwrappedDiffLines(page);
  await openWorkspaceChanges(page, workspace);

  const { bounds, rowY } = await firstChangedLineGeometry(page);
  await page.mouse.move(bounds.x + bounds.width - 32, rowY);

  const affordance = page.getByRole("button", { name: "Add review comment" });
  await expect(affordance).toBeVisible();

  await page.getByTestId("git-diff-scroll").evaluate((element) => {
    element.scrollTop += 80;
    element.dispatchEvent(new Event("scroll", { bubbles: false }));
  });
  await expect(affordance).toHaveCount(0);
});

test("a pinned file header hides the review affordance of the line it covers", async ({ page }) => {
  const lines = Array.from({ length: 120 }, (_, index) => `export const line${index} = ${index};`);
  const workspace = await createWorkspaceWithExactSelectionDiff(lines.join("\n"));
  await useUnwrappedDiffLines(page);
  await openSelectionWorkspaceChanges(page, workspace);

  const scroller = page.getByTestId("git-diff-scroll");
  // Hover only after the browser has delivered the scroll event: a late one hides the affordance.
  await scroller.evaluate(async (element) => {
    if (element.scrollTop === 240) return;
    const scrolled = new Promise((resolve) => {
      element.addEventListener("scroll", resolve, { once: true });
    });
    element.scrollTop = 240;
    await scrolled;
  });
  const header = page.locator('[data-diff-header-path="src/selection.ts"]');
  const headerBounds = await header.boundingBox();
  if (!headerBounds) throw new Error("Pinned diff header has no bounds");
  const x = headerBounds.x + headerBounds.width - 32;
  const affordance = page.getByRole("button", { name: "Add review comment" });

  await page.mouse.move(x, headerBounds.y + headerBounds.height + 20);
  await expect(affordance).toBeVisible();
  await page.mouse.move(x, headerBounds.y + headerBounds.height / 2);
  await expect(affordance).toHaveCount(0);
  await page.mouse.move(x, headerBounds.y + headerBounds.height + 20);
  await expect(affordance).toBeVisible();
});

test("canvas diff uses the overlay scrollbar and its thumb controls vertical scrolling", async ({
  page,
}) => {
  const lines = Array.from({ length: 240 }, (_, index) => `export const line${index} = ${index};`);
  const workspace = await createWorkspaceWithExactSelectionDiff(lines.join("\n"));
  await openSelectionWorkspaceChanges(page, workspace);

  const root = page.getByTestId("git-diff-canvas-root");
  const scroller = page.getByTestId("git-diff-scroll");
  const grab = root.getByTestId("workspace-overlay-scrollbar-grab");
  await expect(grab).toBeVisible();

  const bounds = await grab.boundingBox();
  if (!bounds) throw new Error("Diff overlay scrollbar thumb has no bounds");
  await page.mouse.move(bounds.x + bounds.width / 2, bounds.y + bounds.height / 2);
  await page.mouse.down();
  await page.mouse.move(bounds.x + bounds.width / 2, bounds.y + bounds.height / 2 + 180);
  await page.mouse.up();

  await expect.poll(() => scroller.evaluate((element) => element.scrollTop)).toBeGreaterThan(0);
});

test("canvas headers keep a many-file diff bounded while scrolling end to end", async ({
  page,
}) => {
  test.setTimeout(300_000);
  const workspace = await createWorkspaceWithManyTinyDiffs(2_000);
  await useUnwrappedDiffLines(page);
  await openWorkspaceChangesSurface(page, workspace, 90_000);

  // Measure document bounds after delivery, independently of the cold Git read.
  await expectWorkingDiffLoaded(page, 240_000);
  const root = page.getByTestId("git-diff-canvas-root");
  const scroller = page.getByTestId("git-diff-scroll");
  await expect(root.locator('[data-testid^="git-diff-sticky-header-"]')).toHaveCount(2);
  await expect.poll(() => root.locator('[data-diff-header="true"]').count()).toBeLessThan(120);

  await scrollDiffToEnd(scroller);

  await expect(page.getByTestId("diff-file-1999")).toBeVisible();
  await expect.poll(() => root.locator('[data-diff-header="true"]').count()).toBeLessThan(120);
  await expect(root.locator('[data-testid^="git-diff-sticky-header-"]')).toHaveCount(2);
});

test("selects, preserves, copies, and dismisses diff text without opening a review", async ({
  page,
}) => {
  await openCopyableSelectionDiff(page, "ABCDEFGHIJ");
  await dragExactAddedText(page, { startOffset: 2, endOffset: 8 });

  await test.step("copy the selected characters with the keyboard", async () => {
    await copyDiffSelectionWithKeyboard(page);
    await expectClipboardText(page, "CDEFGH");
    await expect(page.getByTestId("inline-review-editor")).toHaveCount(0);
  });
  await test.step("copy the preserved selection after resizing", async () => {
    await resizeDiffViewportHeight(page, 960);
    await copyFromChangedLineMenu(page, "Copy");
    await expectClipboardText(page, "CDEFGH");
  });
  await test.step("copy the complete source line", async () => {
    await copyFromChangedLineMenu(page, "Copy line");
    await expectClipboardText(page, "ABCDEFGHIJ");
  });
  await test.step("dismiss a new selection without starting a review", async () => {
    await dragExactAddedText(page, { startOffset: 2, endOffset: 8 });
    await clickFirstChangedLine(page);
    await expect(page.getByTestId("inline-review-editor")).toHaveCount(0);
    await rightClickFirstChangedLine(page);
    await expect(page.getByTestId("diff-source-copy-selection")).toBeDisabled();
    await page.keyboard.press("Escape");
    await clickFirstChangedLine(page);
    await expect(page.getByTestId("inline-review-editor")).toHaveCount(0);
  });
});

test("canvas diff clears a selection when collapsing an earlier file", async ({ page }) => {
  const workspace = await createWorkspaceWithTwoSelectionDiffs();
  await useUnwrappedDiffLines(page);
  await openWorkspaceChanges(page, workspace);

  await dragExactAddedText(page, { startOffset: 2, endOffset: 8 }, 1);
  await page.getByTestId("diff-file-0-toggle").click();
  await rightClickFirstChangedLine(page, 1);
  await expect(page.getByTestId("diff-source-copy-selection")).toBeDisabled();
});

test("canvas diff copies character, word, and line selections in unified view", async ({
  context,
  page,
}) => {
  const lines = ["alpha bravo charlie", "delta echo foxtrot", "golf hotel"];
  const workspace = await createWorkspaceWithExactSelectionDiff(lines.join("\n"));
  await context.grantPermissions(["clipboard-read", "clipboard-write"]);
  await useUnwrappedDiffLines(page);
  await openSelectionWorkspaceChanges(page, workspace);

  await test.step("replaces a selection with forward and backward drags", async () => {
    for (const [start, end, expectedText] of [
      [{ line: 0, offset: 2 }, { line: 1, offset: 3 }, "pha bravo charlie\ndel"],
      [{ line: 1, offset: 5 }, { line: 0, offset: 6 }, "bravo charlie\ndelta"],
    ] as const) {
      await dragAddedTextRange(page, { lines, start, end });
      await copyDiffSelectionWithKeyboard(page);
      await expectClipboardText(page, expectedText);
    }
  });

  await test.step("double-click selects the clicked word and replaces an existing selection", async () => {
    await dragAddedTextRange(page, {
      lines,
      start: { line: 0, offset: 0 },
      end: { line: 0, offset: 4 },
    });
    await dragAddedTextRange(page, {
      lines,
      clickCount: 2,
      start: { line: 0, offset: 8 },
      end: { line: 0, offset: 8 },
    });
    await copyDiffSelectionWithKeyboard(page);
    await expectClipboardText(page, "bravo");
  });

  await test.step("double-click drag extends word by word in both directions and across lines", async () => {
    for (const [start, end, expectedText] of [
      [{ line: 0, offset: 8 }, { line: 0, offset: 14 }, "bravo charlie"],
      [{ line: 0, offset: 14 }, { line: 0, offset: 2 }, "alpha bravo charlie"],
      [{ line: 0, offset: 8 }, { line: 1, offset: 8 }, "bravo charlie\ndelta echo"],
      [{ line: 1, offset: 8 }, { line: 0, offset: 2 }, "alpha bravo charlie\ndelta echo"],
    ] as const) {
      await dragAddedTextRange(page, { lines, clickCount: 2, start, end });
      await copyDiffSelectionWithKeyboard(page);
      await expectClipboardText(page, expectedText);
    }
  });

  await test.step("triple-click selects a whole source line and extends across lines in both directions", async () => {
    await dragAddedTextRange(page, {
      lines,
      start: { line: 0, offset: 0 },
      end: { line: 0, offset: 3 },
    });
    await dragAddedTextRange(page, {
      lines,
      clickCount: 3,
      start: { line: 0, offset: 8 },
      end: { line: 0, offset: 8 },
    });
    await copyDiffSelectionWithKeyboard(page);
    await expectClipboardText(page, "alpha bravo charlie");

    for (const [start, end] of [
      [
        { line: 0, offset: 2 },
        { line: 2, offset: 3 },
      ],
      [
        { line: 2, offset: 3 },
        { line: 0, offset: 1 },
      ],
    ] as const) {
      await dragAddedTextRange(page, { lines, clickCount: 3, start, end });
      await copyDiffSelectionWithKeyboard(page);
      await expectClipboardText(page, lines.join("\n"));
    }
  });
});

test("canvas diff double-click selects the grapheme under the pointer, not the nearest caret", async ({
  context,
  page,
}) => {
  const content = "call(foo bar)";
  const workspace = await createWorkspaceWithExactSelectionDiff(content);
  await context.grantPermissions(["clipboard-read", "clipboard-write"]);
  await useUnwrappedDiffLines(page);
  await openSelectionWorkspaceChanges(page, workspace);

  await dragAddedTextRange(page, {
    lines: [content],
    clickCount: 2,
    fraction: 0.75,
    start: { line: 0, offset: 3 },
    end: { line: 0, offset: 3 },
  });
  await copyDiffSelectionWithKeyboard(page);
  await expectClipboardText(page, "call");

  await dragAddedTextRange(page, {
    lines: [content],
    clickCount: 2,
    fraction: 0.1,
    start: { line: 0, offset: 4 },
    end: { line: 0, offset: 4 },
  });
  await copyDiffSelectionWithKeyboard(page);
  await expectClipboardText(page, "(");
});

test("canvas diff copies character, word, and line selections across wrapped lines", async ({
  context,
  page,
}) => {
  const wrapped = `${"alpha ".repeat(40)}bravo charlie`;
  const workspace = await createWorkspaceWithExactSelectionDiff(wrapped);
  await context.grantPermissions(["clipboard-read", "clipboard-write"]);
  await configureDiffPresentation(page, { layout: "unified", wrapLines: true });
  await openSelectionWorkspaceChanges(page, workspace);
  await setOpenChangesPresentation(page, { layout: "unified", wrapLines: true });

  await test.step("copies exact wrapped character fragments", async () => {
    await dragAddedTextRange(page, {
      lines: [wrapped],
      wrapped: true,
      start: { line: 0, offset: 35 },
      end: { line: 0, offset: 95 },
    });
    await copyDiffSelectionWithKeyboard(page);
    await expectClipboardText(page, wrapped.slice(35, 95));
  });

  await test.step("double-click drag extends word by word across wrapped lines", async () => {
    const bravoStart = 40 * "alpha ".length;
    await dragAddedTextRange(page, {
      lines: [wrapped],
      wrapped: true,
      clickCount: 2,
      start: { line: 0, offset: bravoStart + 2 },
      end: { line: 0, offset: bravoStart + 9 },
    });
    await copyDiffSelectionWithKeyboard(page);
    await expectClipboardText(page, "bravo charlie");
  });

  await test.step("triple-click selects every wrapped fragment of a source line", async () => {
    await dragAddedTextRange(page, {
      lines: [wrapped],
      wrapped: true,
      clickCount: 3,
      start: { line: 0, offset: 20 },
      end: { line: 0, offset: 20 },
    });
    await copyDiffSelectionWithKeyboard(page);
    await expectClipboardText(page, wrapped);
  });
});

test("canvas diff copies character, word, and line selections on the split side", async ({
  context,
  page,
}) => {
  const lines = ["RIGHT-ONE", "RIGHT-TWO"];
  const workspace = await createWorkspaceWithExactSelectionDiff(lines.join("\n"));
  await context.grantPermissions(["clipboard-read", "clipboard-write"]);
  await configureDiffPresentation(page, { layout: "split", wrapLines: false });
  await openSelectionWorkspaceChanges(page, workspace);
  await setOpenChangesPresentation(page, { layout: "split", wrapLines: false });

  await test.step("copies only the selected split side", async () => {
    await dragAddedTextRange(page, {
      lines,
      side: "right",
      start: { line: 0, offset: 1 },
      end: { line: 1, offset: 5 },
    });
    await copyDiffSelectionWithKeyboard(page);
    await expectClipboardText(page, "IGHT-ONE\nRIGHT");
  });

  await test.step("double-click drag keeps word selection on the split side", async () => {
    await dragAddedTextRange(page, {
      lines,
      side: "right",
      clickCount: 2,
      start: { line: 0, offset: 7 },
      end: { line: 1, offset: 3 },
    });
    await copyDiffSelectionWithKeyboard(page);
    await expectClipboardText(page, "ONE\nRIGHT");
  });

  await test.step("triple-click drag keeps whole source lines on the split side", async () => {
    await dragAddedTextRange(page, {
      lines,
      side: "right",
      clickCount: 3,
      start: { line: 1, offset: 3 },
      end: { line: 0, offset: 4 },
    });
    await copyDiffSelectionWithKeyboard(page);
    await expectClipboardText(page, "RIGHT-ONE\nRIGHT-TWO");
  });
});

test("horizontally scrolled diff copies exact characters and restores scroll offset across collapse", async ({
  context,
  page,
}) => {
  const content = "0123456789".repeat(50);
  const workspace = await createWorkspaceWithExactSelectionDiff(content);
  await context.grantPermissions(["clipboard-read", "clipboard-write"]);
  await useUnwrappedDiffLines(page);
  await openSelectionWorkspaceChanges(page, workspace);

  const retainedOffset = await horizontallyScrollFirstFile(page, 320);

  await test.step("copies exact characters while horizontally scrolled", async () => {
    await dragAddedTextRange(page, {
      lines: [content],
      horizontalOffset: retainedOffset,
      start: { line: 0, offset: 48 },
      end: { line: 0, offset: 58 },
    });
    await copyDiffSelectionWithKeyboard(page);
    await expectClipboardText(page, content.slice(48, 58));
  });

  await test.step("collapsing and expanding restores the real horizontal scroll offset", async () => {
    await page.getByTestId("diff-file-0-toggle").click();
    await expect(page.getByTestId("diff-file-0-horizontal-scroll")).toHaveCount(0);
    await page.getByTestId("diff-file-0-toggle").click();

    await expect.poll(() => readFirstFileHorizontalScrollLeft(page)).toBe(retainedOffset);
  });
});

test("dragging within one wide grapheme or outside its cell never opens a review", async ({
  page,
}) => {
  const workspace = await createWorkspaceWithExactSelectionDiff("👨‍👩‍👧‍👦tail");
  await useCodeFont(page, 40);
  await useUnwrappedDiffLines(page);
  await openSelectionWorkspaceChanges(page, workspace);

  await dragWithinFirstAddedGrapheme(page);
  await expect(page.getByTestId("inline-review-editor")).toHaveCount(0);

  await dragFirstAddedLineIntoHeader(page);
  await expect(page.getByTestId("inline-review-editor")).toHaveCount(0);

  const body = await page.getByTestId("diff-file-0-body").boundingBox();
  if (!body) throw new Error("Expanded diff body has no bounds");
  await page.mouse.click(body.x + 60, body.y + 90, { button: "right" });
  await expect(page.getByTestId("inline-review-editor")).toHaveCount(0);
});

async function useCodeFont(page: Page, codeFontSize: number): Promise<void> {
  await page.addInitScript(
    ({ settingsKey, fontSize }) => {
      const settings = JSON.parse(localStorage.getItem(settingsKey) ?? "{}");
      if (settings.codeFontSize !== undefined) {
        return;
      }
      localStorage.setItem(
        settingsKey,
        JSON.stringify({
          ...settings,
          theme: "dark",
          sendBehavior: "interrupt",
          serviceUrlBehavior: "ask",
          terminalScrollbackLines: 10_000,
          uiFontFamily: "",
          monoFontFamily: "",
          uiFontSize: 16,
          codeFontSize: fontSize,
          syntaxTheme: "one",
        }),
      );
    },
    { settingsKey: APP_SETTINGS_KEY, fontSize: codeFontSize },
  );
}

async function useUnwrappedDiffLines(page: Page): Promise<void> {
  await configureDiffPresentation(page, { layout: "unified", wrapLines: false });
}

async function configureDiffPresentation(
  page: Page,
  requestedPresentation: { layout: "unified" | "split"; wrapLines: boolean },
): Promise<void> {
  await page.addInitScript(
    ({ preferencesKey, presentation }) => {
      localStorage.setItem(
        preferencesKey,
        JSON.stringify({
          layout: presentation.layout,
          desktopTreeVisible: false,
          wrapLines: presentation.wrapLines,
          hideWhitespace: false,
        }),
      );
    },
    { preferencesKey: CHANGES_PREFERENCES_KEY, presentation: requestedPresentation },
  );
}

async function setOpenChangesPresentation(
  page: Page,
  requestedPresentation: { layout: "unified" | "split"; wrapLines: boolean },
): Promise<void> {
  const diffPanel = page.getByTestId("working-diff-panel").filter({ visible: true });
  const layoutItem = diffPanel.getByTestId("changes-toggle-layout");
  const currentLayout =
    (await layoutItem.getAttribute("aria-label")) === "Switch to unified diff"
      ? "split"
      : "unified";
  if (currentLayout !== requestedPresentation.layout) {
    await layoutItem.click();
  }

  const wrapItem = diffPanel.getByTestId("changes-toggle-wrap-lines");
  const currentWrapLines = (await wrapItem.getAttribute("aria-label")) === "Scroll long lines";
  if (currentWrapLines !== requestedPresentation.wrapLines) {
    await wrapItem.click();
  }
}

/** Holds every font load in the document until released; later loads pass through. */
async function holdBrowserFontLoads(page: Page): Promise<void> {
  await page.addInitScript(() => {
    const fontSet = document.fonts;
    const originalLoad = fontSet.load.bind(fontSet);
    const pending: Array<() => void> = [];
    let released = false;
    Object.defineProperty(fontSet, "load", {
      configurable: true,
      value(font: string, text?: string) {
        if (released) return originalLoad(font, text);
        return new Promise<FontFace[]>((resolve, reject) => {
          pending.push(() => {
            originalLoad(font, text).then(resolve, reject);
          });
        });
      },
    });
    Object.assign(window, {
      __releasePaseoDiffFontLoads() {
        released = true;
        for (const release of pending.splice(0)) release();
      },
    });
  });
}

async function releaseBrowserFontLoads(page: Page): Promise<void> {
  await page.evaluate(() => {
    (
      window as typeof window & { __releasePaseoDiffFontLoads: () => void }
    ).__releasePaseoDiffFontLoads();
  });
}

async function createWorkspaceWithMountedTabDiff(
  options: WorkspaceFixtureOptions = {},
): Promise<DirtyWorkspace> {
  const files = [{ path: "src/use-mounted-tab-set.ts", content: BEFORE }];
  if (options.includeDeletedFile) {
    files.push({ path: "src/zz-deleted.ts", content: "export const deleted = true;\n" });
  }
  if (options.includeRenamedFile) {
    files.push({ path: "src/rename-source.ts", content: "export const renamed = true;\n" });
  }
  if (options.includeNestedFolders) {
    files.push(
      { path: "src/zz-folder/root.ts", content: "export const root = 1;\n" },
      { path: "src/zz-folder/nested/changed.ts", content: "export const nested = 1;\n" },
    );
  }
  const repo = await createTempGitRepo("changes-pane-", { files });
  const client = await connectSeedClient();
  cleanupTasks.push({
    run: async () => {
      await client.close().catch(() => undefined);
      await repo.cleanup().catch(() => undefined);
    },
  });

  await writeFile(path.join(repo.path, "src/use-mounted-tab-set.ts"), AFTER);
  if (options.includeUntrackedFile) {
    await writeFile(path.join(repo.path, "zz-untracked.txt"), "remove me\n");
  }
  if (options.includeRootFileSortingFirst) {
    await writeFile(path.join(repo.path, "a-root-note.txt"), "root note\n");
  }
  if (options.includeOutsideNestedFile) {
    await mkdir(path.join(repo.path, "packages/other"), { recursive: true });
    await writeFile(
      path.join(repo.path, "packages/other/outside.ts"),
      "export const outside = true;\n",
    );
  }
  if (options.includeDeletedFile) {
    await unlink(path.join(repo.path, "src/zz-deleted.ts"));
  }
  if (options.includeRenamedFile) {
    execFileSync("git", ["mv", "src/rename-source.ts", "src/zz-renamed.ts"], {
      cwd: repo.path,
    });
  }
  if (options.includeNestedFolders) {
    await writeFile(path.join(repo.path, "src/zz-folder/root.ts"), "export const root = 2;\n");
    await writeFile(
      path.join(repo.path, "src/zz-folder/nested/changed.ts"),
      "export const nested = 2;\n",
    );
  }
  let workspaceDir = path.join(repo.path, options.workspaceSubdirectory ?? ".");
  if (options.openViaSymlink) {
    const symlinkParent = await mkdtemp(path.join(await resolveTempRoot(), "changes-symlink-"));
    const symlinkPath = path.join(symlinkParent, "linked-workspace");
    await symlink(workspaceDir, symlinkPath);
    workspaceDir = symlinkPath;
    cleanupTasks.push({
      run: async () => {
        await rm(symlinkParent, { recursive: true, force: true }).catch(() => undefined);
      },
    });
  }
  const createdWorkspace = await client.createWorkspace({
    source: { kind: "directory", path: workspaceDir },
  });
  if (!createdWorkspace.workspace) {
    throw new Error(createdWorkspace.error ?? `Failed to create workspace ${repo.path}`);
  }
  return { id: createdWorkspace.workspace.id, repoPath: repo.path };
}

interface RemoteWorkspace extends DirtyWorkspace {
  remotePath: string;
}

// A regular checkout with a local bare remote and one uncommitted edit.
async function createWorkspaceWithRemote(
  prepare: (repoPath: string) => void,
): Promise<RemoteWorkspace> {
  const repo = await createTempGitRepo("changes-push-", {
    withRemote: true,
    files: [{ path: "tracked.ts", content: "export const tracked = 1;\n" }],
  });
  const client = await connectSeedClient();
  cleanupTasks.push({
    run: async () => {
      await client.close();
      await repo.cleanup();
    },
  });
  // The helper keeps the bare remote inside the checkout; keep it out of the status.
  await writeFile(path.join(repo.path, ".git/info/exclude"), "remote.git/\n");
  prepare(repo.path);
  await writeFile(path.join(repo.path, "tracked.ts"), "export const tracked = 2;\n");
  const created = await client.createWorkspace({ source: { kind: "directory", path: repo.path } });
  if (!created.workspace) {
    throw new Error(created.error ?? `Failed to create workspace ${repo.path}`);
  }
  return {
    id: created.workspace.id,
    repoPath: repo.path,
    remotePath: path.join(repo.path, "remote.git"),
  };
}

// The app's Commit asks an agent provider for a message, and this harness has none.
function commitAllWithGit(repoPath: string, message: string): void {
  execFileSync("git", ["commit", "-am", message], { cwd: repoPath, stdio: "ignore" });
}

function localHead(workspace: RemoteWorkspace): string {
  return execFileSync("git", ["rev-parse", "HEAD"], {
    cwd: workspace.repoPath,
    encoding: "utf8",
  }).trim();
}

function remoteBranchHead(workspace: RemoteWorkspace, branch: string): string | null {
  const line = execFileSync("git", ["ls-remote", "--heads", workspace.remotePath, branch], {
    encoding: "utf8",
  }).trim();
  return line ? (line.split("\t")[0] ?? null) : null;
}

// The branch line of `git status -sb`, such as "## main...origin/main [ahead 1, behind 2]".
function trackingStatus(workspace: RemoteWorkspace): string {
  const status = execFileSync("git", ["status", "-sb"], {
    cwd: workspace.repoPath,
    encoding: "utf8",
  });
  return status.split("\n")[0] ?? "";
}

// Neither ahead nor behind, which a push reaches only after the remote accepted it.
async function expectInSyncWithRemote(workspace: RemoteWorkspace): Promise<void> {
  await expect
    .poll(() => trackingStatus(workspace), { timeout: 30_000 })
    .toMatch(/^## [^ ]+\.\.\.[^ ]+$/);
}

async function chooseBase(page: Page, picker: Locator, label: string): Promise<void> {
  await picker.click();
  await page
    .getByTestId("combobox-desktop-container")
    .getByRole("option", { name: label, exact: true })
    .click();
}

// Merging, merging the base in and opening a PR only make sense on a branch off the base.
async function expectNoFeatureActions(page: Page): Promise<void> {
  await expectOnlyFetchLeft(page);
  await page.getByTestId("changes-primary-cta-caret").click();
  await expect(page.getByTestId("changes-primary-cta-menu")).toBeVisible();
  for (const action of ["merge-branch", "merge-from-base", "view-pr"]) {
    await expect(page.getByTestId(`changes-menu-${action}`)).toHaveCount(0);
  }
  await page.keyboard.press("Escape");
}

// A clean branch that is in sync with its remote has nothing left to do but look for news.
async function expectOnlyFetchLeft(page: Page): Promise<void> {
  await expect(page.getByTestId("changes-primary-cta")).toHaveAccessibleName("Fetch", {
    timeout: 30_000,
  });
}

function localBranchSubjects(workspace: RemoteWorkspace): string[] {
  return commitSubjects(workspace.repoPath, "HEAD");
}

function remoteBranchSubjects(workspace: RemoteWorkspace, branch: string): string[] {
  return commitSubjects(workspace.remotePath, branch);
}

function commitSubjects(repoPath: string, revision: string): string[] {
  const log = execFileSync("git", ["log", "--format=%s", revision], {
    cwd: repoPath,
    encoding: "utf8",
  });
  return log.trim().split("\n");
}

// Paseo fetches only origin in the background, so the checkout learns about another remote's
// commits when the user fetches it.
function fetchRemote(workspace: RemoteWorkspace, remoteName: string): void {
  execFileSync("git", ["fetch", "--quiet", remoteName], { cwd: workspace.repoPath });
}

function setRemoteUrl(workspace: RemoteWorkspace, url: string): void {
  execFileSync("git", ["remote", "set-url", "origin", url], { cwd: workspace.repoPath });
}

/** A remote that answers every request by asking for a password nobody can type. */
async function serveRemoteThatRefusesSignIn(): Promise<{ url: string }> {
  const server = createServer((_request, response) => {
    response.writeHead(401, { "WWW-Authenticate": 'Basic realm="acme"' });
    response.end();
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  cleanupTasks.push({
    run: () => new Promise<void>((resolve) => server.close(() => resolve())),
  });
  const { port } = server.address() as AddressInfo;
  return { url: `http://127.0.0.1:${port}/acme/web.git` };
}

async function reopenChangesTree(page: Page): Promise<void> {
  await page.reload();
  await waitForWorkspaceTabsVisible(page);
  await openChangesTreePanel(page);
}

function mergeRemoteWithConflicts(workspace: RemoteWorkspace): void {
  fetchRemote(workspace, "origin");
  const merge = spawnSync("git", ["merge", "origin/main"], { cwd: workspace.repoPath });
  expect(merge.status).toBe(1);
}

function pushTeammateEdit(workspace: RemoteWorkspace, file: string, content: string): void {
  const clonePath = mkdtempSync(path.join(path.dirname(workspace.repoPath), "changes-teammate-"));
  try {
    execFileSync("git", ["clone", "--quiet", workspace.remotePath, clonePath]);
    writeFileSync(path.join(clonePath, file), content);
    commitAllWithGit(clonePath, "Teammate edit");
    execFileSync("git", ["push", "--quiet", "origin", "main"], { cwd: clonePath });
  } finally {
    rmSync(clonePath, { recursive: true, force: true });
  }
}

// Lands commits on the remote's main from a second clone, as a teammate's push does.
function pushTeammateCommits(workspace: RemoteWorkspace, subjects: string[]): void {
  const clonePath = mkdtempSync(path.join(path.dirname(workspace.repoPath), "changes-teammate-"));
  try {
    execFileSync("git", ["clone", "--quiet", workspace.remotePath, clonePath]);
    for (const subject of subjects) {
      execFileSync(
        "git",
        [
          "-c",
          "user.name=Teammate",
          "-c",
          "user.email=teammate@paseo.test",
          "-c",
          "commit.gpgsign=false",
          "commit",
          "--quiet",
          "--allow-empty",
          "-m",
          subject,
        ],
        { cwd: clonePath },
      );
    }
    execFileSync("git", ["push", "--quiet", "origin", "HEAD:main"], { cwd: clonePath });
  } finally {
    rmSync(clonePath, { recursive: true, force: true });
  }
}

// Empty until the branch has an upstream.
function branchUpstream(workspace: RemoteWorkspace, branch: string): string {
  return execFileSync(
    "git",
    ["for-each-ref", "--format=%(upstream:short)", `refs/heads/${branch}`],
    { cwd: workspace.repoPath, encoding: "utf8" },
  ).trim();
}

async function createWorkspaceWithNetDiff(): Promise<DirtyWorkspace> {
  const repo = await createTempGitRepo("changes-net-", {
    files: [{ path: "a-tracked.ts", content: "base\n" }],
  });
  const client = await connectSeedClient();
  cleanupTasks.push({
    run: async () => {
      await client.close();
      await repo.cleanup();
    },
  });
  execFileSync("git", ["checkout", "-b", "feature"], { cwd: repo.path });
  await writeFile(path.join(repo.path, "a-tracked.ts"), "committed\n");
  await writeFile(path.join(repo.path, "b-committed.ts"), "committed only\n");
  execFileSync("git", ["add", "--all"], { cwd: repo.path });
  execFileSync("git", ["commit", "-m", "Committed changes"], { cwd: repo.path });
  const created = await client.createWorkspace({ source: { kind: "directory", path: repo.path } });
  if (!created.workspace) throw new Error(created.error ?? "Failed to create net diff workspace");
  return { id: created.workspace.id, repoPath: repo.path };
}

async function expectNetComparisonFiles(page: Page, files: string[]): Promise<void> {
  const tree = page.getByTestId("changes-tree-panel").filter({ visible: true });
  const panel = page.getByTestId("working-diff-panel").filter({ visible: true });
  await expect(tree.locator('[data-testid^="diff-tree-file-"][data-testid$="-name"]')).toHaveText(
    files,
  );
  await expect(panel.getByTestId(/^diff-file-\d+$/)).toHaveCount(files.length);
  for (const file of files) {
    await expect(diffHeaderForPath(panel, file)).toBeVisible();
  }
}

async function expectRenderedAddedLine(page: Page, contents: string): Promise<void> {
  await changesTree(page).getByText("a-tracked.ts", { exact: true }).click();
  await expect(async () => {
    await page.keyboard.press("Escape");
    await page.evaluate(() => navigator.clipboard.writeText(""));
    const body = page.getByTestId("diff-file-0-body");
    const canvas = page.getByTestId("git-diff-canvas");
    const bounds = await body.boundingBox();
    if (!bounds) throw new Error("Expanded diff body has no bounds");
    const fontSize = await canvas.evaluate((element) =>
      Number.parseFloat(getComputedStyle(element).fontSize),
    );
    // Replacement: hunk header, removed line, added line.
    await page.mouse.click(bounds.x + 120, bounds.y + Math.round(fontSize * 1.5) * 2.5, {
      button: "right",
    });
    const copyLine = page.getByRole("menuitem", { name: "Copy line", exact: true });
    await expect(copyLine).toBeEnabled({ timeout: 1000 });
    await copyLine.click();
    await expect
      .poll(() => page.evaluate(() => navigator.clipboard.readText()), { timeout: 1000 })
      .toBe(contents);
  }).toPass({ timeout: 15_000 });
}

async function createWorktreeWithCommittedDiff(): Promise<DirtyWorkspace> {
  const repo = await createTempGitRepo("changes-base-worktree-", {
    files: [{ path: "tracked.ts", content: "export const tracked = 1;\n" }],
  });
  const client = await connectSeedClient();
  cleanupTasks.push({
    run: async () => {
      await client.close();
      await repo.cleanup();
    },
  });
  const created = await client.createWorkspace({
    source: { kind: "worktree", cwd: repo.path, worktreeSlug: "base-picker", baseBranch: "main" },
  });
  if (!created.workspace) throw new Error(created.error ?? "Failed to create worktree");
  const cwd = created.workspace.workspaceDirectory;
  await writeFile(path.join(cwd, "committed-only.ts"), "export const committed = true;\n");
  execFileSync("git", ["add", "committed-only.ts"], { cwd });
  execFileSync("git", ["commit", "-m", "Add committed-only file"], { cwd });
  return { id: created.workspace.id, repoPath: cwd };
}

// The user checks out the default branch itself in a worktree while the main checkout sits on
// other work, so the worktree is on its own base.
async function createWorktreeCheckedOutOnMain(): Promise<DirtyWorkspace> {
  const repo = await createTempGitRepo("changes-on-base-", {
    withRemote: true,
    files: [{ path: "tracked.ts", content: "export const tracked = 1;\n" }],
  });
  const client = await connectSeedClient();
  cleanupTasks.push({
    run: async () => {
      await client.close();
      await repo.cleanup();
    },
  });
  execFileSync("git", ["checkout", "-b", "unrelated"], { cwd: repo.path });
  const created = await client.createWorkspace({
    source: {
      kind: "worktree",
      cwd: repo.path,
      action: "checkout",
      refName: "main",
      worktreeSlug: "on-main",
    },
  });
  if (!created.workspace) throw new Error(created.error ?? "Failed to create worktree");
  return { id: created.workspace.id, repoPath: created.workspace.workspaceDirectory };
}

async function createWorkspaceWithCommittedDiff(): Promise<DirtyWorkspace> {
  const repo = await createTempGitRepo("changes-committed-", {
    files: [{ path: "tracked.ts", content: "export const tracked = 1;\n" }],
  });
  const client = await connectSeedClient();
  cleanupTasks.push({
    run: async () => {
      await client.close().catch(() => undefined);
      await repo.cleanup().catch(() => undefined);
    },
  });

  execFileSync("git", ["checkout", "-b", "feature"], { cwd: repo.path });
  await writeFile(path.join(repo.path, "committed-only.ts"), "export const committed = true;\n");
  execFileSync("git", ["add", "committed-only.ts"], { cwd: repo.path });
  execFileSync("git", ["commit", "-m", "Add committed-only file"], { cwd: repo.path });

  const created = await client.createWorkspace({ source: { kind: "directory", path: repo.path } });
  if (!created.workspace) throw new Error(created.error ?? "Failed to create committed workspace");
  return { id: created.workspace.id, repoPath: repo.path };
}

async function createWorkspaceWithScrollableComparisons(): Promise<DirtyWorkspace> {
  const repo = await createTempGitRepo("changes-comparison-focus-", {
    files: [{ path: "tracked.ts", content: "export const tracked = true;\n" }],
  });
  const client = await connectSeedClient();
  cleanupTasks.push({
    run: async () => {
      await client.close().catch(() => undefined);
      await repo.cleanup().catch(() => undefined);
    },
  });

  const longFile = Array.from(
    { length: 120 },
    (_, index) => `export const line${index} = ${index};`,
  ).join("\n");
  execFileSync("git", ["checkout", "-b", "feature"], { cwd: repo.path });
  await writeComparisonFiles(repo.path, "committed", longFile);
  execFileSync("git", ["add", "committed"], { cwd: repo.path });
  execFileSync("git", ["commit", "-m", "Add committed comparison files"], { cwd: repo.path });
  await writeComparisonFiles(repo.path, "uncommitted", longFile);

  const created = await client.createWorkspace({ source: { kind: "directory", path: repo.path } });
  if (!created.workspace) throw new Error(created.error ?? "Failed to create comparison workspace");
  return { id: created.workspace.id, repoPath: repo.path };
}

async function writeComparisonFiles(
  repoPath: string,
  directory: "committed" | "uncommitted",
  longFile: string,
): Promise<void> {
  await mkdir(path.join(repoPath, directory), { recursive: true });
  await Promise.all([
    writeFile(path.join(repoPath, directory, "00-before.ts"), `${longFile}\n`),
    writeFile(path.join(repoPath, directory, "50-target.ts"), "export const target = true;\n"),
    writeFile(path.join(repoPath, directory, "99-after.ts"), `${longFile}\n`),
  ]);
}

async function createWorkspaceWithExactSelectionDiff(content: string): Promise<DirtyWorkspace> {
  const repo = await createTempGitRepo("changes-canvas-selection-", {
    files: [{ path: "src/selection.ts", content: "" }],
  });
  await writeFile(path.join(repo.path, "src/selection.ts"), `${content}\n`);
  const client = await connectSeedClient();
  cleanupTasks.push({
    run: async () => {
      await client.close().catch(() => undefined);
      await repo.cleanup().catch(() => undefined);
    },
  });
  const created = await client.createWorkspace({ source: { kind: "directory", path: repo.path } });
  if (!created.workspace) throw new Error(created.error ?? "Failed to create selection workspace");
  return { id: created.workspace.id, repoPath: repo.path };
}

async function createWorkspaceWithTwoSelectionDiffs(): Promise<DirtyWorkspace> {
  const repo = await createTempGitRepo("changes-canvas-selection-shift-", {
    files: [
      { path: "src/first.ts", content: "" },
      { path: "src/second.ts", content: "" },
    ],
  });
  await Promise.all([
    writeFile(path.join(repo.path, "src/first.ts"), "FIRST\n"),
    writeFile(path.join(repo.path, "src/second.ts"), "ABCDEFGHIJ\n"),
  ]);
  const client = await connectSeedClient();
  cleanupTasks.push({
    run: async () => {
      await client.close().catch(() => undefined);
      await repo.cleanup().catch(() => undefined);
    },
  });
  const created = await client.createWorkspace({ source: { kind: "directory", path: repo.path } });
  if (!created.workspace) throw new Error(created.error ?? "Failed to create selection workspace");
  return { id: created.workspace.id, repoPath: repo.path };
}

async function createWorkspaceWithManyTinyDiffs(
  fileCount: number,
  branch = "main",
): Promise<DirtyWorkspace> {
  const files = Array.from({ length: fileCount }, (_, index) => ({
    path: `src/file-${String(index).padStart(4, "0")}.ts`,
    content: "export const value = 0;\n",
  }));
  const repo = await createTempGitRepo("changes-canvas-many-files-", { files });
  if (branch !== "main") execFileSync("git", ["branch", "-m", branch], { cwd: repo.path });
  await Promise.all(
    files.map((file, index) =>
      writeFile(path.join(repo.path, file.path), `export const value = ${index + 1};\n`),
    ),
  );
  const client = await connectSeedClient();
  cleanupTasks.push({
    run: async () => {
      await client.close().catch(() => undefined);
      await repo.cleanup().catch(() => undefined);
    },
  });
  const created = await client.createWorkspace({ source: { kind: "directory", path: repo.path } });
  if (!created.workspace) throw new Error(created.error ?? "Failed to create many-file workspace");
  return { id: created.workspace.id, repoPath: repo.path };
}

async function openWorkspaceChanges(page: Page, workspace: DirtyWorkspace): Promise<void> {
  await navigateToWorkspaceChanges(page, workspace);
  await expectExpandedMountedTabDiff(page);
}

async function navigateToWorkspaceChanges(page: Page, workspace: DirtyWorkspace): Promise<void> {
  await page.setViewportSize({ width: 1400, height: 900 });
  await page.goto(buildHostWorkspaceRoute(getServerId(), workspace.id));
  await waitForWorkspaceTabsVisible(page);
  await page.getByTestId("workspace-explorer-toggle").first().click();
  await openChangesInVisibleExplorer(page);
}

/** The Explorer overlay a phone-sized viewport shows, with its Changes tab selected. */
async function openCompactChanges(page: Page, workspace: DirtyWorkspace): Promise<Locator> {
  await page.setViewportSize({ width: 390, height: 844 });
  // Reload at the compact size: panel selection starts at the center on a cold
  // mount, independently of any desktop sidebar used earlier in the test.
  await page.goto(buildHostWorkspaceRoute(getServerId(), workspace.id));
  await page.reload();
  await page.getByTestId("workspace-explorer-toggle").first().click();
  const changesTab = page.getByTestId("workspace-tab-changes_tree").filter({ visible: true });
  await expect(changesTab).toBeVisible({ timeout: 30_000 });
  await changesTab.click();
  const explorer = page.getByTestId("workspace-explorer-sidebar").filter({ visible: true });
  await expect(explorer.getByTestId("changes-header")).toBeVisible({ timeout: 30_000 });
  return explorer;
}

async function openChangedFilesOverview(page: Page): Promise<void> {
  const jumpToFile = page.getByRole("button", { name: "Jump to file" });
  await expect(jumpToFile).toBeVisible();
  await jumpToFile.click();
  await expect(page.getByTestId("changes-jump-to-file-sheet")).toContainText("Jump to file");
}

async function expectOverviewReopensExpanded(
  page: Page,
  folderName: string,
  childFileName: string,
): Promise<void> {
  const sheet = page.getByTestId("changes-jump-to-file-sheet");
  const tree = changesTree(page);
  const folder = tree
    .getByRole("button")
    .filter({ has: page.getByText(folderName, { exact: true }) });
  const child = tree.getByText(childFileName, { exact: true });
  await expect(folder).toBeVisible();
  await expect(child).toBeVisible();
  await folder.click();
  await expect(child).toHaveCount(0);
  await sheet.getByRole("button", { name: "Close", exact: true }).click();
  await openChangedFilesOverview(page);
  await expect(child).toBeVisible();
}

async function jumpToOverviewFile(page: Page, explorer: Locator, filePath: string): Promise<void> {
  const sheet = page.getByTestId("changes-jump-to-file-sheet");
  await changesTree(page).getByText(path.basename(filePath), { exact: true }).click();
  await expect(sheet).toHaveCount(0);
  await expect(diffHeaderForPath(explorer, filePath)).toBeInViewport();
}

async function selectEmptyUncommittedComparison(page: Page, explorer: Locator): Promise<void> {
  await explorer.getByRole("button", { name: "Diff mode", exact: true }).click();
  await page.getByRole("menuitem", { name: "Uncommitted", exact: true }).click();
  await expect(explorer.getByText("No changes to display", { exact: true })).toBeVisible();
}

async function openWorkspaceChangesSurface(
  page: Page,
  workspace: DirtyWorkspace,
  timeout?: number,
): Promise<void> {
  await page.setViewportSize({ width: 1400, height: 900 });
  await page.goto(buildHostWorkspaceRoute(getServerId(), workspace.id));
  await waitForWorkspaceTabsVisible(page);
  await openChangesPanel(page, timeout);
}

async function openSelectionWorkspaceChanges(page: Page, workspace: DirtyWorkspace): Promise<void> {
  await page.setViewportSize({ width: 1400, height: 900 });
  await page.goto(buildHostWorkspaceRoute(getServerId(), workspace.id));
  await waitForWorkspaceTabsVisible(page);
  await openChangesPanel(page);
  const diffPanel = page.getByTestId("working-diff-panel").filter({ visible: true });
  await expect(diffPanel.getByTestId("diff-file-0")).toHaveAccessibleName(/selection\.ts/, {
    timeout: 30_000,
  });
  await expectExpandedMountedTabDiff(page);
}

async function openChangesInVisibleExplorer(page: Page): Promise<void> {
  const explorer = page.getByTestId("workspace-explorer-sidebar");
  await expect(explorer).toBeVisible({ timeout: 30_000 });
  const changesTab = explorer.getByRole("button", { name: /Working tree diff/i }).first();
  await changesTab.click();
  const changedFile = explorer
    .locator('[data-testid^="diff-tree-file-"][data-testid$="-toggle"]')
    .filter({ visible: true })
    .first();
  await expect(changedFile).toBeVisible({ timeout: 30_000 });
  await changedFile.click();
  await expect(page.getByTestId("working-diff-panel").filter({ visible: true })).toBeVisible({
    timeout: 30_000,
  });
}

async function selectChangesComparison(
  page: Page,
  comparison: "Committed" | "Uncommitted",
): Promise<void> {
  const tree = page.getByTestId("changes-tree-panel").filter({ visible: true });
  await tree.getByTestId("changes-diff-status-trigger").click();
  await page.getByTestId(`changes-diff-mode-${comparison.toLowerCase()}`).click();
  await expect(tree.getByTestId("changes-diff-status-trigger")).toContainText(comparison);
}

async function expectWorkingComparisonFiles(
  page: Page,
  comparison: "committed" | "uncommitted",
): Promise<void> {
  const tree = changesTree(page);
  const panel = page.getByTestId("working-diff-panel").filter({ visible: true });
  const paths = ["00-before.ts", "50-target.ts", "99-after.ts"];
  await expect(tree.locator('[data-testid^="diff-tree-file-"][data-testid$="-name"]')).toHaveText(
    paths,
  );
  for (const fileName of paths) {
    await expect(diffHeaderForPath(panel, `${comparison}/${fileName}`)).toBeAttached();
  }
}

async function selectChangedFileAndExpectFocused(page: Page, filePath: string): Promise<void> {
  const tree = changesTree(page);
  const panel = page.getByTestId("working-diff-panel").filter({ visible: true });
  const scroller = panel.getByTestId("git-diff-scroll");
  await scroller.evaluate((element) => {
    element.scrollTop = 0;
    element.dispatchEvent(new Event("scroll", { bubbles: false }));
  });

  await tree.getByText(path.basename(filePath), { exact: true }).click();
  const header = diffHeaderForPath(panel, filePath);
  await expect(header).toBeInViewport();
  await expect.poll(() => scroller.evaluate((element) => element.scrollTop)).toBeGreaterThan(0);
}

async function expectExpandedMountedTabDiff(page: Page): Promise<void> {
  await expect(page.getByTestId("diff-file-0-body")).toBeVisible({ timeout: 30_000 });
  await expect(page.getByTestId("git-diff-canvas")).toBeVisible({ timeout: 30_000 });
}

async function changeCodeTypographyFromSettings(
  page: Page,
  typography: { fontSize: number; fontFamily: string },
): Promise<void> {
  await page.getByTestId("sidebar-settings").click();
  await expect(page).toHaveURL(new RegExp(`${buildSettingsSectionRoute("general")}|/settings$`));
  await page.getByRole("button", { name: "Appearance" }).click();
  const sizeField = page.getByLabel("Code font size");
  await page.getByLabel("Code font family").fill(typography.fontFamily);
  await page.getByLabel("Code font family").press("Enter");
  await sizeField.fill(String(typography.fontSize));
  await page.getByLabel("Code font size").press("Enter");
  await expect(page.getByLabel("Code font family")).toHaveValue(typography.fontFamily);
  await expect(page.getByLabel("Code font size")).toHaveValue(String(typography.fontSize));
  await expectStoredCodeFontSize(page, typography.fontSize);
}

async function expectStoredCodeFontSize(page: Page, codeFontSize: number): Promise<void> {
  await expect
    .poll(async () => {
      const raw = await page.evaluate(
        (settingsKey) => localStorage.getItem(settingsKey),
        APP_SETTINGS_KEY,
      );
      if (!raw) {
        return null;
      }
      return (JSON.parse(raw) as { codeFontSize?: number }).codeFontSize ?? null;
    })
    .toBe(codeFontSize);
}

async function firstChangedLineGeometry(
  page: Page,
  fileIndex = 0,
): Promise<{
  bounds: { x: number; y: number; width: number; height: number };
  fontSize: number;
  rowY: number;
}> {
  const body = page.getByTestId(`diff-file-${fileIndex}-body`);
  const canvas = page.getByTestId("git-diff-canvas");
  const [bounds, fontSize] = await Promise.all([
    body.boundingBox(),
    canvas.evaluate((element) => Number.parseFloat(getComputedStyle(element).fontSize)),
  ]);
  if (!bounds) throw new Error("Expanded diff body has no bounds");
  const lineHeight = Math.round(fontSize * 1.5);
  return { bounds, fontSize, rowY: bounds.y + lineHeight * 1.5 };
}

async function startReviewOnFirstChangedLine(
  page: Page,
  side: "unified" | "right" = "unified",
): Promise<void> {
  const { bounds, rowY } = await firstChangedLineGeometry(page);
  const columnLeft = side === "right" ? bounds.x + bounds.width / 2 : bounds.x;
  await page.mouse.move(columnLeft + 20, rowY);
  await page.getByRole("button", { name: "Add review comment" }).click();
  await expect(page.getByTestId("inline-review-editor")).toBeVisible();
}

async function clickFirstChangedLine(page: Page): Promise<void> {
  const { bounds, rowY } = await firstChangedLineGeometry(page);
  await page.mouse.click(bounds.x + 120, rowY);
}

async function openCopyableSelectionDiff(page: Page, content: string): Promise<void> {
  const workspace = await createWorkspaceWithExactSelectionDiff(content);
  await page.context().grantPermissions(["clipboard-read", "clipboard-write"]);
  await configureDiffPresentation(page, { layout: "unified", wrapLines: false });
  await openSelectionWorkspaceChanges(page, workspace);
}

async function copyDiffSelectionWithKeyboard(page: Page): Promise<void> {
  await page.evaluate(() => navigator.clipboard.writeText(""));
  await page.keyboard.press("ControlOrMeta+C");
}

async function copyFromChangedLineMenu(page: Page, action: "Copy" | "Copy line"): Promise<void> {
  await page.evaluate(() => navigator.clipboard.writeText(""));
  await rightClickFirstChangedLine(page);
  const item = page.getByRole("menuitem", { name: action, exact: true });
  await expect(item).toBeEnabled();
  await item.click();
}

async function expectClipboardText(page: Page, text: string): Promise<void> {
  await expect.poll(() => page.evaluate(() => navigator.clipboard.readText())).toBe(text);
}

async function resizeDiffViewportHeight(page: Page, height: number): Promise<void> {
  const previousViewport = page.viewportSize()!;
  await page.setViewportSize({ width: previousViewport.width, height });
  await expect(page.getByTestId("git-diff-canvas")).toBeVisible();
}

async function rightClickFirstChangedLine(page: Page, fileIndex = 0): Promise<void> {
  const { bounds, rowY } = await firstChangedLineGeometry(page, fileIndex);
  await page.mouse.click(bounds.x + 120, rowY, { button: "right" });
}

async function saveInlineReview(page: Page, body: string): Promise<void> {
  await page.getByTestId("inline-review-editor-input").fill(body);
  await page.getByTestId("inline-review-editor-save").click();
  await expect(page.getByText(body, { exact: true })).toBeVisible();
}

async function cancelInlineReview(page: Page): Promise<void> {
  await page.getByTestId("inline-review-editor-cancel").click();
  await expect(page.getByTestId("inline-review-editor")).toHaveCount(0);
}

async function editInlineReview(page: Page, body: string): Promise<void> {
  await page.getByTestId(/^review-comment-edit-/).click();
  await expect(page.getByTestId("inline-review-editor")).toBeVisible();
  await page.getByTestId("inline-review-editor-input").fill(body);
  await page.getByTestId("inline-review-editor-save").click();
  await expect(page.getByText(body, { exact: true })).toBeVisible();
}

async function deleteInlineReview(page: Page): Promise<void> {
  await page.getByTestId(/^review-comment-delete-/).click();
  await expect(page.getByTestId(/^review-comment-delete-/)).toHaveCount(0);
}

async function dragExactAddedText(
  page: Page,
  offsets: { startOffset: number; endOffset: number },
  fileIndex = 0,
): Promise<void> {
  const body = page.getByTestId(`diff-file-${fileIndex}-body`);
  const canvas = page.getByTestId("git-diff-canvas");
  const [bodyBounds, metrics] = await Promise.all([
    body.boundingBox(),
    canvas.evaluate((element) => {
      const style = getComputedStyle(element);
      const fontSize = Number.parseFloat(style.fontSize);
      const measurementCanvas = document.createElement("canvas");
      const context = measurementCanvas.getContext("2d")!;
      context.font = `${fontSize}px ${style.fontFamily}`;
      return { fontSize, characterWidth: context.measureText("A").width };
    }),
  ]);
  if (!bodyBounds) throw new Error("Expanded diff body has no bounds");
  const lineHeight = Math.round(metrics.fontSize * 1.5);
  const gutterWidth = Math.max(2, String(1).length) * Math.ceil(metrics.fontSize * 0.62) + 12;
  const textLeft = bodyBounds.x + gutterWidth + 8;
  await page.mouse.move(
    textLeft + offsets.startOffset * metrics.characterWidth + 1,
    bodyBounds.y + lineHeight * 1.5,
  );
  await page.mouse.down();
  await page.mouse.move(
    textLeft + offsets.endOffset * metrics.characterWidth - 1,
    bodyBounds.y + lineHeight * 1.5,
    { steps: 8 },
  );
  await page.mouse.up();
}

async function dragAddedTextRange(
  page: Page,
  input: {
    lines: string[];
    start: { line: number; offset: number };
    end: { line: number; offset: number };
    side?: "left" | "right";
    wrapped?: boolean;
    horizontalOffset?: number;
    clickCount?: 1 | 2 | 3;
    fraction?: number;
  },
): Promise<void> {
  const body = page.getByTestId("diff-file-0-body");
  const canvas = page.getByTestId("git-diff-canvas");
  const [bounds, metrics] = await Promise.all([
    body.boundingBox(),
    canvas.evaluate((element) => {
      const style = getComputedStyle(element);
      const fontSize = Number.parseFloat(style.fontSize);
      const context = document.createElement("canvas").getContext("2d")!;
      context.font = `${fontSize}px ${style.fontFamily}`;
      return { fontSize, characterWidth: context.measureText("A").width };
    }),
  ]);
  if (!bounds) throw new Error("Expanded diff body has no bounds");
  const lineHeight = Math.round(metrics.fontSize * 1.5);
  const gutterWidth = 2 * Math.ceil(metrics.fontSize * 0.62) + 12;
  const columnWidth = input.side ? bounds.width / 2 : bounds.width;
  const columnLeft = input.side === "right" ? bounds.x + columnWidth : bounds.x;
  const availableWidth = columnWidth - gutterWidth - 16;
  const charactersPerFragment = Math.max(1, Math.floor(availableWidth / metrics.characterWidth));
  const fragmentsBefore = (line: number) =>
    input.wrapped
      ? input.lines
          .slice(0, line)
          .reduce(
            (total, text) => total + Math.max(1, Math.ceil(text.length / charactersPerFragment)),
            0,
          )
      : line;
  const point = ({ line, offset }: { line: number; offset: number }) => {
    const fragment = input.wrapped ? Math.floor(offset / charactersPerFragment) : 0;
    const localOffset = input.wrapped ? offset % charactersPerFragment : offset;
    return {
      x:
        columnLeft +
        gutterWidth +
        8 +
        (localOffset + (input.fraction ?? 0)) * metrics.characterWidth -
        (input.horizontalOffset ?? 0),
      y: bounds.y + (1 + fragmentsBefore(line) + fragment + 0.5) * lineHeight,
    };
  };
  const start = point(input.start);
  const end = point(input.end);
  const clickCount = input.clickCount ?? 1;
  await page.mouse.move(start.x, start.y);
  if (clickCount > 1) {
    const isSinglePoint =
      input.start.line === input.end.line && input.start.offset === input.end.offset;
    if (isSinglePoint && clickCount === 2) {
      await page.mouse.dblclick(start.x, start.y);
      return;
    }
    if (isSinglePoint) {
      for (let count = 1; count <= clickCount; count += 1) {
        await page.mouse.down({ clickCount: count });
        await page.mouse.up({ clickCount: count });
      }
      return;
    }
    for (let count = 1; count < clickCount; count += 1) {
      await page.mouse.down({ clickCount: count });
      await page.mouse.up({ clickCount: count });
    }
    await page.mouse.down({ clickCount });
    await page.mouse.move(end.x, end.y, { steps: 12 });
    await page.mouse.up({ clickCount });
    return;
  }
  await page.mouse.down();
  await page.mouse.move(end.x, end.y, { steps: 12 });
  await page.mouse.up();
}

async function dragWithinFirstAddedGrapheme(page: Page): Promise<void> {
  const { bounds, fontSize, rowY } = await firstChangedLineGeometry(page);
  const gutterWidth = 2 * Math.ceil(fontSize * 0.62) + 12;
  const x = bounds.x + gutterWidth + 10;
  await page.mouse.move(x, rowY);
  await page.mouse.down();
  await page.mouse.move(x + 5, rowY, { steps: 3 });
  await page.mouse.up();
}

async function dragFirstAddedLineIntoHeader(page: Page): Promise<void> {
  const { bounds, rowY } = await firstChangedLineGeometry(page);
  const x = bounds.x + 60;
  await page.mouse.move(x, rowY);
  await page.mouse.down();
  await page.mouse.move(x, bounds.y - 10, { steps: 4 });
  await page.mouse.up();
}

async function readFirstFileHorizontalScrollLeft(page: Page): Promise<number> {
  return page
    .getByTestId("diff-file-0-horizontal-scroll")
    .evaluate((element) => element.scrollLeft);
}

async function horizontallyScrollFirstFile(page: Page, requestedOffset: number): Promise<number> {
  const horizontalScroll = page.getByTestId("diff-file-0-horizontal-scroll");
  const retainedOffset = await horizontalScroll.evaluate((element, offset) => {
    element.scrollLeft = offset;
    element.dispatchEvent(new Event("scroll"));
    return element.scrollLeft;
  }, requestedOffset);
  expect(retainedOffset).toBeGreaterThan(0);
  return retainedOffset;
}

async function longPressFileHeader(page: Page, header: Locator): Promise<void> {
  const bounds = await header.boundingBox();
  if (!bounds) throw new Error("File header has no bounds");
  await page.mouse.move(bounds.x + bounds.width / 2, bounds.y + bounds.height / 2);
  await page.mouse.down();
  await expect(header).toHaveAttribute("aria-selected", "true");
  await page.mouse.up();
}

async function returnToWorkspaceChanges(page: Page): Promise<void> {
  await page.getByTestId("settings-back-to-workspace").click();
  await waitForWorkspaceTabsVisible(page);
  await openChangesInVisibleExplorer(page);
  await expectExpandedMountedTabDiff(page);
}

async function scrollToLowerUnwrappedDiffRows(page: Page): Promise<void> {
  await scrollDiffToEnd(page.getByTestId("git-diff-scroll"));
  await expect(page.getByTestId("git-diff-canvas")).toBeVisible();
}
