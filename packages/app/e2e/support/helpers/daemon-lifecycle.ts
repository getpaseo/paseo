import { execFile } from "node:child_process";
import { readFile, readdir, writeFile } from "node:fs/promises";
import path from "node:path";
import { promisify } from "node:util";
import { expect, type Page } from "@playwright/test";
import type { DaemonClient } from "@getpaseo/client/internal/daemon-client";
import { connectDaemonClient } from "./daemon-client-loader";
import { gotoAppShell, openSettings } from "./app";
import { submitMessageWithButton } from "./composer";
import { buildCreateAgentPreferences, buildSeededHost } from "./daemon-registry";
import { buildAgentRoute } from "./mock-agent";
import { openHostSection, openSettingsHost, seedSavedSettingsHosts } from "./settings";
import { waitForSidebarHydration } from "./workspace-ui";
import type { IsolatedHostDaemon } from "./isolated-host-daemon";

export async function openDaemonOverview(page: Page, daemon: IsolatedHostDaemon) {
  await seedSavedSettingsHosts(page, [
    { serverId: daemon.serverId, label: "Lifecycle host", endpoint: `127.0.0.1:${daemon.port}` },
  ]);
  await page.reload();
  await openSettings(page);
  await openSettingsHost(page, daemon.serverId);
  await openHostSection(page, daemon.serverId, "daemon");
}

export async function restartDaemonInSettings(
  page: Page,
  options: { closeTerminals?: boolean } = {},
) {
  const button = page.getByRole("button", {
    name: options.closeTerminals ? "Restart and close terminals" : "Restart",
    exact: true,
  });
  await expect(button).toBeEnabled();
  page.once("dialog", (dialog) => dialog.accept());
  await button.click();
  await expect(page.getByRole("button", { name: "Restarting...", exact: true })).toBeDisabled();
}

// The app reads the replacement worker only after it reconnects. Reconnect attempts back off
// (1.5 s doubling to a 30 s cap), so the result can trail a ready worker by up to 30 s.
export const DAEMON_RESTART_TIMEOUT_MS = 75_000;

export async function expectDaemonRestartFailed(page: Page, text: string) {
  const error = page.getByTestId("host-page-restart-error");
  await expect(error).toBeVisible({ timeout: DAEMON_RESTART_TIMEOUT_MS });
  await expect(error).toContainText(text);
  await expect(page.getByRole("button", { name: "Restart", exact: true })).toBeEnabled();
}

export async function expectDaemonRestartComplete(page: Page) {
  await expect(page.getByRole("button", { name: "Restart", exact: true })).toBeEnabled({
    timeout: DAEMON_RESTART_TIMEOUT_MS,
  });
}

export async function readWorkerPid(daemon: IsolatedHostDaemon): Promise<number> {
  const client = await connectDaemonClient<DaemonClient>({
    port: daemon.port,
    clientIdPrefix: "lifecycle-observer",
  });
  try {
    return (await client.getDaemonStatus()).pid;
  } finally {
    await client.close();
  }
}

/** Opens a terminal on the isolated daemon that runs a long-lived program. */
export async function openLongLivedTerminal(daemon: IsolatedHostDaemon): Promise<string> {
  const client = await connectDaemonClient<DaemonClient>({
    port: daemon.port,
    clientIdPrefix: "lifecycle-terminal",
  });
  try {
    const workspace = await client.createWorkspace({
      source: { kind: "directory", path: daemon.paseoHome },
      title: "lifecycle",
    });
    if (!workspace.workspace) throw new Error(workspace.error ?? "Workspace creation failed");
    const created = await client.createTerminal(daemon.paseoHome, "lifecycle", undefined, {
      workspaceId: workspace.workspace.id,
      command: process.execPath,
      args: ["-e", "setInterval(() => {}, 1e9)"],
    });
    if (!created.terminal) throw new Error(created.error ?? "Terminal creation failed");
    return created.terminal.id;
  } finally {
    await client.close();
  }
}

export async function listTerminalIds(daemon: IsolatedHostDaemon): Promise<string[]> {
  const client = await connectDaemonClient<DaemonClient>({
    port: daemon.port,
    clientIdPrefix: "lifecycle-terminals",
  });
  try {
    return (await client.listTerminals()).terminals.map((terminal) => terminal.id);
  } finally {
    await client.close();
  }
}

const execFileAsync = promisify(execFile);

async function processState(pid: number): Promise<string> {
  const { stdout } = await execFileAsync("ps", ["-o", `stat=`, "-p", String(pid)], {
    env: { ...process.env, LC_ALL: "C" },
  });
  return stdout.trim();
}

/** Fault injection and liveness checks for the isolated daemon cleanup journey. */
export function suspendDaemonProcess(pid: number): void {
  process.kill(pid, "SIGSTOP");
}

export function resumeDaemonProcess(pid: number): void {
  try {
    process.kill(pid, "SIGCONT");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ESRCH") throw error;
  }
}

export async function daemonProcessCanWrite(pid: number): Promise<boolean> {
  try {
    const state = await processState(pid);
    return state.length > 0 && !state.startsWith("Z");
  } catch (error) {
    if ((error as { code?: unknown }).code === 1) return false;
    throw error;
  }
}

export async function readTerminalProcessIds(daemon: IsolatedHostDaemon): Promise<number[]> {
  const directory = path.join(daemon.paseoHome, "terminal-worker");
  const records = await Promise.all(
    (await readdir(directory))
      .filter((name) => name.endsWith(".json"))
      .map(async (name) => {
        const record = JSON.parse(await readFile(path.join(directory, name), "utf8")) as {
          pid: number;
          terminals: Array<{ pid: number }>;
        };
        return [record.pid].concat(record.terminals.map((terminal) => terminal.pid));
      }),
  );
  return records.flat();
}

export interface RestartedIdleChatsFixture {
  workspaceId: string;
  persistedMockAgentId: string;
  legacyOpenCodeAgentId: string;
}

/**
 * Seeds two settled mock chats on an isolated host daemon so both have real persisted Paseo
 * timelines before the daemon is stopped and restarted.
 */
export async function seedIdleChatsForRestart(
  daemon: IsolatedHostDaemon,
): Promise<RestartedIdleChatsFixture> {
  const client = await connectDaemonClient<DaemonClient>({
    port: daemon.port,
    clientIdPrefix: "lifecycle-idle-modes",
  });
  try {
    const workspace = await client.createWorkspace({
      source: { kind: "directory", path: daemon.paseoHome },
      title: "idle-modes",
    });
    if (!workspace.workspace) throw new Error(workspace.error ?? "Workspace creation failed");

    const agent = await client.createAgent({
      provider: "mock",
      cwd: daemon.paseoHome,
      workspaceId: workspace.workspace.id,
      title: "Idle Mock Chat",
      modeId: "load-test",
      model: "e2e-fast-stream",
    });
    await client.sendMessage(agent.id, "seed idle turn");
    await client.waitForFinish(agent.id, 15_000);

    const legacySeed = await client.createAgent({
      provider: "mock",
      cwd: daemon.paseoHome,
      workspaceId: workspace.workspace.id,
      title: "Legacy OpenCode Chat",
      modeId: "load-test",
      model: "e2e-fast-stream",
    });
    await client.sendMessage(legacySeed.id, "seed legacy opencode turn");
    await client.waitForFinish(legacySeed.id, 15_000);

    return {
      workspaceId: workspace.workspace.id,
      persistedMockAgentId: agent.id,
      legacyOpenCodeAgentId: legacySeed.id,
    };
  } finally {
    await client.close();
  }
}

/**
 * Rewrites a stopped daemon's persisted agent JSON into a pre-fix legacy OpenCode record
 * (without `availableModes`), keeping its stored Paseo timeline intact so reopening it reads
 * history without starting the OpenCode CLI.
 */
export async function rewriteRecordAsLegacyOpenCode(
  paseoHome: string,
  agentId: string,
): Promise<void> {
  const agentsRoot = path.join(paseoHome, "agents");
  const projectDirs = await readdir(agentsRoot, { withFileTypes: true });
  let recordPath: string | null = null;
  for (const dir of projectDirs) {
    if (!dir.isDirectory()) continue;
    const entries = await readdir(path.join(agentsRoot, dir.name));
    if (entries.includes(`${agentId}.json`)) {
      recordPath = path.join(agentsRoot, dir.name, `${agentId}.json`);
      break;
    }
  }
  if (!recordPath) {
    throw new Error(`Persisted record not found for ${agentId}`);
  }

  const record = JSON.parse(await readFile(recordPath, "utf8")) as Record<string, unknown>;
  delete record.availableModes;
  record.provider = "opencode";
  record.lastStatus = "idle";
  record.lastModeId = "plan";
  record.config = { modeId: "plan", model: "openai/gpt-5" };
  record.persistence = { provider: "opencode", sessionId: "legacy-oc-session" };
  await writeFile(recordPath, `${JSON.stringify(record, null, 2)}\n`);
}

export async function connectAppToIsolatedDaemon(page: Page, daemon: IsolatedHostDaemon) {
  const nowIso = new Date().toISOString();
  await page.addInitScript(
    ({ host, preferences }) => {
      localStorage.setItem("@paseo:e2e", "1");
      localStorage.setItem("@paseo:daemon-registry", JSON.stringify([host]));
      localStorage.removeItem("@paseo:settings");
      localStorage.setItem("@paseo:create-agent-preferences", JSON.stringify(preferences));
    },
    {
      host: buildSeededHost({
        serverId: daemon.serverId,
        endpoint: `127.0.0.1:${daemon.port}`,
        label: "Lifecycle host",
        nowIso,
      }),
      preferences: buildCreateAgentPreferences(),
    },
  );
  await gotoAppShell(page);
  await waitForSidebarHydration(page);
}

export async function openIsolatedDaemonAgent(
  page: Page,
  daemon: IsolatedHostDaemon,
  input: { workspaceId: string; agentId: string },
) {
  await page.goto(buildAgentRoute(input.workspaceId, input.agentId, daemon.serverId), {
    waitUntil: "commit",
  });
  await page.waitForURL(
    (url) => url.pathname.includes("/workspace/") && !url.searchParams.has("open"),
    { timeout: 60_000, waitUntil: "commit" },
  );
}

export function modePickerButton(page: Page, modeLabel: string) {
  return page.getByRole("button", { name: `Select agent mode (${modeLabel})`, exact: true });
}

export async function openModePickerAndSelect(page: Page, currentLabel: string, nextLabel: string) {
  await modePickerButton(page, currentLabel).click();
  const option = page.getByRole("option", { name: nextLabel, exact: true });
  await expect(option).toBeVisible();
  await option.click();
  await expect(modePickerButton(page, nextLabel)).toBeVisible({ timeout: 15_000 });
}

export async function sendPromptAndWaitForIdle(
  page: Page,
  daemon: IsolatedHostDaemon,
  agentId: string,
  text: string,
): Promise<string | null> {
  const client = await connectDaemonClient<DaemonClient>({
    port: daemon.port,
    clientIdPrefix: "lifecycle-turn-check",
  });
  try {
    const before = (await client.fetchAgent(agentId))?.agent.lastUserMessageAt ?? null;
    await submitMessageWithButton(page, text);
    let finalMode: string | null = null;
    await expect
      .poll(
        async () => {
          const snapshot = (await client.fetchAgent(agentId))?.agent;
          if (!snapshot || snapshot.lastUserMessageAt === before) return null;
          if (snapshot.status !== "idle") return null;
          finalMode = snapshot.currentModeId ?? null;
          return true;
        },
        { timeout: 20_000 },
      )
      .toBe(true);
    return finalMode;
  } finally {
    await client.close();
  }
}
