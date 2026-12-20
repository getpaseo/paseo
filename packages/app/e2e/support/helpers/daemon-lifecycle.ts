import { execFile } from "node:child_process";
import { readFile, readdir } from "node:fs/promises";
import path from "node:path";
import { promisify } from "node:util";
import { expect, type Page } from "@playwright/test";
import type { DaemonClient } from "@getpaseo/client/internal/daemon-client";
import { connectDaemonClient } from "./daemon-client-loader";
import { openSettings } from "./app";
import { openHostSection, openSettingsHost, seedSavedSettingsHosts } from "./settings";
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
