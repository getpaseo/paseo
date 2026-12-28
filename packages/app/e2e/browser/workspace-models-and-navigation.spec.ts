import type { ChildProcess } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import net from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import type { FormPreferences } from "@/create-agent-preferences/preferences";
import {
  buildHostAgentDetailRoute,
  buildHostWorkspaceOpenRoute,
  buildHostWorkspaceRoute,
  decodeWorkspaceIdFromPathSegment,
} from "@/utils/host-routes";
import { expect, metroTest, test, type Page } from "../support/fixtures";
import { blockDeveloperDaemon } from "../support/helpers/developer-daemon";
import { gotoAppShell, openSettings, selectModel } from "../support/helpers/app";
import {
  createMockIdleAgent,
  expectWorkspaceTabHidden,
  expectWorkspaceTabVisible,
  openWorkspaceWithAgents,
} from "../support/helpers/archive-tab";
import { expectChatLoaded } from "../support/helpers/agent-stream";
import { openCommandCenter } from "../support/helpers/command-center";
import {
  chooseCommandCenterAgentControl,
  type CommandCenterAgentSublist,
  submitDraftAgent,
  waitForDraftComposer,
} from "../support/helpers/command-center-agent-controls";
import { runWorkspaceActionFromCommandCenter } from "../support/helpers/command-center-workspace-actions";
import {
  expectComposerEditable,
  expectComposerVisible,
  submitMessage,
} from "../support/helpers/composer";
import { loadDaemonClientConstructor } from "../support/helpers/daemon-client-loader";
import { createIsolatedTestDaemonEnv } from "../../../server/src/test-utils/isolated-daemon-env.mjs";
import { daemonWsRoutePattern } from "../support/helpers/daemon-port";
import { buildSeededHost } from "../support/helpers/daemon-registry";
import { installDaemonWebSocketGate } from "../support/helpers/daemon-websocket-gate";
import {
  beginWorkspaceRouteObservation,
  delayBrowserHistoryGo,
  expectRootLayoutUnbroken,
  expectRouteStaysOnWorkspace,
  markRootLayoutNode,
  setBrowserHistoryGoDelay,
} from "../support/helpers/delayed-history";
import { addConnectedHostAndReload, addOfflineHostAndReload } from "../support/helpers/hosts";
import { startIsolatedHostDaemon } from "../support/helpers/isolated-host-daemon";
import { clickNewChat, gotoWorkspace } from "../support/helpers/launcher";
import { openAgentRoute } from "../support/helpers/mock-agent";
import {
  assertNewWorkspaceSidebarAndHeader,
  connectNewWorkspaceDaemonClient,
  expectNewWorkspaceProjectSelected,
  openGlobalNewWorkspaceComposer,
  openNewWorkspaceComposer,
  selectNewWorkspaceProject,
  selectWorkspaceIsolation,
  submitNewWorkspaceEmpty,
  submitNewWorkspacePrompt,
  archiveWorkspaceFromDaemon,
} from "../support/helpers/new-workspace";
import {
  createNodeWebSocketFactory,
  type NodeWebSocketFactory,
} from "../support/helpers/node-ws-factory";
import {
  readReactRenders,
  recordReactRenders,
  resetReactRenders,
} from "../support/helpers/react-renders";
import { expectAppRoute } from "../support/helpers/route-assertions";
import { seedWorkspace, type SeededWorkspace } from "../support/helpers/seed-client";
import { getServerId } from "../support/helpers/server-id";
import { clickSettingsBackToWorkspace } from "../support/helpers/settings";
import { selectSidebarStatusGrouping, workspaceRowTestId } from "../support/helpers/sidebar";
import { killProcessTree, spawnTsx } from "../support/helpers/spawn-node";
import { withDisabledE2ESpeechEnv } from "../support/helpers/speech-env";
import {
  expectSubagentRowVisible,
  openSubagentsTrack,
  seedParentWithCrossWorkspaceSubagent,
} from "../support/helpers/subagents";
import {
  expectAgentAbsentFromWorkspaceLayout,
  seedForeignPinnedAgentTab,
} from "../support/helpers/workspace-layout";
import {
  expectOnlyWorkspaceAgentTabsVisible,
  expectWorkspaceTabsAbsent,
  getVisibleWorkspaceAgentTabIds,
  waitForWorkspaceTabsVisible,
} from "../support/helpers/workspace-tabs";
import {
  clickAgentNotification,
  expectHostConnectingOrOffline,
  expectMenuButtonVisible,
  expectReconnectingToastGone,
  expectReconnectingToastVisible,
  expectSidebarWorkspaceSelected,
  expectWorkspaceDeckEntryCount,
  expectWorkspaceHeader,
  expectWorkspaceHeaderAbsent,
  recordPanelToasts,
  switchWorkspaceViaSidebar,
  waitForSidebarHydration,
  waitForWorkspaceInSidebar,
  workspaceDeckEntryLocator,
} from "../support/helpers/workspace-ui";

const DISABLE_DEFAULT_SEED_ONCE_KEY = "@paseo:e2e-disable-default-seed-once";
const SEED_NONCE_KEY = "@paseo:e2e-seed-nonce";
const LEGACY_AGENT_ID = "10000000-0000-4000-8000-000000000001";
const RESTART_SERVER_ID = `srv_restart_${randomUUID().replace(/-/g, "").slice(0, 16)}`;

type NewWorkspaceDaemonClient = Awaited<ReturnType<typeof connectNewWorkspaceDaemonClient>>;
type WorkspaceIndicator =
  | "attention"
  | "done"
  | "failed"
  | "loading"
  | "needs_input"
  | "running"
  | "waiting";

interface CreatedAgentAssertion {
  workspaceId: string;
  provider: string;
  cwd: string;
  modeId: string | null;
  model: string | null;
}

interface RestartDaemonClient {
  connect(): Promise<void>;
  close(): Promise<void>;
  fetchWorkspaces(): Promise<{
    entries: Array<{
      id: string;
      name: string;
      status: string;
      workspaceDirectory: string;
      projectId: string;
    }>;
  }>;
  listProjects(): Promise<{
    projects: Array<{ projectId: string; projectKey?: string }>;
  }>;
  fetchAgents(options?: { scope?: "active" }): Promise<{
    entries: Array<{
      agent: {
        id: string;
        workspaceId?: string;
        status: string;
      };
    }>;
  }>;
}

interface RestartDaemonClientConfig {
  url: string;
  clientId: string;
  clientType: "cli";
  appVersion: string;
  webSocketFactory: NodeWebSocketFactory;
}

interface SeededRestartHome {
  paseoHome: string;
  cwd: string;
  projectId: string;
  projectDisplayName: string;
  workspaceA: string;
  workspaceB: string;
  cleanup(): void;
}

interface StartedDaemon {
  port: number;
  close(): Promise<void>;
}

async function openNewAgentTab(page: Page): Promise<void> {
  await runWorkspaceActionFromCommandCenter(page, "New agent");
  await waitForDraftComposer(page);
}

async function chooseDraftControl(
  page: Page,
  query: string,
  choice: string,
  sublist?: CommandCenterAgentSublist,
): Promise<void> {
  await openCommandCenter(page);
  await chooseCommandCenterAgentControl({ page, sublist, query, choice });
}

async function expectThinkingSelected(page: Page, label: string): Promise<void> {
  await expect(
    page
      .getByRole("button", { name: `Select thinking option (${label})` })
      .filter({ visible: true }),
  ).toBeVisible({ timeout: 30_000 });
}

async function expectModeSelected(page: Page, label: string): Promise<void> {
  await expect(
    page.getByRole("button", { name: `Select agent mode (${label})` }).filter({ visible: true }),
  ).toBeVisible({ timeout: 30_000 });
}

async function reloadWithPersistedPreferences(page: Page): Promise<void> {
  await page.evaluate(
    ({ disableKey, nonceKey }) => {
      const nonce = localStorage.getItem(nonceKey);
      if (!nonce) throw new Error("Expected the Playwright seed nonce before reload");
      localStorage.setItem(disableKey, nonce);
    },
    { disableKey: DISABLE_DEFAULT_SEED_ONCE_KEY, nonceKey: SEED_NONCE_KEY },
  );
  await page.reload();
  await waitForDraftComposer(page);
}

async function readRememberedThinking(page: Page, modelId: string): Promise<string | null> {
  return page.evaluate((selectedModelId) => {
    const raw = localStorage.getItem("@paseo:create-agent-preferences");
    if (!raw) return null;
    const preferences = JSON.parse(raw) as {
      providerPreferences?: { mock?: { thinkingByModel?: Record<string, string> } };
    };
    return preferences.providerPreferences?.mock?.thinkingByModel?.[selectedModelId] ?? null;
  }, modelId);
}

async function seedLegacyModelPreference(page: Page): Promise<void> {
  await page.evaluate(() => {
    const storageKey = "@paseo:create-agent-preferences";
    const raw = localStorage.getItem(storageKey);
    const preferences = raw ? (JSON.parse(raw) as Record<string, unknown>) : {};
    localStorage.setItem(
      storageKey,
      JSON.stringify({
        ...preferences,
        provider: "mock",
        providerPreferences: {
          ...(preferences.providerPreferences as Record<string, unknown> | undefined),
          mock: {
            model: "legacy-five-minute-stream",
            thinkingByModel: { "legacy-five-minute-stream": "medium" },
          },
        },
      }),
    );
  });
}

async function fetchCreatedAgentForWorkspace(
  seeded: SeededWorkspace,
  workspaceId: string,
): Promise<CreatedAgentAssertion | null> {
  const result = await seeded.client.fetchAgents({ scope: "active" });
  const agents = result.entries
    .map((entry) => entry.agent)
    .filter((agent) => agent.cwd === seeded.repoPath && agent.workspaceId === workspaceId);
  if (agents.length !== 1) {
    return null;
  }
  const [agent] = agents;
  return {
    workspaceId,
    provider: agent.provider,
    cwd: agent.cwd,
    modeId: agent.currentModeId,
    model: agent.model,
  };
}

async function fetchWorkspaceName(
  client: NewWorkspaceDaemonClient,
  workspaceId: string,
): Promise<string | null> {
  const result = await client.fetchWorkspaces();
  return result.entries.find((entry) => entry.id === workspaceId)?.name ?? null;
}

async function fetchWorkspaceStatuses(
  client: {
    fetchWorkspaces(): Promise<{ entries: Array<{ id: string; status: string }> }>;
  },
  workspaceIds: string[],
): Promise<Record<string, string | null>> {
  const result = await client.fetchWorkspaces();
  const entriesById = new Map(result.entries.map((entry) => [entry.id, entry.status]));
  return Object.fromEntries(
    workspaceIds.map((workspaceId) => [workspaceId, entriesById.get(workspaceId) ?? null]),
  );
}

async function fetchAgentStatus(seeded: SeededWorkspace, agentId: string): Promise<string | null> {
  const result = await seeded.client.fetchAgents({ scope: "active" });
  return result.entries.find((entry) => entry.agent.id === agentId)?.agent.status ?? null;
}

async function switchSidebarToStatusGrouping(page: Page) {
  await selectSidebarStatusGrouping(page);
  await expect(page.locator('[data-testid^="sidebar-status-group-"]').first()).toBeVisible({
    timeout: 30_000,
  });
}

function statusGroupRows(page: Page, bucket: string) {
  return page.getByTestId(`sidebar-status-group-rows-${bucket}`);
}

async function expectWorkspaceRowInStatusBucket(
  page: Page,
  input: { rowTestId: string; bucket: string },
) {
  await expect(statusGroupRows(page, input.bucket).getByTestId(input.rowTestId)).toBeVisible({
    timeout: 30_000,
  });
}

async function expectWorkspaceRowNotInStatusBuckets(
  page: Page,
  input: { rowTestId: string; buckets: string[] },
) {
  for (const bucket of input.buckets) {
    await expect(statusGroupRows(page, bucket).getByTestId(input.rowTestId)).toHaveCount(0, {
      timeout: 5_000,
    });
  }
}

async function expectWorkspaceRowHasOnlyIndicator(
  page: Page,
  input: { rowTestId: string; indicator: WorkspaceIndicator },
) {
  const row = page.getByTestId(input.rowTestId);
  await expect(row).toBeVisible({ timeout: 30_000 });
  for (const indicator of [
    "attention",
    "done",
    "failed",
    "loading",
    "needs_input",
    "running",
    "waiting",
  ] satisfies WorkspaceIndicator[]) {
    const locator = row.locator(`[data-testid="workspace-status-indicator-${indicator}"]`);
    if (indicator === input.indicator) {
      await expect(locator).toBeVisible({ timeout: 30_000 });
    } else {
      await expect(locator).toHaveCount(0);
    }
  }
}

async function expectWorkspaceRowDoesNotShowIndicator(
  page: Page,
  input: { rowTestId: string; indicator: WorkspaceIndicator },
) {
  const row = page.getByTestId(input.rowTestId);
  await expect(row).toBeVisible({ timeout: 30_000 });
  await expect(
    row.locator(`[data-testid="workspace-status-indicator-${input.indicator}"]`),
  ).toHaveCount(0, { timeout: 5_000 });
}

async function assertSameDirectoryIndicatorIsolation(
  page: Page,
  input: {
    client: NewWorkspaceDaemonClient;
    seeded: SeededWorkspace;
    secondWorkspaceId: string;
    expectedIndicator: "running" | "needs_input";
  },
): Promise<void> {
  const serverId = getServerId();
  const firstRowTestId = workspaceRowTestId(input.seeded.workspaceId, serverId);
  const secondRowTestId = workspaceRowTestId(input.secondWorkspaceId, serverId);

  await expectWorkspaceRowHasOnlyIndicator(page, {
    rowTestId: firstRowTestId,
    indicator: input.expectedIndicator,
  });
  await expectWorkspaceRowDoesNotShowIndicator(page, {
    rowTestId: secondRowTestId,
    indicator: input.expectedIndicator,
  });

  await openGlobalNewWorkspaceComposer(page);
  await expectNewWorkspaceProjectSelected(page, input.seeded.projectDisplayName);
  await selectWorkspaceIsolation(page, "local");
  await submitNewWorkspaceEmpty(page);

  const createdWorkspace = await assertNewWorkspaceSidebarAndHeader(page, {
    serverId,
    client: input.client,
    previousWorkspaceId: input.seeded.workspaceId,
    projectDisplayName: input.seeded.projectDisplayName,
  });
  const createdRowTestId = workspaceRowTestId(createdWorkspace.workspaceId, serverId);

  await expect
    .poll(
      () =>
        fetchWorkspaceStatuses(input.client, [
          input.seeded.workspaceId,
          input.secondWorkspaceId,
          createdWorkspace.workspaceId,
        ]),
      { timeout: 10_000 },
    )
    .toEqual({
      [input.seeded.workspaceId]: input.expectedIndicator,
      [input.secondWorkspaceId]: "done",
      [createdWorkspace.workspaceId]: "done",
    });

  await expectWorkspaceRowHasOnlyIndicator(page, {
    rowTestId: firstRowTestId,
    indicator: input.expectedIndicator,
  });
  await expectWorkspaceRowDoesNotShowIndicator(page, {
    rowTestId: secondRowTestId,
    indicator: input.expectedIndicator,
  });
  await expectWorkspaceRowDoesNotShowIndicator(page, {
    rowTestId: createdRowTestId,
    indicator: input.expectedIndicator,
  });

  await switchSidebarToStatusGrouping(page);
  await expectWorkspaceRowInStatusBucket(page, {
    rowTestId: firstRowTestId,
    bucket: input.expectedIndicator,
  });
  await expectWorkspaceRowInStatusBucket(page, {
    rowTestId: secondRowTestId,
    bucket: "done",
  });
  await expectWorkspaceRowInStatusBucket(page, {
    rowTestId: createdRowTestId,
    bucket: "done",
  });
  await expectWorkspaceRowNotInStatusBuckets(page, {
    rowTestId: secondRowTestId,
    buckets: ["running", "needs_input", "attention"],
  });
  await expectWorkspaceRowNotInStatusBuckets(page, {
    rowTestId: createdRowTestId,
    buckets: ["running", "needs_input", "attention"],
  });
}

function projectDirNameFromCwd(cwd: string): string {
  const { root } = path.win32.parse(cwd);
  const withoutRoot = cwd.slice(root.length).replace(/[\\/]+$/, "");
  const sanitizedRoot = root.replace(/[:\\/]+/g, "-").replace(/^-+|-+$/g, "");
  const prefix = sanitizedRoot ? `${sanitizedRoot}-` : "";
  if (!withoutRoot) {
    return sanitizedRoot || "root";
  }
  return prefix + withoutRoot.replace(/[\\/]+/g, "-");
}

async function seedRestartHome(): Promise<SeededRestartHome> {
  const paseoHome = mkdtempSync(path.join(tmpdir(), "paseo-playwright-restart-home-"));
  const cwd = mkdtempSync(path.join(tmpdir(), "paseo-playwright-restart-cwd-"));
  const projectsDir = path.join(paseoHome, "projects");
  const agentDir = path.join(paseoHome, "agents", projectDirNameFromCwd(cwd));
  mkdirSync(projectsDir, { recursive: true });
  mkdirSync(agentDir, { recursive: true });

  const projectDisplayName = path.basename(cwd);
  const project = {
    projectId: `prj_restart_${randomUUID().slice(0, 8)}`,
    rootPath: cwd,
    kind: "non_git",
    displayName: projectDisplayName,
    customName: null,
    createdAt: "2026-03-01T00:00:00.000Z",
    updatedAt: "2026-03-01T00:00:00.000Z",
    archivedAt: null,
  };
  const workspaceA = {
    workspaceId: "wks_restart_a",
    projectId: project.projectId,
    cwd,
    kind: "directory",
    displayName: "Original restart workspace",
    title: null,
    branch: null,
    createdAt: "2026-03-01T00:00:00.000Z",
    updatedAt: "2026-03-01T00:00:00.000Z",
    archivedAt: null,
  };
  const workspaceB = {
    workspaceId: "wks_restart_b",
    projectId: project.projectId,
    cwd,
    kind: "directory",
    displayName: "Restart sibling workspace",
    title: null,
    branch: null,
    createdAt: "2026-03-02T00:00:00.000Z",
    updatedAt: "2026-03-02T00:00:00.000Z",
    archivedAt: null,
  };

  writeFileSync(path.join(projectsDir, "projects.json"), JSON.stringify([project]));
  writeFileSync(
    path.join(projectsDir, "workspaces.json"),
    JSON.stringify([workspaceA, workspaceB]),
  );
  writeFileSync(
    path.join(agentDir, `${LEGACY_AGENT_ID}.json`),
    JSON.stringify({
      id: LEGACY_AGENT_ID,
      provider: "codex",
      cwd,
      createdAt: "2026-03-01T12:00:00.000Z",
      updatedAt: "2026-03-01T12:00:00.000Z",
      lastActivityAt: "2026-03-01T12:00:00.000Z",
      lastUserMessageAt: null,
      title: "Legacy cwd-only running agent",
      labels: {},
      lastStatus: "running",
      lastModeId: "default",
      config: null,
      runtimeInfo: { provider: "codex", sessionId: null },
      persistence: null,
      archivedAt: null,
    }),
  );

  return {
    paseoHome,
    cwd,
    projectId: project.projectId,
    projectDisplayName,
    workspaceA: workspaceA.workspaceId,
    workspaceB: workspaceB.workspaceId,
    cleanup: () => {
      rmSync(paseoHome, { recursive: true, force: true });
      rmSync(cwd, { recursive: true, force: true });
    },
  };
}

async function getAvailablePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const server = net.createServer();
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const address = server.address();
      if (!address || typeof address === "string") {
        server.close(() => reject(new Error("Failed to acquire port")));
        return;
      }
      server.close(() => resolve(address.port));
    });
  });
}

async function waitForServer(port: number, child: ChildProcess): Promise<void> {
  const startedAt = Date.now();
  let lastConnectionError: unknown = null;
  while (Date.now() - startedAt < 90_000) {
    if (child.exitCode !== null || child.signalCode !== null) {
      throw new Error(
        `Restart test daemon exited before listening (code ${String(child.exitCode)}, signal ${String(child.signalCode)}).`,
      );
    }
    try {
      await new Promise<void>((resolve, reject) => {
        const socket = net.connect(port, "127.0.0.1", () => {
          socket.end();
          resolve();
        });
        socket.setTimeout(1000, () => {
          socket.destroy();
          reject(new Error(`Connection timed out to daemon port ${port}`));
        });
        socket.on("error", reject);
      });
      return;
    } catch (error) {
      lastConnectionError = error;
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
  }
  throw new Error(
    `Restart test daemon did not listen on ${port}. Last error: ${
      lastConnectionError instanceof Error
        ? lastConnectionError.message
        : String(lastConnectionError)
    }`,
  );
}

async function startRestartDaemon(input: {
  paseoHome: string;
  origin: string;
}): Promise<StartedDaemon> {
  const port = await getAvailablePort();
  if (port === 6767 || String(port) === process.env.E2E_DAEMON_PORT) {
    return startRestartDaemon(input);
  }

  const serverDir = path.resolve(__dirname, "../../../server");
  const daemonHome = mkdtempSync(path.join(tmpdir(), "paseo-e2e-restart-home-"));
  const cleanup = async () => {
    await killProcessTree(child);
    rmSync(daemonHome, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  };
  const child = spawnTsx("scripts/supervisor-entrypoint.ts", ["--dev"], {
    cwd: serverDir,
    env: withDisabledE2ESpeechEnv({
      ...createIsolatedTestDaemonEnv(process.env, daemonHome),
      PASEO_HOME: input.paseoHome,
      PASEO_SERVER_ID: RESTART_SERVER_ID,
      PASEO_LISTEN: `127.0.0.1:${port}`,
      PASEO_CORS_ORIGINS: input.origin,
      PASEO_RELAY_ENABLED: "0",
      PASEO_NODE_ENV: "development",
      NODE_ENV: "development",
    }),
    stdio: ["ignore", "ignore", "pipe"],
    detached: false,
  });
  let stderr = "";
  child.stderr?.on("data", (chunk: Buffer) => {
    stderr += chunk.toString("utf8");
    stderr = stderr.split("\n").slice(-40).join("\n");
  });

  try {
    await waitForServer(port, child);
  } catch (error) {
    await cleanup();
    throw new Error(
      `${error instanceof Error ? error.message : String(error)}\nDaemon stderr:\n${stderr}`,
      { cause: error },
    );
  }

  return {
    port,
    close: cleanup,
  };
}

function loadAppVersion(): string {
  const packageJson = JSON.parse(
    readFileSync(path.resolve(__dirname, "../../package.json"), "utf8"),
  ) as { version?: unknown };
  if (typeof packageJson.version !== "string" || packageJson.version.length === 0) {
    throw new Error("Missing app package version");
  }
  return packageJson.version;
}

async function connectRestartDaemonClient(port: number): Promise<RestartDaemonClient> {
  const DaemonClient = await loadDaemonClientConstructor<
    RestartDaemonClientConfig,
    RestartDaemonClient
  >();
  const client = new DaemonClient({
    url: `ws://127.0.0.1:${port}/ws`,
    clientId: `restart-playwright-${randomUUID()}`,
    clientType: "cli",
    appVersion: loadAppVersion(),
    webSocketFactory: createNodeWebSocketFactory(),
  });
  await client.connect();
  return client;
}

async function seedBrowserForDaemon(page: Page, input: { serverId: string; port: number }) {
  await blockDeveloperDaemon(page);
  await page.route(
    "**/*",
    async (route) => {
      await route.fulfill({
        status: 200,
        contentType: "text/html",
        body: "<!doctype html><html><body>storage seed</body></html>",
      });
    },
    { times: 1 },
  );
  await page.goto("/");

  const host = buildSeededHost({
    serverId: input.serverId,
    endpoint: `127.0.0.1:${input.port}`,
    label: "restart daemon",
    nowIso: new Date().toISOString(),
  });
  await page.evaluate(
    ({ daemon, preferences }) => {
      localStorage.setItem("@paseo:e2e", "1");
      localStorage.setItem("@paseo:daemon-registry", JSON.stringify([daemon]));
      localStorage.removeItem("@paseo:settings");
      localStorage.setItem("@paseo:create-agent-preferences", JSON.stringify(preferences));
    },
    {
      daemon: host,
      preferences: {
        provider: "codex",
        providerPreferences: {
          codex: {
            model: "gpt-5.4-mini",
            thinkingByModel: { "gpt-5.4-mini": "low" },
          },
        },
      } satisfies FormPreferences,
    },
  );
}

async function fetchLegacyAgent(client: RestartDaemonClient) {
  const agents = await client.fetchAgents({ scope: "active" });
  return agents.entries.find((entry) => entry.agent.id === LEGACY_AGENT_ID)?.agent ?? null;
}

function observePortWebSocketClose(page: Page, port: number): () => Promise<void> {
  let closedPromise: Promise<void> | null = null;
  page.on("websocket", (socket) => {
    if (socket.url().includes(`:${port}/`)) {
      closedPromise = new Promise<void>((resolve) => {
        socket.once("close", () => resolve());
      });
    }
  });
  return async () => {
    if (!closedPromise) {
      throw new Error(`Expected an open WebSocket connection on port ${port}`);
    }
    await closedPromise;
  };
}

async function waitForTwoAnimationFrames(page: Page): Promise<void> {
  await page.evaluate(
    () => new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve))),
  );
}

function parseWorkspaceIdFromPageUrl(page: Page, serverId: string): string | null {
  const pathname = new URL(page.url()).pathname;
  const match = pathname.match(
    new RegExp(`^/h/${serverId.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}/workspace/([^/?#]+)`),
  );
  if (!match?.[1]) return null;
  return decodeWorkspaceIdFromPathSegment(match[1]);
}

async function observeNoLoadingWorkspacePane(page: Page): Promise<() => Promise<void>> {
  await page.evaluate(() => {
    const win = window as typeof window & {
      __e2eSawWorkspaceLoading?: boolean;
      __e2eStopWorkspaceLoadingObserver?: () => void;
    };
    win.__e2eSawWorkspaceLoading = Boolean(
      document.querySelector('[data-testid="workspace-loading"]'),
    );
    const observer = new MutationObserver(() => {
      if (document.querySelector('[data-testid="workspace-loading"]')) {
        win.__e2eSawWorkspaceLoading = true;
      }
    });
    observer.observe(document.body, { childList: true, subtree: true });
    win.__e2eStopWorkspaceLoadingObserver = () => observer.disconnect();
  });
  return async () => {
    const sawLoading = await page.evaluate(() => {
      const win = window as typeof window & {
        __e2eSawWorkspaceLoading?: boolean;
        __e2eStopWorkspaceLoadingObserver?: () => void;
      };
      win.__e2eStopWorkspaceLoadingObserver?.();
      delete win.__e2eStopWorkspaceLoadingObserver;
      return Boolean(win.__e2eSawWorkspaceLoading);
    });
    expect(sawLoading, "loading workspace pane appeared during reconnect").toBe(false);
  };
}

async function expectNoLoadingPane(page: Page): Promise<void> {
  await expect(page.getByTestId("workspace-loading")).toHaveCount(0);
}

async function getVisibleDraftTabCount(page: Page): Promise<number> {
  return page.locator('[data-testid^="workspace-tab-draft"]').filter({ visible: true }).count();
}

async function closeFirstVisibleDraftTab(page: Page): Promise<void> {
  const tab = page
    .locator('[data-testid^="workspace-tab-draft"]')
    .filter({ visible: true })
    .first();
  await expect(tab).toBeVisible({ timeout: 30_000 });
  await tab.hover();
  const closeButton = page.locator('[data-testid^="workspace-draft-close-"]').filter({
    visible: true,
  });
  await expect(closeButton.first()).toBeVisible({ timeout: 30_000 });
  await closeButton.first().click();
}

async function openWorkspaceTabUrl(page: Page, route: string): Promise<void> {
  await page.evaluate((url) => {
    window.history.pushState(null, "", url);
    window.dispatchEvent(new PopStateEvent("popstate"));
  }, route);
  await expectAppRoute(page, route.split("?")[0]);
}

test.describe("Workspace draft thinking preferences", () => {
  test.describe.configure({ timeout: 180_000 });

  test("restores a model's remembered thinking after another model and a reload", async ({
    page,
  }) => {
    const workspace = await seedWorkspace({ repoPrefix: "draft-thinking-preferences-" });

    try {
      await gotoWorkspace(page, workspace.workspaceId);
      await openNewAgentTab(page);
      await chooseDraftControl(
        page,
        "five minute stream",
        "Mock Load Test › Five minute stream",
        "Switch model",
      );
      await chooseDraftControl(page, "medium", "Thinking › Medium");
      await expectThinkingSelected(page, "Medium");
      await chooseDraftControl(
        page,
        "ten second stream",
        "Mock Load Test › Ten second stream",
        "Switch model",
      );
      await chooseDraftControl(
        page,
        "five minute stream",
        "Mock Load Test › Five minute stream",
        "Switch model",
      );
      await expectThinkingSelected(page, "Medium");
      await submitDraftAgent(page, "Remember medium thinking for this model");

      await openNewAgentTab(page);
      await expectThinkingSelected(page, "Medium");
      await chooseDraftControl(
        page,
        "ten second stream",
        "Mock Load Test › Ten second stream",
        "Switch model",
      );
      await submitDraftAgent(page, "Hello from the other model");

      await openNewAgentTab(page);
      await reloadWithPersistedPreferences(page);
      await expect.poll(() => readRememberedThinking(page, "five-minute-stream")).toBe("medium");
      await chooseDraftControl(
        page,
        "five minute stream",
        "Mock Load Test › Five minute stream",
        "Switch model",
      );

      await expectThinkingSelected(page, "Medium");
    } finally {
      await workspace.cleanup();
    }
  });

  test("restores a provider's permission mode after another provider and a reload", async ({
    page,
  }) => {
    const workspace = await seedWorkspace({ repoPrefix: "draft-mode-preferences-" });

    try {
      await gotoWorkspace(page, workspace.workspaceId);
      await openNewAgentTab(page);
      await chooseDraftControl(
        page,
        "five minute stream",
        "Mock Load Test › Five minute stream",
        "Switch model",
      );
      await chooseDraftControl(page, "approval test", "Mode › Approval test");
      await expectModeSelected(page, "Approval test");
      await submitDraftAgent(page, "Remember this permission mode");

      await openNewAgentTab(page);
      await expectModeSelected(page, "Approval test");
      await selectModel(page, "gpt-5.4-mini");

      await openNewAgentTab(page);
      await reloadWithPersistedPreferences(page);
      await selectModel(page, "Five minute stream");

      await expectModeSelected(page, "Approval test");
    } finally {
      await workspace.cleanup();
    }
  });

  test("canonicalizes a retired model preference and restores its thinking option", async ({
    page,
  }) => {
    const workspace = await seedWorkspace({ repoPrefix: "draft-model-alias-preferences-" });

    try {
      await gotoWorkspace(page, workspace.workspaceId);
      await openNewAgentTab(page);
      await seedLegacyModelPreference(page);
      await reloadWithPersistedPreferences(page);

      await expect(
        page.getByRole("button", { name: "Select model (Five minute stream)" }),
      ).toBeVisible({ timeout: 30_000 });
      await expectThinkingSelected(page, "Medium");
    } finally {
      await workspace.cleanup();
    }
  });
});

test.describe("Workspace model regressions", () => {
  let client: NewWorkspaceDaemonClient;

  test.describe.configure({ timeout: 240_000 });

  test.beforeEach(async () => {
    client = await connectNewWorkspaceDaemonClient();
  });

  test.afterEach(async () => {
    await client?.close().catch(() => undefined);
  });

  test("same-directory workspace does not show agents owned by another workspace", async ({
    page,
  }) => {
    const seeded = await seedWorkspace({ repoPrefix: "workspace-legacy-agents-" });

    try {
      const ownedAgent = await seeded.client.createAgent({
        provider: "mock",
        cwd: seeded.repoPath,
        workspaceId: seeded.workspaceId,
        title: "Agent owned by original workspace",
        modeId: "load-test",
        model: "ten-second-stream",
      });
      const secondWorkspace = await seeded.client.createWorkspace({
        source: { kind: "directory", path: seeded.repoPath, projectId: seeded.projectId },
        title: "Fresh workspace",
      });
      if (!secondWorkspace.workspace) {
        throw new Error(secondWorkspace.error ?? "Failed to create same-directory workspace");
      }

      await gotoWorkspace(page, secondWorkspace.workspace.id);

      await expect
        .poll(() => getVisibleWorkspaceAgentTabIds(page), { timeout: 30_000 })
        .toEqual([]);

      await gotoWorkspace(page, seeded.workspaceId);
      await expect
        .poll(() => getVisibleWorkspaceAgentTabIds(page), { timeout: 30_000 })
        .toContain(`workspace-tab-agent_${ownedAgent.id}`);
    } finally {
      await seeded.cleanup();
    }
  });

  test("new agent tab in a same-directory workspace picks a default model for the saved provider", async ({
    page,
  }) => {
    const seeded: SeededWorkspace = await seedWorkspace({
      repoPrefix: "workspace-new-agent-model-",
    });

    try {
      const secondWorkspace = await seeded.client.createWorkspace({
        source: { kind: "directory", path: seeded.repoPath, projectId: seeded.projectId },
        title: "Fresh workspace",
      });
      if (!secondWorkspace.workspace) {
        throw new Error(secondWorkspace.error ?? "Failed to create same-directory workspace");
      }
      const workspace = secondWorkspace.workspace;

      await page.addInitScript(() => {
        localStorage.setItem(
          "@paseo:create-agent-preferences",
          JSON.stringify({
            provider: "mock",
            providerPreferences: {
              mock: { mode: "load-test" },
            },
          }),
        );
      });
      await gotoWorkspace(page, workspace.id);
      await clickNewChat(page);

      await expectComposerVisible(page);
      await expectComposerEditable(page);
      const prompt = `Create agent default model ${Date.now()}`;
      await submitMessage(page, prompt);
      await expect(page.getByText("No model is available for the selected provider")).toHaveCount(
        0,
      );
      await expect
        .poll(() => fetchCreatedAgentForWorkspace(seeded, workspace.id), {
          timeout: 10_000,
        })
        .toEqual({
          workspaceId: workspace.id,
          provider: "mock",
          cwd: seeded.repoPath,
          modeId: "load-test",
          model: "five-minute-stream",
        });
    } finally {
      await seeded.cleanup();
    }
  });

  test("local same-directory workspace with an initial prompt shows a generated title", async ({
    page,
  }) => {
    const serverId = getServerId();
    const seeded: SeededWorkspace = await seedWorkspace({
      repoPrefix: "workspace-generated-local-title-",
    });
    const previousConfig = await client.getDaemonConfig();

    try {
      await client.patchDaemonConfig({
        metadataGeneration: {
          providers: [{ provider: "mock", model: "ten-second-stream" }],
        },
      });

      await gotoWorkspace(page, seeded.workspaceId);
      await waitForSidebarHydration(page);
      await openGlobalNewWorkspaceComposer(page);
      await expectNewWorkspaceProjectSelected(page, seeded.projectDisplayName);
      await selectWorkspaceIsolation(page, "local");
      await submitNewWorkspacePrompt(page, "Fix login bug");

      const createdWorkspace = await assertNewWorkspaceSidebarAndHeader(page, {
        serverId,
        client,
        previousWorkspaceId: seeded.workspaceId,
        projectDisplayName: seeded.projectDisplayName,
      });
      const createdRow = page.getByTestId(
        workspaceRowTestId(createdWorkspace.workspaceId, serverId),
      );

      await expect
        .poll(() => fetchWorkspaceName(client, createdWorkspace.workspaceId), {
          timeout: 30_000,
        })
        .toBe("Fix login bug");
      await expectWorkspaceHeader(page, {
        title: "Fix login bug",
        subtitle: seeded.projectDisplayName,
      });
      await expect(createdRow).toContainText("Fix login bug", { timeout: 30_000 });
      expect(createdWorkspace.workspaceDirectory).toBe(seeded.workspaceDirectory);
    } finally {
      await client
        .patchDaemonConfig({
          metadataGeneration: {
            providers: previousConfig.config.metadataGeneration.providers,
          },
        })
        .catch(() => undefined);
      await seeded.cleanup();
    }
  });

  test("running agent in one same-directory workspace only shows the loader on its owning row", async ({
    page,
  }) => {
    const seeded = await seedWorkspace({
      repoPrefix: "workspace-same-cwd-running-",
    });

    try {
      const secondWorkspace = await seeded.client.createWorkspace({
        source: { kind: "directory", path: seeded.repoPath, projectId: seeded.projectId },
        title: "Existing sibling workspace",
      });
      if (!secondWorkspace.workspace) {
        throw new Error(secondWorkspace.error ?? "Failed to create same-directory workspace");
      }

      const runningAgent = await seeded.client.createAgent({
        provider: "mock",
        cwd: seeded.repoPath,
        workspaceId: seeded.workspaceId,
        title: "Running agent",
        modeId: "load-test",
        model: "five-minute-stream",
        initialPrompt: "stay running",
      });
      await seeded.client.waitForAgentUpsert(
        runningAgent.id,
        (snapshot) => snapshot.status === "running",
        15_000,
      );

      await gotoWorkspace(page, seeded.workspaceId);
      await waitForSidebarHydration(page);
      await assertSameDirectoryIndicatorIsolation(page, {
        client,
        seeded,
        secondWorkspaceId: secondWorkspace.workspace.id,
        expectedIndicator: "running",
      });
      await expect
        .poll(() => fetchAgentStatus(seeded, runningAgent.id), { timeout: 10_000 })
        .toBe("running");
    } finally {
      await seeded.cleanup();
    }
  });

  test("pending permission in one same-directory workspace marks only its own row needing input", async ({
    page,
  }) => {
    const seeded = await seedWorkspace({
      repoPrefix: "workspace-same-cwd-permission-",
    });

    try {
      const secondWorkspace = await seeded.client.createWorkspace({
        source: { kind: "directory", path: seeded.repoPath, projectId: seeded.projectId },
        title: "Permission sibling workspace",
      });
      if (!secondWorkspace.workspace) {
        throw new Error(secondWorkspace.error ?? "Failed to create same-directory workspace");
      }

      const agent = await seeded.client.createAgent({
        provider: "mock",
        cwd: seeded.repoPath,
        workspaceId: seeded.workspaceId,
        title: "Permission agent",
        modeId: "load-test",
        model: "ten-second-stream",
      });
      await seeded.client.sendAgentMessage(agent.id, "Emit synthetic plan approval.");
      const parked = await seeded.client.waitForFinish(agent.id, 15_000);
      expect(parked.status).toBe("permission");

      await gotoWorkspace(page, seeded.workspaceId);
      await waitForSidebarHydration(page);
      await assertSameDirectoryIndicatorIsolation(page, {
        client,
        seeded,
        secondWorkspaceId: secondWorkspace.workspace.id,
        expectedIndicator: "needs_input",
      });
    } finally {
      await seeded.cleanup();
    }
  });

  test("cross-workspace subagent opens in its workspace and keeps its parent relationship", async ({
    page,
  }) => {
    const serverId = getServerId();
    const seeded = await seedWorkspace({ repoPrefix: "workspace-cross-subagent-" });

    try {
      const agents = await seedParentWithCrossWorkspaceSubagent(seeded, {
        parentTitle: "Parent agent",
        childTitle: "Cross-workspace subagent",
      });

      await gotoWorkspace(page, agents.child.workspaceId);
      await waitForSidebarHydration(page);
      await expectWorkspaceTabVisible(page, agents.child.id);

      const parentRowTestId = workspaceRowTestId(agents.parent.workspaceId, serverId);
      const childRowTestId = workspaceRowTestId(agents.child.workspaceId, serverId);
      await expectWorkspaceRowHasOnlyIndicator(page, {
        rowTestId: childRowTestId,
        indicator: "running",
      });
      await expectWorkspaceRowHasOnlyIndicator(page, {
        rowTestId: parentRowTestId,
        indicator: "done",
      });

      await gotoWorkspace(page, agents.parent.workspaceId);
      await openSubagentsTrack(page);
      await expectSubagentRowVisible(page, agents.child.id);
    } finally {
      await seeded.cleanup();
    }
  });
});

metroTest.describe("Workspace model restart regressions", () => {
  metroTest(
    "browser-created same-cwd workspace preserves repaired restart status and migrated tab ownership",
    async ({ page, baseURL }) => {
      metroTest.setTimeout(90_000);
      const seeded = await seedRestartHome();
      const origin = new URL(baseURL ?? "http://localhost").origin;
      const daemon = await startRestartDaemon({ paseoHome: seeded.paseoHome, origin });
      const serverId = RESTART_SERVER_ID;
      const client = await connectRestartDaemonClient(daemon.port);

      try {
        await seedBrowserForDaemon(page, { serverId, port: daemon.port });

        await expect
          .poll(() => fetchLegacyAgent(client))
          .toMatchObject({
            id: LEGACY_AGENT_ID,
            workspaceId: seeded.workspaceA,
            status: "closed",
          });

        await expect
          .poll(() => fetchWorkspaceStatuses(client, [seeded.workspaceA, seeded.workspaceB]))
          .toEqual({ [seeded.workspaceA]: "done", [seeded.workspaceB]: "done" });

        await page.goto(buildHostWorkspaceRoute(serverId, seeded.workspaceA));
        await waitForSidebarHydration(page);
        await expectWorkspaceRowHasOnlyIndicator(page, {
          rowTestId: workspaceRowTestId(seeded.workspaceB, serverId),
          indicator: "done",
        });
        await expect
          .poll(() => getVisibleWorkspaceAgentTabIds(page), { timeout: 30_000 })
          .toContain(`workspace-tab-agent_${LEGACY_AGENT_ID}`);

        const reconciledProjectKey = (await client.listProjects()).projects.find(
          (project) => project.projectId === seeded.projectId,
        );
        if (!reconciledProjectKey?.projectKey) {
          throw new Error(`Workspace ${seeded.workspaceA} was not reconciled with a project key`);
        }

        await openGlobalNewWorkspaceComposer(page);
        await selectNewWorkspaceProject(page, {
          projectKey: reconciledProjectKey.projectKey,
          projectDisplayName: seeded.projectDisplayName,
        });
        await expectNewWorkspaceProjectSelected(page, seeded.projectDisplayName);
        await submitNewWorkspaceEmpty(page);

        await expect
          .poll(() => {
            const workspaceId = parseWorkspaceIdFromPageUrl(page, serverId);
            return workspaceId && workspaceId !== seeded.workspaceA ? workspaceId : null;
          })
          .not.toBeNull();
        const createdWorkspaceId = parseWorkspaceIdFromPageUrl(page, serverId);
        if (!createdWorkspaceId) {
          throw new Error(`Expected browser to navigate to created workspace, got ${page.url()}`);
        }

        await expect
          .poll(() =>
            fetchWorkspaceStatuses(client, [
              seeded.workspaceA,
              seeded.workspaceB,
              createdWorkspaceId,
            ]),
          )
          .toMatchObject({
            [seeded.workspaceA]: "done",
            [seeded.workspaceB]: "done",
            [createdWorkspaceId]: "done",
          });

        for (const workspaceId of [seeded.workspaceB, createdWorkspaceId]) {
          await expectWorkspaceRowHasOnlyIndicator(page, {
            rowTestId: workspaceRowTestId(workspaceId, serverId),
            indicator: "done",
          });
        }
        await switchSidebarToStatusGrouping(page);
        for (const workspaceId of [seeded.workspaceB, createdWorkspaceId]) {
          await expectWorkspaceRowInStatusBucket(page, {
            rowTestId: workspaceRowTestId(workspaceId, serverId),
            bucket: "done",
          });
        }

        await expect
          .poll(() => getVisibleWorkspaceAgentTabIds(page), { timeout: 30_000 })
          .toEqual([]);

        await page.goto(buildHostWorkspaceRoute(serverId, seeded.workspaceA));
        await expect
          .poll(() => getVisibleWorkspaceAgentTabIds(page), { timeout: 30_000 })
          .toContain(`workspace-tab-agent_${LEGACY_AGENT_ID}`);
      } finally {
        await client.close().catch(() => undefined);
        await daemon.close();
        seeded.cleanup();
      }
    },
  );
});

test.describe("Workspace navigation regression", () => {
  test.describe.configure({ timeout: 240_000 });

  test("removes a foreign pinned agent when restoring a saved workspace layout", async ({
    page,
  }) => {
    const serverId = getServerId();
    const firstWorkspace = await seedWorkspace({
      repoPrefix: "workspace-owner-",
      title: "Original workspace",
    });
    const secondWorkspace = await seedWorkspace({
      repoPrefix: "workspace-restored-",
      title: "Restored workspace",
    });
    try {
      const firstAgent = await createMockIdleAgent(firstWorkspace.client, {
        cwd: firstWorkspace.repoPath,
        workspaceId: firstWorkspace.workspaceId,
        title: "Original workspace agent",
      });
      const secondAgent = await createMockIdleAgent(secondWorkspace.client, {
        cwd: secondWorkspace.repoPath,
        workspaceId: secondWorkspace.workspaceId,
        title: "Restored workspace agent",
      });
      await gotoAppShell(page);
      await openWorkspaceWithAgents(page, [firstAgent, secondAgent]);
      await seedForeignPinnedAgentTab(page, {
        serverId,
        workspaceId: secondWorkspace.workspaceId,
        agentId: firstAgent.id,
      });

      await page.reload();
      await waitForSidebarHydration(page);
      await waitForWorkspaceTabsVisible(page);
      await expectWorkspaceHeader(page, {
        title: secondWorkspace.workspaceName,
        subtitle: secondWorkspace.projectDisplayName,
      });
      await expectAgentAbsentFromWorkspaceLayout(page, {
        serverId,
        workspaceId: secondWorkspace.workspaceId,
        agentId: firstAgent.id,
      });
      await expectOnlyWorkspaceAgentTabsVisible(page, [secondAgent.id]);

      await switchWorkspaceViaSidebar({
        page,
        serverId,
        workspaceId: firstWorkspace.workspaceId,
      });
      await waitForWorkspaceTabsVisible(page);
      await expectOnlyWorkspaceAgentTabsVisible(page, [firstAgent.id]);
      const agents = await firstWorkspace.client.fetchAgents();
      expect(
        agents.entries.find(({ agent }) => agent.id === firstAgent.id)?.agent.workspaceId,
      ).toBe(firstWorkspace.workspaceId);
      expect(
        agents.entries.find(({ agent }) => agent.id === secondAgent.id)?.agent.workspaceId,
      ).toBe(secondWorkspace.workspaceId);
    } finally {
      await secondWorkspace.cleanup();
      await firstWorkspace.cleanup();
    }
  });

  test("keeps an offline notification on the agent route until the host connects", async ({
    page,
  }) => {
    const target = {
      serverId: "notification-offline-host",
      workspaceId: "notification-workspace",
      agentId: "notification-agent",
    };

    await gotoAppShell(page);
    await addOfflineHostAndReload(page, {
      serverId: target.serverId,
      label: "Notification Host",
    });
    await expect(
      page.getByTestId("sidebar-settings").filter({ visible: true }).first(),
    ).toBeVisible({
      timeout: 30_000,
    });

    await clickAgentNotification(page, target);

    await expectAppRoute(page, buildHostAgentDetailRoute(target.serverId, target.agentId), {
      timeout: 30_000,
    });
    await expect(page.getByTestId("agent-route-waiting-for-host")).toBeVisible();
    await expect(page.getByText(/Notification Host/).first()).toBeVisible();
  });

  test("cold agent targets hydrate their workspace without opening the compact sidebar", async ({
    page,
  }) => {
    const workspace = await seedWorkspace({ repoPrefix: "notification-cold-compact-" });
    try {
      const agent = await createMockIdleAgent(workspace.client, {
        cwd: workspace.repoPath,
        workspaceId: workspace.workspaceId,
        title: "Cold notification agent",
      });
      await page.setViewportSize({ width: 390, height: 844 });
      await gotoAppShell(page);
      await page.goto(buildHostAgentDetailRoute(getServerId(), agent.id));
      await expectAppRoute(page, buildHostWorkspaceRoute(getServerId(), workspace.workspaceId), {
        timeout: 30_000,
      });
      await expectComposerVisible(page);
    } finally {
      await workspace.cleanup();
    }
  });

  test("shows the New launcher after returning from settings and closing the last agent draft tab", async ({
    page,
    withWorkspace,
  }) => {
    const workspace = await withWorkspace({ prefix: "workspace-settings-back-tab-" });

    await workspace.navigateTo();
    await clickNewChat(page);
    await expect.poll(() => getVisibleDraftTabCount(page), { timeout: 30_000 }).toBe(1);

    await openSettings(page);
    await clickSettingsBackToWorkspace(page);
    await expect(page).toHaveURL(/\/workspace\//, { timeout: 30_000 });
    await expect.poll(() => getVisibleDraftTabCount(page), { timeout: 30_000 }).toBe(1);

    await closeFirstVisibleDraftTab(page);

    await expect.poll(() => getVisibleDraftTabCount(page), { timeout: 30_000 }).toBe(0);
    await expect(
      page
        .getByTestId("workspace-new-tab-panel")
        .getByRole("button", { name: "Agent", exact: true }),
    ).toBeVisible();
  });

  test("keeps the workspace rendered while reconnecting to the host", async ({ page }) => {
    const serverId = getServerId();
    const daemonGate = await installDaemonWebSocketGate(page);
    const workspace = await seedWorkspace({ repoPrefix: "workspace-reconnect-" });

    try {
      const agent = await createMockIdleAgent(workspace.client, {
        cwd: workspace.repoPath,
        workspaceId: workspace.workspaceId,
        title: `workspace-reconnect-${Date.now()}`,
      });

      await gotoAppShell(page);
      await waitForSidebarHydration(page);
      await page.goto(buildHostAgentDetailRoute(serverId, agent.id, agent.workspaceId));
      await page.waitForURL(
        (url) => url.pathname.includes("/workspace/") && !url.searchParams.has("open"),
        { timeout: 60_000 },
      );
      await expectWorkspaceHeader(page, {
        title: workspace.workspaceName,
        subtitle: workspace.projectDisplayName,
      });
      await waitForWorkspaceTabsVisible(page);
      await expectWorkspaceTabVisible(page, agent.id);
      await expectComposerVisible(page);
      await expectChatLoaded(page, agent.id);

      await daemonGate.drop();
      await daemonGate.waitForBlockedConnection();
      await expectReconnectingToastVisible(page);
      await expectWorkspaceHeader(page, {
        title: workspace.workspaceName,
        subtitle: workspace.projectDisplayName,
      });
      await waitForWorkspaceTabsVisible(page);
      await expectComposerVisible(page);
      await expectNoLoadingPane(page);

      const assertNoLoadingFlash = await observeNoLoadingWorkspacePane(page);
      daemonGate.restore();
      await expectReconnectingToastGone(page);
      await assertNoLoadingFlash();
      await expectWorkspaceHeader(page, {
        title: workspace.workspaceName,
        subtitle: workspace.projectDisplayName,
      });
      await waitForWorkspaceTabsVisible(page);
      await expectComposerVisible(page);
    } finally {
      daemonGate.restore();
      await workspace.cleanup();
    }
  });

  test("does not show reconnecting for an inactive host workspace", async ({ page }) => {
    const secondaryHost = await startIsolatedHostDaemon("inactive-reconnecting-host");
    const primaryWorkspace = await seedWorkspace({ repoPrefix: "active-reconnecting-host-" });
    const secondaryWorkspace = await seedWorkspace({
      repoPrefix: "inactive-reconnecting-host-",
      port: secondaryHost.port,
    });

    try {
      await Promise.all([
        createMockIdleAgent(primaryWorkspace.client, {
          cwd: primaryWorkspace.repoPath,
          workspaceId: primaryWorkspace.workspaceId,
          title: "Active host agent",
        }),
        createMockIdleAgent(secondaryWorkspace.client, {
          cwd: secondaryWorkspace.repoPath,
          workspaceId: secondaryWorkspace.workspaceId,
          title: "Inactive host agent",
        }),
      ]);

      const toasts = await recordPanelToasts(page);
      const waitForSecondarySocketClose = observePortWebSocketClose(page, secondaryHost.port);

      await gotoAppShell(page);
      await addConnectedHostAndReload(page, {
        serverId: secondaryHost.serverId,
        label: "Inactive host",
        port: secondaryHost.port,
      });
      await waitForWorkspaceInSidebar(page, {
        serverId: secondaryHost.serverId,
        workspaceId: secondaryWorkspace.workspaceId,
      });
      await switchWorkspaceViaSidebar({
        page,
        serverId: secondaryHost.serverId,
        workspaceId: secondaryWorkspace.workspaceId,
      });
      await waitForWorkspaceTabsVisible(page);
      await switchWorkspaceViaSidebar({
        page,
        serverId: getServerId(),
        workspaceId: primaryWorkspace.workspaceId,
      });
      await waitForWorkspaceTabsVisible(page);

      await secondaryHost.close();
      await waitForSecondarySocketClose();
      await page.getByTestId("sidebar-hosts-trigger").click();
      await expect(page.getByTestId(`sidebar-host-row-${secondaryHost.serverId}`)).toContainText(
        "Offline",
        { timeout: 30_000 },
      );
      await page.keyboard.press("Escape");
      await expectComposerVisible(page);

      await toasts.expectNeverShown("agent-reconnecting-toast");
      await expectReconnectingToastGone(page, { timeout: 100 });
    } finally {
      await secondaryHost.close();
      await secondaryWorkspace.cleanup();
      await primaryWorkspace.cleanup();
    }
  });

  test("cold offline workspace route gates the screen interior but keeps settings reachable", async ({
    page,
  }) => {
    const serverId = getServerId();

    await page.routeWebSocket(daemonWsRoutePattern(), async (ws) => {
      await ws.close({ code: 1008, reason: "Blocked cold offline workspace route test." });
    });

    await page.goto(buildHostWorkspaceRoute(serverId, "/tmp/paseo-missing-workspace"));

    await expectHostConnectingOrOffline(page);
    await expectMenuButtonVisible(page);
    await expectWorkspaceHeaderAbsent(page);
    await expectWorkspaceTabsAbsent(page);
    await openSettings(page);
    await expect(page).toHaveURL(/\/settings\/general$/);
  });

  test("cold workspace URL navigation and stale notification workspace preserve selection and tabs", async ({
    page,
  }) => {
    const serverId = getServerId();
    const firstWorkspace = await seedWorkspace({ repoPrefix: "workspace-nav-reg-a-" });
    const secondWorkspace = await seedWorkspace({ repoPrefix: "workspace-nav-reg-b-" });

    try {
      await test.step("cold workspace URL keeps sidebar workspace navigation functional", async () => {
        await page.goto(buildHostWorkspaceRoute(serverId, firstWorkspace.workspaceId));
        await waitForSidebarHydration(page);
        await expect(page).toHaveURL(
          buildHostWorkspaceRoute(serverId, firstWorkspace.workspaceId),
          {
            timeout: 30_000,
          },
        );

        const secondRow = page.getByTestId(
          workspaceRowTestId(secondWorkspace.workspaceId, serverId),
        );
        await expect(secondRow).toBeVisible({ timeout: 30_000 });
        await secondRow.click();

        await expect(page).toHaveURL(
          buildHostWorkspaceRoute(serverId, secondWorkspace.workspaceId),
          {
            timeout: 30_000,
          },
        );
      });

      const firstAgent = await createMockIdleAgent(firstWorkspace.client, {
        cwd: firstWorkspace.repoPath,
        workspaceId: firstWorkspace.workspaceId,
        title: `workspace-nav-a-${Date.now()}`,
      });
      const secondAgent = await createMockIdleAgent(secondWorkspace.client, {
        cwd: secondWorkspace.repoPath,
        workspaceId: secondWorkspace.workspaceId,
        title: `workspace-nav-b-${Date.now()}`,
      });

      await openWorkspaceWithAgents(page, [firstAgent, secondAgent]);

      const firstDeckEntry = workspaceDeckEntryLocator(page, serverId, firstWorkspace.workspaceId);
      const secondDeckEntry = workspaceDeckEntryLocator(
        page,
        serverId,
        secondWorkspace.workspaceId,
      );

      await test.step("switching between workspaces isolates deck entries and tabs", async () => {
        await switchWorkspaceViaSidebar({
          page,
          serverId,
          workspaceId: firstWorkspace.workspaceId,
        });
        await waitForWorkspaceTabsVisible(page);
        await expect(page).toHaveURL(
          buildHostWorkspaceRoute(serverId, firstWorkspace.workspaceId),
          {
            timeout: 30_000,
          },
        );
        await expectSidebarWorkspaceSelected({
          page,
          serverId,
          workspaceId: firstWorkspace.workspaceId,
        });
        await expectSidebarWorkspaceSelected({
          page,
          serverId,
          workspaceId: secondWorkspace.workspaceId,
          selected: false,
        });
        await expectWorkspaceHeader(page, {
          title: firstWorkspace.workspaceName,
          subtitle: firstWorkspace.projectDisplayName,
        });
        await expectWorkspaceTabVisible(page, firstAgent.id);
        await expectWorkspaceTabHidden(page, secondAgent.id);
        await expectOnlyWorkspaceAgentTabsVisible(page, [firstAgent.id]);
        await expect(getVisibleWorkspaceAgentTabIds(page)).resolves.toEqual([
          `workspace-tab-agent_${firstAgent.id}`,
        ]);
        await expect(firstDeckEntry).toBeVisible({ timeout: 30_000 });

        await switchWorkspaceViaSidebar({
          page,
          serverId,
          workspaceId: secondWorkspace.workspaceId,
        });
        await waitForWorkspaceTabsVisible(page);
        await expect(page).toHaveURL(
          buildHostWorkspaceRoute(serverId, secondWorkspace.workspaceId),
          {
            timeout: 30_000,
          },
        );
        await expectSidebarWorkspaceSelected({
          page,
          serverId,
          workspaceId: secondWorkspace.workspaceId,
        });
        await expectSidebarWorkspaceSelected({
          page,
          serverId,
          workspaceId: firstWorkspace.workspaceId,
          selected: false,
        });
        await expectWorkspaceHeader(page, {
          title: secondWorkspace.workspaceName,
          subtitle: secondWorkspace.projectDisplayName,
        });
        await expectWorkspaceTabVisible(page, secondAgent.id);
        await expectWorkspaceTabHidden(page, firstAgent.id);
        await expectOnlyWorkspaceAgentTabsVisible(page, [secondAgent.id]);
        await expect(getVisibleWorkspaceAgentTabIds(page)).resolves.toEqual([
          `workspace-tab-agent_${secondAgent.id}`,
        ]);
        await expect(firstDeckEntry).toBeAttached();
        await expect(firstDeckEntry).toBeHidden();
        await expect(secondDeckEntry).toBeVisible({ timeout: 30_000 });
        await expectWorkspaceDeckEntryCount(page, 2);
      });

      await test.step("stale notification keeps the active workspace selected and tabs isolated across reload", async () => {
        await clickAgentNotification(page, {
          agentId: secondAgent.id,
          serverId,
          workspaceId: firstWorkspace.workspaceId,
        });
        await waitForWorkspaceTabsVisible(page);
        await expect(page).toHaveURL(
          buildHostWorkspaceRoute(serverId, secondWorkspace.workspaceId),
          {
            timeout: 30_000,
          },
        );
        await expect(secondDeckEntry).toBeVisible({ timeout: 30_000 });
        await expectWorkspaceTabVisible(page, secondAgent.id);
        await expectWorkspaceTabHidden(page, firstAgent.id);
        await expectOnlyWorkspaceAgentTabsVisible(page, [secondAgent.id]);
        await expect(firstDeckEntry).toBeAttached();
        await expect(firstDeckEntry).toBeHidden();
        await expectWorkspaceDeckEntryCount(page, 2);

        await switchWorkspaceViaSidebar({
          page,
          serverId,
          workspaceId: firstWorkspace.workspaceId,
        });
        await waitForWorkspaceTabsVisible(page);
        await expect(page).toHaveURL(
          buildHostWorkspaceRoute(serverId, firstWorkspace.workspaceId),
          {
            timeout: 30_000,
          },
        );
        await expect(firstDeckEntry).toBeVisible({ timeout: 30_000 });
        await expect(secondDeckEntry).toBeAttached();
        await expect(secondDeckEntry).toBeHidden();
        await expectWorkspaceDeckEntryCount(page, 2);

        await expectAgentAbsentFromWorkspaceLayout(page, {
          serverId,
          workspaceId: firstWorkspace.workspaceId,
          agentId: secondAgent.id,
        });
        await openWorkspaceTabUrl(
          page,
          buildHostWorkspaceOpenRoute(
            serverId,
            firstWorkspace.workspaceId,
            `agent:${firstAgent.id}`,
          ),
        );
        await expectWorkspaceTabVisible(page, firstAgent.id);
        await expectAgentAbsentFromWorkspaceLayout(page, {
          serverId,
          workspaceId: secondWorkspace.workspaceId,
          agentId: firstAgent.id,
        });

        await page.reload();
        await waitForSidebarHydration(page);
        await waitForWorkspaceTabsVisible(page);
        await expect(page).toHaveURL(
          buildHostWorkspaceRoute(serverId, firstWorkspace.workspaceId),
          {
            timeout: 30_000,
          },
        );
        await expectSidebarWorkspaceSelected({
          page,
          serverId,
          workspaceId: firstWorkspace.workspaceId,
        });
        await expectWorkspaceHeader(page, {
          title: firstWorkspace.workspaceName,
          subtitle: firstWorkspace.projectDisplayName,
        });
        await expectWorkspaceTabVisible(page, firstAgent.id);
        await expectWorkspaceTabHidden(page, secondAgent.id);
        await expectOnlyWorkspaceAgentTabsVisible(page, [firstAgent.id]);
        await expect(getVisibleWorkspaceAgentTabIds(page)).resolves.toEqual([
          `workspace-tab-agent_${firstAgent.id}`,
        ]);
      });
    } finally {
      await secondWorkspace.cleanup();
      await firstWorkspace.cleanup();
    }
  });

  test("keeps target workspace and root layout mounted when history.go popstate is delayed", async ({
    page,
  }) => {
    const serverId = getServerId();
    const firstWorkspace = await seedWorkspace({
      repoPrefix: "delayed-popstate-a-",
      title: "Delayed popstate workspace A",
    });
    const secondWorkspace = await seedWorkspace({
      repoPrefix: "delayed-popstate-b-",
      title: "Delayed popstate workspace B",
    });
    const newWorkspaceClient = await connectNewWorkspaceDaemonClient({ ownProjects: false });
    let createdWorkspaceDirectory: string | undefined;

    try {
      const firstAgent = await createMockIdleAgent(firstWorkspace.client, {
        cwd: firstWorkspace.repoPath,
        workspaceId: firstWorkspace.workspaceId,
        title: `delayed-popstate-agent-a-${Date.now()}`,
      });
      const secondAgent = await createMockIdleAgent(secondWorkspace.client, {
        cwd: secondWorkspace.repoPath,
        workspaceId: secondWorkspace.workspaceId,
        title: `delayed-popstate-agent-b-${Date.now()}`,
      });

      await delayBrowserHistoryGo(page, 250);
      await gotoAppShell(page);
      await waitForSidebarHydration(page);
      await openWorkspaceWithAgents(page, [firstAgent, secondAgent]);

      await switchWorkspaceViaSidebar({
        page,
        serverId,
        workspaceId: firstWorkspace.workspaceId,
      });
      await waitForWorkspaceTabsVisible(page);
      await markRootLayoutNode(page);

      await test.step("Schedules -> workspace B stays on workspace B without remounting root layout", async () => {
        await page.getByTestId("sidebar-schedules").click();
        await expect(page).toHaveURL(/\/schedules$/, { timeout: 30_000 });
        await beginWorkspaceRouteObservation(page);
        await switchWorkspaceViaSidebar({
          page,
          serverId,
          workspaceId: secondWorkspace.workspaceId,
        });
        await expectAppRoute(page, buildHostWorkspaceRoute(serverId, secondWorkspace.workspaceId), {
          timeout: 30_000,
        });
        await expectWorkspaceHeader(page, {
          title: secondWorkspace.workspaceName,
          subtitle: secondWorkspace.projectDisplayName,
        });
        await expectRouteStaysOnWorkspace(page, {
          serverId,
          workspaceId: secondWorkspace.workspaceId,
        });
        await expectRootLayoutUnbroken(page);
      });

      let createdWorkspaceId: string | undefined;

      await test.step("/new -> create workspace stays on new workspace above 1000ms wait without remounting root layout", async () => {
        await setBrowserHistoryGoDelay(page, 1_200);
        await openNewWorkspaceComposer(page, secondWorkspace);
        await beginWorkspaceRouteObservation(page);
        await submitNewWorkspaceEmpty(page);
        const created = await assertNewWorkspaceSidebarAndHeader(page, {
          serverId,
          client: newWorkspaceClient,
          previousWorkspaceId: secondWorkspace.workspaceId,
          projectDisplayName: secondWorkspace.projectDisplayName,
        });
        createdWorkspaceId = created.workspaceId;
        createdWorkspaceDirectory = created.workspaceDirectory;
        await expectRouteStaysOnWorkspace(page, {
          serverId,
          workspaceId: created.workspaceId,
        });
        await expectRootLayoutUnbroken(page);
      });

      await test.step("genuine browser Back navigates cleanly after late popstate arrival", async () => {
        await page.getByTestId("sidebar-schedules").click();
        await expect(page).toHaveURL(/\/schedules$/, { timeout: 30_000 });
        await page.goBack();
        await expectAppRoute(page, buildHostWorkspaceRoute(serverId, createdWorkspaceId!), {
          timeout: 30_000,
        });
        await expectRootLayoutUnbroken(page);
      });

      await test.step("legacy /sessions and host /sessions routes redirect without an error or blank screen", async () => {
        for (const legacyRoute of ["/sessions", `/h/${serverId}/sessions`]) {
          await page.goto(legacyRoute);
          await expect(page).not.toHaveURL(/\/sessions$/);
          await expect(page.getByText("Unmatched Route")).toHaveCount(0);
          await expectAppRoute(page, buildHostWorkspaceRoute(serverId, createdWorkspaceId!), {
            timeout: 30_000,
          });
        }
      });
    } finally {
      if (createdWorkspaceDirectory) {
        await archiveWorkspaceFromDaemon(newWorkspaceClient, createdWorkspaceDirectory).catch(
          () => undefined,
        );
      }
      await newWorkspaceClient.close().catch(() => undefined);
      await secondWorkspace.cleanup();
      await firstWorkspace.cleanup();
    }
  });
});

test.describe("Updates to agents in other workspaces", () => {
  let open: SeededWorkspace;
  let other: SeededWorkspace;

  test.afterEach(async () => {
    await open?.cleanup();
    await other?.cleanup();
  });

  test("do not re-render the open workspace screen", async ({ page }) => {
    open = await seedWorkspace({ repoPrefix: "unrelated-update-open-", title: "Open" });
    other = await seedWorkspace({ repoPrefix: "unrelated-update-other-", title: "Other" });
    const openAgent = await createMockIdleAgent(open.client, {
      cwd: open.repoPath,
      workspaceId: open.workspaceId,
      title: "Open agent",
    });
    const otherAgent = await createMockIdleAgent(other.client, {
      cwd: other.repoPath,
      workspaceId: other.workspaceId,
      title: "Other agent",
    });
    await open.client.sendAgentMessage(openAgent.id, "Open baseline ready");
    await open.client.waitForFinish(openAgent.id, 30_000);

    const gate = await installDaemonWebSocketGate(page);
    await recordReactRenders(page);
    await openAgentRoute(page, { workspaceId: open.workspaceId, agentId: openAgent.id });
    await gate.waitForServerMessage("fetch_agent_timeline_response");
    await waitForSidebarHydration(page);
    await expectWorkspaceTabVisible(page, openAgent.id);
    await expect(page.getByText("Open baseline ready").first()).toBeVisible({ timeout: 30_000 });
    await expectComposerEditable(page);
    await expect(page.getByTestId("agent-loading").filter({ visible: true })).toHaveCount(0);
    await expect(page.getByTestId("agent-initial-fill").filter({ visible: true })).toHaveCount(0);
    await waitForTwoAnimationFrames(page);
    await resetReactRenders(page);

    await other.client.sendAgentMessage(otherAgent.id, "update");
    await other.client.waitForFinish(otherAgent.id, 60_000);
    await expect
      .poll(async () => (await readReactRenders(page)).FaviconStatusSync ?? 0)
      .toBeGreaterThan(0);

    const renders = await readReactRenders(page);
    expect(renders.WorkspaceScreenContent ?? 0).toBe(0);
  });
});
