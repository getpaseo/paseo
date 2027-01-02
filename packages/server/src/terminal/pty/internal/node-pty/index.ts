import * as defaultNodePty from "node-pty";
import { signalProcessTree, type TreeKillTarget } from "../../../../utils/tree-kill.js";
import { createPty, type PtyBackend } from "../lifecycle.js";
import { assertPosixCommandExecutable, prepareNodePtySpawnCommand } from "./spawn-command.js";
import { ensureNodePtySpawnHelperExecutable } from "./spawn-helper.js";

const WINDOWS_PTY_START_POLL_MS = 10;
// Slightly above node-pty's patched 30s Windows ConPTY connection timeout so a permanently
// wedged spawn whose error bypassed onExit cannot poll forever.
const WINDOWS_PTY_START_MAX_POLL_MS = 35_000;

export interface NodePtySpawnOptions {
  name?: string;
  cols?: number;
  rows?: number;
  cwd?: string;
  env?: Record<string, string>;
  useConptyDll?: boolean;
}

export interface NodePtyHandle {
  readonly pid: number;
  readonly _agent?: { innerPid?: number };
  onData(listener: (data: string) => void): unknown;
  onExit(listener: (event: { exitCode: number; signal?: number }) => void): unknown;
  write(data: string): void;
  resize(cols: number, rows: number): void;
  kill(signal?: string): void;
}

export interface NodePtyModule {
  spawn(file: string, args: string[] | string, options: NodePtySpawnOptions): NodePtyHandle;
}

export interface CreateNodePtyBackendOptions {
  /** Override the platform (defaults to `process.platform`). */
  platform?: NodeJS.Platform;
  /** Override `node-pty` module (for unit testing without mocking globals). */
  nodePty?: NodePtyModule;
  /** Override tree-kill helper (for unit testing). */
  signalTree?: (target: TreeKillTarget, signal: NodeJS.Signals) => Promise<void>;
  /** Override POSIX ENOENT pre-check (for unit testing with synthetic commands). */
  checkPosixExecutable?: (command: string, cwd: string, env: Record<string, string>) => void;
  /** Override macOS spawn-helper hardening hook (for unit testing). */
  ensureSpawnHelper?: () => void;
  /** Override Windows ConPTY pid poll timing (for unit testing). */
  windowsStartPollMs?: number;
  windowsStartMaxPollMs?: number;
}

function readPositiveNodePtyPid(ptyProcess: NodePtyHandle): number | null {
  if (ptyProcess.pid > 0) {
    return ptyProcess.pid;
  }
  const innerPid = ptyProcess._agent?.innerPid;
  return typeof innerPid === "number" && innerPid > 0 ? innerPid : null;
}

export function createNodePtyBackend(options: CreateNodePtyBackendOptions = {}): PtyBackend {
  const platform = options.platform ?? process.platform;
  const windows = platform === "win32";
  const nodePty: NodePtyModule = options.nodePty ?? defaultNodePty;
  const signalTree = options.signalTree ?? signalProcessTree;
  const checkPosixExecutable = options.checkPosixExecutable ?? assertPosixCommandExecutable;
  const ensureSpawnHelper =
    options.ensureSpawnHelper ?? (() => ensureNodePtySpawnHelperExecutable({ platform }));
  const windowsStartPollMs = options.windowsStartPollMs ?? WINDOWS_PTY_START_POLL_MS;
  const windowsStartMaxPollMs = options.windowsStartMaxPollMs ?? WINDOWS_PTY_START_MAX_POLL_MS;

  // Instance-scoped so multiple backends in the same process never share mutable global state.
  let spawnHelperChecked = false;

  return {
    keepsOwnScreen: windows,
    spawn(request) {
      if (!spawnHelperChecked) {
        ensureSpawnHelper();
        spawnHelperChecked = true;
      }

      if (!windows) {
        checkPosixExecutable(request.command, request.cwd, request.env);
      }

      const prepared = prepareNodePtySpawnCommand(
        request.command,
        request.args,
        request.env,
        platform,
      );

      return createPty(request, (events) => {
        const spawnOptions: NodePtySpawnOptions = {
          name: "xterm-256color",
          cols: request.cols,
          rows: request.rows,
          cwd: request.cwd,
          env: request.env,
          // Two invariants depend on `useConptyDll: true` on Windows:
          // 1. Inbox conhost.exe drops inbound OSC sequences (including OSC 7501;? replies);
          //    node-pty's bundled conpty.dll delivers them intact.
          // 2. It bypasses node-pty's `fork(conpty_console_list_agent.js)` path, which fails
          //    with exit 70 under compiled Bun AOT executables.
          ...(windows ? { useConptyDll: true } : {}),
        };

        const ptyProcess = nodePty.spawn(prepared.command, prepared.args, spawnOptions);

        let pollTimer: ReturnType<typeof setTimeout> | null = null;
        let startedSettled = false;
        let resolveStarted!: () => void;
        const started = new Promise<void>((resolve) => {
          resolveStarted = resolve;
        });

        function stopStartPoll(): void {
          if (pollTimer) {
            clearTimeout(pollTimer);
            pollTimer = null;
          }
        }

        function settleStarted(): void {
          if (startedSettled) {
            return;
          }
          startedSettled = true;
          stopStartPoll();
          resolveStarted();
        }

        if (!windows || readPositiveNodePtyPid(ptyProcess) !== null) {
          settleStarted();
        } else {
          const deadline = Date.now() + windowsStartMaxPollMs;
          const poll = (): void => {
            if (startedSettled) {
              return;
            }
            if (readPositiveNodePtyPid(ptyProcess) !== null || Date.now() >= deadline) {
              settleStarted();
              return;
            }
            pollTimer = setTimeout(() => {
              pollTimer = null;
              poll();
            }, windowsStartPollMs);
            pollTimer.unref();
          };
          poll();
        }

        ptyProcess.onData((data) => {
          events.output(data);
        });

        ptyProcess.onExit((event) => {
          settleStarted();
          events.exit({
            exitCode: event.exitCode ?? null,
            signal: event.signal && event.signal > 0 ? event.signal : null,
          });
        });

        return {
          pid: () => readPositiveNodePtyPid(ptyProcess),
          started,
          forceFirst: windows,
          write: (data) => ptyProcess.write(data),
          resize: (cols, rows) => {
            try {
              ptyProcess.resize(cols, rows);
            } catch {
              // Program ended between check and resize; exit event is on the way.
            }
          },
          hangUp: () => {
            ptyProcess.kill();
          },
          // On Windows, node-pty's kill() closes the console immediately and reports exit
          // before its helper terminates the process tree. End the tree directly via
          // signalProcessTree before closing the console. On POSIX, SIGKILL only the
          // terminal's own pid so detached/nohup children remain intact.
          force: async (pid) => {
            if (!windows) {
              ptyProcess.kill("SIGKILL");
              return;
            }
            await signalTree({ pid, kill: (signal) => process.kill(pid, signal) }, "SIGKILL");
          },
        };
      });
    },
  };
}
