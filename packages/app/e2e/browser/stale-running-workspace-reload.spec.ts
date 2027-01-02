import type { TestInfo } from "@playwright/test";
import { expect, test, type Page } from "../support/fixtures";
import { gotoAppShell } from "../support/helpers/app";
import { readReplicaCache, writeReplicaCache } from "../support/helpers/replica-cache-storage";
import { seedWorkspace } from "../support/helpers/seed-client";
import { getServerId } from "../support/helpers/server-id";
import { workspaceRowTestId } from "../support/helpers/sidebar";
import {
  waitForSidebarHydration,
  waitForWorkspaceInSidebar,
} from "../support/helpers/workspace-ui";
import { parseWsJsonFrame } from "../support/helpers/ws-frames";

const RUNNING_RING = "workspace-status-indicator-running";
const IDLE_DOT = "workspace-status-indicator-done";

interface WorkspaceDirectoryTraffic {
  requests: unknown[];
  responses: unknown[];
}

interface SessionMessage {
  type?: unknown;
  payload?: Record<string, unknown>;
  sync?: unknown;
}

function readSessionMessage(payload: string | Buffer): SessionMessage | null {
  const envelope = parseWsJsonFrame<{ type?: unknown; message?: SessionMessage }>(payload);
  if (!envelope) return null;
  return envelope.type === "session" ? (envelope.message ?? null) : envelope;
}

/** Records the workspace directory frames this page exchanges with its daemon. */
function watchWorkspaceDirectory(page: Page): WorkspaceDirectoryTraffic {
  const traffic: WorkspaceDirectoryTraffic = { requests: [], responses: [] };
  page.on("websocket", (socket) => {
    socket.on("framesent", ({ payload }) => {
      const message = readSessionMessage(payload);
      if (message?.type === "fetch_workspaces_request") traffic.requests.push(message.sync ?? null);
    });
    socket.on("framereceived", ({ payload }) => {
      const message = readSessionMessage(payload);
      if (message?.type !== "fetch_workspaces_response") return;
      const sync = message.payload?.sync as Record<string, unknown> | undefined;
      const entries = message.payload?.entries;
      traffic.responses.push({
        mode: sync?.mode ?? null,
        headSeq: sync?.headSeq ?? null,
        entries: Array.isArray(entries) ? entries.length : null,
      });
    });
  });
  return traffic;
}

async function cacheWithWorkspace(page: Page, workspaceId: string) {
  const cache = await readReplicaCache(page);
  const host = cache?.hosts?.find((candidate) =>
    candidate.workspaces.some((workspace) => workspace.id === workspaceId),
  );
  return { cache, host };
}

function hasWorkspaceCheckpointCursor(directorySync: unknown): boolean {
  if (!directorySync || typeof directorySync !== "object") return false;
  const cursors = Reflect.get(directorySync, "cursors");
  return (
    Boolean(cursors) && typeof cursors === "object" && Reflect.get(cursors, "workspaces") != null
  );
}

/** Rewrites the persisted workspace row to claim it is still working, as the reported cache did. */
async function markCachedWorkspaceRunning(
  page: Page,
  workspaceId: string,
): Promise<{ checkpoint: unknown; status: unknown }> {
  await expect
    .poll(
      async () => {
        const { host } = await cacheWithWorkspace(page, workspaceId);
        return hasWorkspaceCheckpointCursor(host?.directorySync);
      },
      { timeout: 15_000 },
    )
    .toBe(true);
  const { cache, host } = await cacheWithWorkspace(page, workspaceId);
  const row = host?.workspaces.find((workspace) => workspace.id === workspaceId);
  if (!cache || !row) throw new Error(`No cached workspace row for ${workspaceId}`);
  row.status = "running";
  await writeReplicaCache(page, cache);
  return { checkpoint: host?.directorySync, status: row.status };
}

async function expectCachedRowRunning(page: Page, workspaceId: string): Promise<void> {
  const { host } = await cacheWithWorkspace(page, workspaceId);
  const row = host?.workspaces.find((workspace) => workspace.id === workspaceId);
  expect(row?.status).toBe("running");
}

test("clears a cached running ring after reload once the daemon answers", async ({
  page,
}, testInfo: TestInfo) => {
  const workspace = await seedWorkspace({
    repoPrefix: "stale-running-reload-",
    title: "Finished work",
  });
  try {
    await gotoAppShell(page);
    await waitForSidebarHydration(page);
    await waitForWorkspaceInSidebar(page, {
      serverId: getServerId(),
      workspaceId: workspace.workspaceId,
    });
    const row = page.getByTestId(workspaceRowTestId(workspace.workspaceId)).first();
    await expect(row.getByTestId(IDLE_DOT)).toBeVisible();

    const seeded = await markCachedWorkspaceRunning(page, workspace.workspaceId);
    await expectCachedRowRunning(page, workspace.workspaceId);

    const traffic = watchWorkspaceDirectory(page);
    await page.reload();
    await waitForWorkspaceInSidebar(page, {
      serverId: getServerId(),
      workspaceId: workspace.workspaceId,
    });

    await testInfo.attach("workspace-directory-sync", {
      body: JSON.stringify({ seeded, traffic }, null, 2),
      contentType: "application/json",
    });

    await expect(row.getByTestId(RUNNING_RING)).toHaveCount(0);
    await expect(row.getByTestId(IDLE_DOT)).toBeVisible();
    await expect
      .poll(() => traffic.responses)
      .toContainEqual(expect.objectContaining({ mode: "snapshot" }));
  } finally {
    await workspace.cleanup();
  }
});
