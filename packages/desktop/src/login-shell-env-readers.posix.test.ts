import { EventEmitter } from "node:events";
import { existsSync, readFileSync } from "node:fs";
import { chmod, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { hostname, tmpdir } from "node:os";
import path from "node:path";
import type { WebContents } from "electron";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { createDaemonCommandHandlers } from "./daemon/daemon-manager";
import { registerTransportWindow } from "./daemon/local-transport";
import { createDesktopAttachmentManager } from "./features/attachments";
import { registerEditorTargetHandlers } from "./features/editor-targets/ipc";
import { openTunnelWireConnection } from "./features/browser-proxy/internal/tunnel-transport";
import { createSystemOutputMuteController } from "./features/output-mute";
import { ensurePathInShellRc } from "./integrations/cli-install/shell-rc";
import { loginShellEnv } from "./login-shell-env";

const electron = vi.hoisted(() => ({ userData: "" }));

vi.mock("electron", () => ({
  app: { getPath: () => electron.userData, getVersion: () => "1.2.3", isPackaged: false },
  ipcMain: { handle: () => undefined },
  powerMonitor: {},
  shell: {},
}));
vi.mock("electron-log/main", () => ({ default: { info: vi.fn(), warn: vi.fn() } }));

// The real entrypoint needs a built CLI. This one reports the environment it was given.
vi.mock("./daemon/cli/entrypoints.js", () => ({
  resolveExternalCliEntrypoint: () => ({
    entryPath: path.join(electron.userData, "cli.cjs"),
    execArgv: [],
  }),
}));

const WINDOW_ID = 1;

/**
 * The user's shell startup files set PASEO_HOME and add a directory to PATH. Every reader here is
 * called while that shell is still running, so one that does not wait uses the wrong home or
 * cannot find its command.
 */
describe.skipIf(process.platform === "win32")("main process readers of a slow login shell", () => {
  const originalEnv = { ...process.env };
  let root: string;
  let defaultHome: string;
  let customHome: string;
  let toolsDir: string;
  let shellPath: string;

  async function writeExecutable(file: string, contents: string): Promise<void> {
    await writeFile(file, contents);
    await chmod(file, 0o755);
  }

  async function writeAttachment(home: string, name: string): Promise<string> {
    const file = path.join(home, "desktop-attachments", name);
    await mkdir(path.dirname(file), { recursive: true });
    await writeFile(file, name);
    return file;
  }

  async function finishShell(): Promise<void> {
    await writeFile(path.join(root, "finish"), "");
    await loginShellEnv.whenReady();
  }

  const context = { senderWebContentsId: WINDOW_ID };

  beforeAll(async () => {
    // Loaded here so that the lazy import cannot outlast the shell and hide a missing wait.
    await import("./features/editor-targets/handlers");
    root = await mkdtemp(path.join(tmpdir(), "paseo-login-shell-readers-"));
    defaultHome = path.join(root, ".paseo");
    customHome = path.join(root, "custom-home");
    toolsDir = path.join(root, "tools");
    shellPath = `${toolsDir}:${path.join(root, ".local", "bin")}:/usr/bin:/bin`;
    electron.userData = path.join(root, "user-data");
    for (const directory of [defaultHome, customHome, toolsDir, electron.userData]) {
      await mkdir(directory);
    }
    await writeFile(
      path.join(customHome, "paseo.pid"),
      JSON.stringify({
        pid: process.pid,
        startedAt: new Date().toISOString(),
        hostname: hostname(),
        uid: process.getuid?.() ?? 0,
        listen: "127.0.0.1:6799",
      }),
    );
    await writeFile(
      path.join(electron.userData, "cli.cjs"),
      `const home = process.argv[process.argv.indexOf("--home") + 1];
       console.log(JSON.stringify({ localDaemon: "running", serverId: home, listen: process.env.PATH }));`,
    );
    for (const tool of ["ssh", "wpctl", "code"]) {
      await writeExecutable(
        path.join(toolsDir, tool),
        `#!/bin/sh\necho ran >> "${root}/${tool}-runs"\n`,
      );
    }
    // Named bash so that installing the CLI would edit ~/.bashrc if it missed this shell's PATH.
    const shell = path.join(root, "bash");
    await writeExecutable(
      shell,
      `#!/bin/sh
for command; do :; done
while [ ! -e "${root}/finish" ]; do sleep 0.02; done
PASEO_HOME="${customHome}" PATH="${shellPath}" exec /bin/sh -c "$command"
`,
    );
    delete process.env.PASEO_HOME;
    process.env.HOME = root;
    process.env.SHELL = shell;
    process.env.PATH = "/usr/bin:/bin";
    loginShellEnv.start();
  });

  afterAll(async () => {
    loginShellEnv.cancel();
    for (const key of Object.keys(process.env)) delete process.env[key];
    Object.assign(process.env, originalEnv);
    await rm(root, { recursive: true, force: true });
  });

  it("use the home and PATH that shell sets", async () => {
    const commands = createDaemonCommandHandlers({
      outputMute: createSystemOutputMuteController({ platform: "linux", warn: () => undefined }),
    });
    const attachmentInDefaultHome = await writeAttachment(defaultHome, "keep-me.png");
    const unreferencedAttachment = await writeAttachment(customHome, "unreferenced.png");
    const transportErrors: unknown[] = [];
    const contents = Object.assign(new EventEmitter(), {
      id: WINDOW_ID,
      send: (_channel: string, payload: unknown) => transportErrors.push(payload),
    });
    registerTransportWindow(contents as unknown as WebContents);
    const editorHandlers = new Map<string, (event: unknown, payload?: unknown) => unknown>();
    registerEditorTargetHandlers({
      ipc: { handle: (channel, handler) => editorHandlers.set(channel, handler) },
    });

    const attachments = createDesktopAttachmentManager();
    const deletedForClosedWindow = attachments.garbageCollectManagedAttachmentFiles({}, 2);

    // Settings and runtime info answer while the shell still runs.
    await commands.get_desktop_settings();
    expect(commands.desktop_get_runtime_info()).toMatchObject({ appVersion: expect.any(String) });
    expect(process.env.PASEO_HOME).toBeUndefined();
    // A window that closes while its report waits must not count as "nothing is referenced".
    attachments.unregisterWindow(2);

    const deleted = commands.garbage_collect_attachment_files({ referencedIds: [] }, context);
    const started = commands.start_desktop_daemon();
    const status = commands.desktop_daemon_status();
    const logs = commands.desktop_daemon_logs();
    const cliStatus = commands.cli_daemon_status();
    const muted = commands.set_output_mute_desired({ muted: true }, context);
    const editors = editorHandlers.get("paseo:editor:listTargets")?.({}, {});
    commands.open_local_daemon_transport(
      { sessionId: "ssh-session", target: { transportType: "ssh", host: "example.test" } },
      context,
    );
    const tunnel = openTunnelWireConnection({ target: "ssh://example.test", ticket: "ticket" });
    const tunnelFailed = expect(tunnel).rejects.toThrow();
    const shellRc = ensurePathInShellRc();
    await finishShell();

    await expect(deletedForClosedWindow).resolves.toBe(0);
    await expect(deleted).resolves.toBe(1);
    expect(existsSync(unreferencedAttachment)).toBe(false);
    expect(existsSync(attachmentInDefaultHome)).toBe(true);

    const runningInCustomHome = {
      status: "running",
      home: customHome,
      serverId: customHome,
      listen: shellPath,
    };
    await expect(started).resolves.toMatchObject(runningInCustomHome);
    await expect(status).resolves.toMatchObject(runningInCustomHome);
    await expect(cliStatus).resolves.toContain(customHome);
    await expect(logs).resolves.toMatchObject({ logPath: path.join(customHome, "daemon.log") });

    await expect(editors).resolves.toContainEqual(expect.objectContaining({ id: "vscode" }));
    await muted;
    expect(existsSync(path.join(root, "wpctl-runs"))).toBe(true);
    await vi.waitFor(() => expect(transportErrors).toHaveLength(1));
    await tunnelFailed;
    expect(readFileSync(path.join(root, "ssh-runs"), "utf8")).toBe("ran\nran\n");
    await expect(shellRc).resolves.toEqual({ shellUpdated: false });
  });
});
