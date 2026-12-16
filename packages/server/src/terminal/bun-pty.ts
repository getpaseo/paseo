import { constants as osConstants } from "node:os";

// Matches node-pty's unixTerminal DESTROY_SOCKET_TIMEOUT_MS so a background
// grandchild holding the PTY slave open never delays exit notification forever.
const TERMINAL_CLOSE_DRAIN_MS = 200;

export interface PtyExitEvent {
  exitCode: number;
  signal?: number;
}

export interface PtyProcess {
  readonly pid: number;
  readonly _agent?: { innerPid?: number };
  write(data: string): void;
  resize(cols: number, rows: number): void;
  onData(listener: (data: string) => void): void;
  onExit(listener: (event: PtyExitEvent) => void): void;
  kill(signal?: string): void;
}

export interface SpawnPtyOptions {
  name: string;
  cols: number;
  rows: number;
  cwd: string;
  env: Record<string, string>;
}

export interface BunTerminalHandle {
  write(data: string | Uint8Array): void;
  resize(cols: number, rows: number): void;
  close(): void;
}

export interface BunSpawnedTerminalProcess {
  readonly pid: number;
  readonly exited: Promise<number>;
  readonly signalCode: string | null;
  readonly terminal?: BunTerminalHandle;
  kill(signal?: string | number): void;
}

export interface BunSpawnTerminalOptions {
  cwd: string;
  env: Record<string, string>;
  windowsVerbatimArguments?: boolean;
  terminal: {
    cols: number;
    rows: number;
    name: string;
    data(terminal: BunTerminalHandle, chunk: Uint8Array): void;
    exit(terminal: BunTerminalHandle, exitCode: number, signal: string | null): void;
  };
}

export type BunSpawnFn = (
  cmd: string[],
  options: BunSpawnTerminalOptions,
) => BunSpawnedTerminalProcess;

export function isBunRuntime(): boolean {
  return typeof process.versions.bun === "string";
}

function resolveBunSpawn(): BunSpawnFn | null {
  const bunValue: unknown = Reflect.get(globalThis, "Bun");
  if (typeof bunValue !== "object" || bunValue === null) {
    return null;
  }
  const spawnValue: unknown = Reflect.get(bunValue, "spawn");
  return typeof spawnValue === "function" ? (spawnValue as BunSpawnFn) : null;
}

export function buildBunSpawnCommand(
  command: string,
  args: string[] | string,
): { cmd: string[]; windowsVerbatimArguments?: boolean } {
  if (Array.isArray(args)) {
    return { cmd: [command, ...args] };
  }
  const cmdPrefix = "/d /s /c ";
  if (args.startsWith(cmdPrefix)) {
    return {
      cmd: [command, "/d", "/s", "/c", args.slice(cmdPrefix.length)],
      windowsVerbatimArguments: true,
    };
  }
  return { cmd: [command, args], windowsVerbatimArguments: true };
}

function resolveSignalNumber(signalCode: string | null): number | undefined {
  if (!signalCode) {
    return undefined;
  }
  const signals: Record<string, number | undefined> = osConstants.signals;
  return Object.prototype.hasOwnProperty.call(signals, signalCode)
    ? signals[signalCode]
    : undefined;
}

function closeTerminalQuietly(terminal: BunTerminalHandle | undefined): void {
  if (!terminal) {
    return;
  }
  try {
    terminal.close();
  } catch {
    // Already closed.
  }
}

export function spawnBunPty(
  command: string,
  args: string[] | string,
  options: SpawnPtyOptions,
  bunSpawn: BunSpawnFn | null = resolveBunSpawn(),
): PtyProcess {
  if (!bunSpawn) {
    throw new Error("Bun.spawn is unavailable in this runtime");
  }

  const decoder = new TextDecoder("utf-8", { fatal: false });
  const dataListeners = new Set<(data: string) => void>();
  const exitListeners = new Set<(event: PtyExitEvent) => void>();
  const bufferedChunks: string[] = [];
  let terminalClosed = false;
  let exitEvent: PtyExitEvent | null = null;
  let resolveTerminalClose: (() => void) | null = null;
  const terminalClosePromise = new Promise<void>((resolve) => {
    resolveTerminalClose = resolve;
  });

  function emitData(text: string): void {
    if (!text) {
      return;
    }
    if (dataListeners.size === 0) {
      bufferedChunks.push(text);
      return;
    }
    for (const listener of dataListeners) {
      listener(text);
    }
  }

  const { cmd, windowsVerbatimArguments } = buildBunSpawnCommand(command, args);
  const env: Record<string, string> = {
    ...options.env,
    TERM: options.env.TERM || options.name,
  };

  const spawned = bunSpawn(cmd, {
    cwd: options.cwd,
    env,
    ...(windowsVerbatimArguments ? { windowsVerbatimArguments } : {}),
    terminal: {
      cols: options.cols,
      rows: options.rows,
      name: options.name,
      data(_terminal, chunk) {
        emitData(decoder.decode(chunk, { stream: true }));
      },
      exit() {
        terminalClosed = true;
        resolveTerminalClose?.();
      },
    },
  });

  if (!spawned.terminal) {
    throw new Error("Bun.spawn did not attach a PTY terminal handle");
  }
  const terminal = spawned.terminal;

  async function awaitExit(): Promise<void> {
    const rawExitCode = await spawned.exited;
    if (!terminalClosed) {
      await Promise.race([
        terminalClosePromise,
        new Promise<void>((resolve) => setTimeout(resolve, TERMINAL_CLOSE_DRAIN_MS)),
      ]);
    }
    const remaining = decoder.decode();
    if (remaining) {
      emitData(remaining);
    }
    terminalClosed = true;
    closeTerminalQuietly(terminal);

    const signal = resolveSignalNumber(spawned.signalCode);
    exitEvent = signal ? { exitCode: 0, signal } : { exitCode: rawExitCode, signal: 0 };
    for (const listener of exitListeners) {
      listener(exitEvent);
    }
  }
  void awaitExit();

  return {
    get pid() {
      return spawned.pid;
    },
    write(data: string) {
      if (terminalClosed || exitEvent) {
        return;
      }
      terminal.write(data);
    },
    resize(cols: number, rows: number) {
      if (terminalClosed || exitEvent) {
        return;
      }
      terminal.resize(cols, rows);
    },
    onData(listener: (data: string) => void) {
      dataListeners.add(listener);
      if (bufferedChunks.length > 0) {
        for (const chunk of bufferedChunks.splice(0)) {
          listener(chunk);
        }
      }
    },
    onExit(listener: (event: PtyExitEvent) => void) {
      if (exitEvent) {
        listener(exitEvent);
        return;
      }
      exitListeners.add(listener);
    },
    kill(signal?: string) {
      if (exitEvent) {
        return;
      }
      if (process.platform === "win32") {
        try {
          spawned.kill();
        } catch {
          // Process may already be gone.
        }
        terminalClosed = true;
        closeTerminalQuietly(terminal);
        return;
      }
      try {
        spawned.kill(signal ?? "SIGHUP");
      } catch {
        // Process may already be gone.
      }
    },
  };
}
