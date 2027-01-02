import { execFile as nodeExecFile, spawn as nodeSpawn } from "node:child_process";
import { readFile as nodeReadFile } from "node:fs/promises";
import path from "node:path";
import { promisify } from "node:util";

const execFileAsync = promisify(nodeExecFile);

export interface SocketOwnerCheckInput {
  clientPort: number;
  serverPort: number;
}

export interface SocketOwnerVerifier {
  (input: SocketOwnerCheckInput): Promise<boolean>;
  dispose?: () => void;
}

interface WindowsSocketOwnerWorker {
  lookup: (input: SocketOwnerCheckInput) => Promise<boolean>;
  dispose: () => void;
}

export interface WindowsWorkerProcess {
  readonly stdin: {
    write: (chunk: string) => unknown;
    on: (event: "error", listener: (error: Error) => void) => unknown;
  };
  readonly stdout: {
    on: (event: "data", listener: (chunk: Buffer | string) => void) => unknown;
  };
  readonly stderr: {
    on: (event: "data", listener: (chunk: Buffer | string) => void) => unknown;
  };
  readonly killed: boolean;
  readonly exitCode: number | null;
  kill: () => boolean;
  on: {
    (event: "error", listener: (error: Error) => void): unknown;
    (
      event: "close",
      listener: (code: number | null, signal: NodeJS.Signals | null) => void,
    ): unknown;
  };
}

export interface SocketOwnerLogger {
  warn: (message: string, details?: Record<string, unknown>) => void;
}

export interface OsSocketOwnerVerifierDeps {
  platform?: NodeJS.Platform;
  getCurrentUid?: () => number | null;
  readFile?: (filePath: string, encoding: "utf8") => Promise<string>;
  execFile?: (
    command: string,
    args: string[],
    options?: { timeout?: number; windowsHide?: boolean },
  ) => Promise<{ stdout: string }>;
  spawn?: (command: string, args: string[]) => WindowsWorkerProcess;
  log?: SocketOwnerLogger;
}

const LINUX_LOOPBACK_IPV4_HEX = "0100007F";
const LINUX_LOOPBACK_IPV4_MAPPED_IPV6_HEX = "0000000000000000FFFF00000100007F";
const LOOKUP_TIMEOUT_MS = 3_000;
const WINDOWS_WORKER_STARTUP_TIMEOUT_MS = 20_000;
const WINDOWS_WORKER_STARTUP_BACKOFF_MS = 15_000;
const MAX_WORKER_STDERR_CHARS = 4_096;
// Calls Win32 directly because Get-NetTCPConnection and Win32_Process go through
// WMI, which takes seconds per lookup on some machines (issue #11507).
// The lines are joined with spaces, so no line comments inside the C#.
export const WINDOWS_OWNER_CSHARP = [
  "using System;",
  "using System.Runtime.InteropServices;",
  "using System.Security.Principal;",
  "public static class PaseoSocketOwner {",
  '  [DllImport("iphlpapi.dll")] static extern uint GetExtendedTcpTable(IntPtr table, ref int size, bool order, int family, int tableClass, uint reserved);',
  '  [DllImport("kernel32.dll")] static extern IntPtr OpenProcess(uint access, bool inherit, int pid);',
  '  [DllImport("advapi32.dll")] static extern bool OpenProcessToken(IntPtr process, uint access, out IntPtr token);',
  '  [DllImport("kernel32.dll")] static extern bool CloseHandle(IntPtr handle);',
  "  const int AF_INET = 2, TCP_TABLE_OWNER_PID_CONNECTIONS = 4, ERROR_INSUFFICIENT_BUFFER = 122;",
  "  const int LOOPBACK = 0x0100007F, ROW_BYTES = 24;",
  "  const uint PROCESS_QUERY_LIMITED_INFORMATION = 0x1000, TOKEN_QUERY = 0x8;",
  "  static int Port(int raw) { return ((raw & 0xFF) << 8) | ((raw >> 8) & 0xFF); }",
  "  static int FindPid(int clientPort, int serverPort) {",
  "    int size = 0;",
  "    uint error = ERROR_INSUFFICIENT_BUFFER;",
  "    IntPtr table = IntPtr.Zero;",
  "    try {",
  "      for (int attempt = 0; attempt < 5 && error == ERROR_INSUFFICIENT_BUFFER; attempt++) {",
  "        Marshal.FreeHGlobal(table);",
  "        table = IntPtr.Zero;",
  "        table = Marshal.AllocHGlobal(size);",
  "        error = GetExtendedTcpTable(table, ref size, false, AF_INET, TCP_TABLE_OWNER_PID_CONNECTIONS, 0);",
  "      }",
  "      if (error != 0) return 0;",
  "      int count = Marshal.ReadInt32(table);",
  "      for (int i = 0; i < count; i++) {",
  "        int row = 4 + i * ROW_BYTES;",
  "        if (Marshal.ReadInt32(table, row + 4) == LOOPBACK && Port(Marshal.ReadInt32(table, row + 8)) == clientPort &&",
  "            Marshal.ReadInt32(table, row + 12) == LOOPBACK && Port(Marshal.ReadInt32(table, row + 16)) == serverPort)",
  "          return Marshal.ReadInt32(table, row + 20);",
  "      }",
  "      return 0;",
  "    } finally { Marshal.FreeHGlobal(table); }",
  "  }",
  "  static bool IsProcessOwnedByCurrentUser(IntPtr process) {",
  "    IntPtr token = IntPtr.Zero;",
  "    try {",
  "      if (!OpenProcessToken(process, TOKEN_QUERY, out token)) return false;",
  "      using (WindowsIdentity owner = new WindowsIdentity(token))",
  "      using (WindowsIdentity self = WindowsIdentity.GetCurrent())",
  "        return owner.User != null && self.User != null && owner.User.Equals(self.User);",
  "    } finally {",
  "      if (token != IntPtr.Zero) CloseHandle(token);",
  "    }",
  "  }",
  "  public static bool VerifyOwnedByCurrentUser(Func<int> findPid, Func<int, IntPtr> openProcess, Func<IntPtr, bool> isTokenCurrentUser, Action<IntPtr> closeHandle) {",
  "    int pid = findPid();",
  "    if (pid <= 0) return false;",
  "    IntPtr process = openProcess(pid);",
  "    if (process == IntPtr.Zero) return false;",
  "    try {",
  "      if (findPid() != pid) return false;",
  "      return isTokenCurrentUser(process);",
  "    } finally {",
  "      closeHandle(process);",
  "    }",
  "  }",
  "  public static bool IsOwnedByCurrentUser(int clientPort, int serverPort) {",
  "    return VerifyOwnedByCurrentUser(",
  "      () => FindPid(clientPort, serverPort),",
  "      pid => OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, false, pid),",
  "      IsProcessOwnedByCurrentUser,",
  "      handle => CloseHandle(handle));",
  "  }",
  "}",
].join(" ");
const WINDOWS_WORKER_SCRIPT = [
  "$ErrorActionPreference = 'Stop';",
  `Add-Type -TypeDefinition '${WINDOWS_OWNER_CSHARP}';`,
  "[Console]::Out.WriteLine('ready');",
  "while (($line = [Console]::In.ReadLine()) -ne $null) {",
  "  $ok = $false;",
  "  try {",
  "    $parts = $line.Trim().Split(' ');",
  "    $ok = [PaseoSocketOwner]::IsOwnedByCurrentUser([int]$parts[0], [int]$parts[1]);",
  "  } catch { $ok = $false }",
  "  [Console]::Out.WriteLine($(if ($ok) { '1' } else { '0' }));",
  "}",
].join(" ");

function formatHexPort(port: number): string {
  return port.toString(16).toUpperCase().padStart(4, "0");
}

function isValidPort(port: number): boolean {
  return Number.isInteger(port) && port >= 1 && port <= 65535;
}

/**
 * Windows PowerShell by its install path so socket-owner verification does not
 * depend on or trust the caller's PATH.
 */
export function windowsPowerShellPath(env: NodeJS.ProcessEnv = process.env): string {
  const systemRoot =
    env.SystemRoot?.trim() ||
    env.SYSTEMROOT?.trim() ||
    env.WINDIR?.trim() ||
    env.windir?.trim() ||
    "C:\\Windows";
  return path.win32.join(systemRoot, "System32", "WindowsPowerShell", "v1.0", "powershell.exe");
}

export function findLinuxLoopbackSocketUid(
  procNetTcpContent: string,
  clientPort: number,
  serverPort: number,
): number | null {
  if (!isValidPort(clientPort) || !isValidPort(serverPort)) {
    return null;
  }
  const clientHexPort = formatHexPort(clientPort);
  const serverHexPort = formatHexPort(serverPort);
  const targetLocalV4 = `${LINUX_LOOPBACK_IPV4_HEX}:${clientHexPort}`;
  const targetRemoteV4 = `${LINUX_LOOPBACK_IPV4_HEX}:${serverHexPort}`;
  const targetLocalV6 = `${LINUX_LOOPBACK_IPV4_MAPPED_IPV6_HEX}:${clientHexPort}`;
  const targetRemoteV6 = `${LINUX_LOOPBACK_IPV4_MAPPED_IPV6_HEX}:${serverHexPort}`;

  const lines = procNetTcpContent.split(/\r?\n/u);
  for (let i = 1; i < lines.length; i += 1) {
    const trimmed = lines[i]?.trim();
    if (!trimmed) continue;
    const fields = trimmed.split(/\s+/u);
    if (fields.length < 8) continue;
    const localAddr = fields[1]?.toUpperCase();
    const remoteAddr = fields[2]?.toUpperCase();
    if (
      (localAddr === targetLocalV4 && remoteAddr === targetRemoteV4) ||
      (localAddr === targetLocalV6 && remoteAddr === targetRemoteV6)
    ) {
      const uid = Number.parseInt(fields[7] ?? "", 10);
      return Number.isInteger(uid) && uid >= 0 ? uid : null;
    }
  }
  return null;
}

export function findDarwinLoopbackSocketUid(
  lsofOutput: string,
  clientPort: number,
  serverPort: number,
): number | null {
  if (!isValidPort(clientPort) || !isValidPort(serverPort)) {
    return null;
  }
  const expectedName = `127.0.0.1:${clientPort}->127.0.0.1:${serverPort}`;
  let currentUid: number | null = null;
  for (const rawLine of lsofOutput.split(/\r?\n/u)) {
    const line = rawLine.trim();
    if (!line) continue;
    const prefix = line[0];
    const value = line.slice(1);
    if (prefix === "p") {
      currentUid = null;
    } else if (prefix === "u") {
      const parsed = Number.parseInt(value, 10);
      currentUid = Number.isInteger(parsed) && parsed >= 0 ? parsed : null;
    } else if (prefix === "n" && value === expectedName) {
      return currentUid;
    }
  }
  return null;
}

function formatExitReason(code: number | null, signal: NodeJS.Signals | null): string {
  if (code !== null) return `exited with code ${code}`;
  if (signal !== null) return `killed by signal ${signal}`;
  return "exited unexpectedly";
}

function killProcess(proc: WindowsWorkerProcess | null): void {
  if (!proc || proc.killed) return;
  try {
    proc.kill();
  } catch {
    // ignore
  }
}

/**
 * Keeps a single warm PowerShell worker on Windows so parallel browser
 * connections do not each pay PowerShell startup + C# compilation.
 * Serializes line-delimited `<clientPort> <serverPort>` lookups, logs stderr on
 * failure, and backs off after startup failures instead of respawning per request.
 */
function createPersistentWindowsPowerShellWorker(
  spawn: NonNullable<OsSocketOwnerVerifierDeps["spawn"]>,
  log?: SocketOwnerLogger,
): WindowsSocketOwnerWorker {
  let child: WindowsWorkerProcess | null = null;
  let stdoutBuffer = "";
  let stderrBuffer = "";
  let ready = false;
  let disposed = false;
  let startupBlockedUntil = 0;

  interface QueuedLookup {
    input: SocketOwnerCheckInput;
    resolve: (allowed: boolean) => void;
    timer: ReturnType<typeof setTimeout> | null;
  }

  let active: QueuedLookup | null = null;
  const queue: QueuedLookup[] = [];

  const appendStderr = (chunk: Buffer | string) => {
    if (stderrBuffer.length >= MAX_WORKER_STDERR_CHARS) return;
    stderrBuffer += chunk.toString().slice(0, MAX_WORKER_STDERR_CHARS - stderrBuffer.length);
  };

  const drainQueueWithFalse = (): number => {
    const queued = queue.splice(0);
    for (const item of queued) {
      if (item.timer) clearTimeout(item.timer);
      item.resolve(false);
    }
    return queued.length;
  };

  const handleFailure = (reason: string) => {
    const wasReady = ready;
    const stderr = stderrBuffer.trim();
    const oldChild = child;
    child = null;
    stdoutBuffer = "";
    stderrBuffer = "";
    ready = false;

    const current = active;
    active = null;
    if (current) {
      if (current.timer) clearTimeout(current.timer);
      current.resolve(false);
    }
    killProcess(oldChild);

    if (disposed) return;

    if (!wasReady) {
      startupBlockedUntil = Date.now() + WINDOWS_WORKER_STARTUP_BACKOFF_MS;
      const deniedQueued = drainQueueWithFalse();
      log?.warn("[browser-proxy] Windows socket-owner worker failed to start", {
        reason,
        ...(stderr ? { stderr } : {}),
        deniedQueued,
        retryAfterMs: WINDOWS_WORKER_STARTUP_BACKOFF_MS,
      });
      return;
    }

    log?.warn("[browser-proxy] Windows socket-owner worker failed", {
      reason,
      ...(stderr ? { stderr } : {}),
    });
    pumpQueue();
  };

  const handleStdoutLine = (line: string) => {
    if (!ready) {
      if (line === "ready") {
        ready = true;
        if (active) armDeadline(active);
      }
      return;
    }
    const current = active;
    active = null;
    if (current) {
      if (current.timer) clearTimeout(current.timer);
      current.resolve(line === "1");
    }
    pumpQueue();
  };

  const ensureChild = (): WindowsWorkerProcess | null => {
    if (disposed) return null;
    if (child && !child.killed && child.exitCode === null) {
      return child;
    }
    let proc: WindowsWorkerProcess;
    try {
      proc = spawn(windowsPowerShellPath(), [
        "-NoProfile",
        "-NonInteractive",
        "-Command",
        WINDOWS_WORKER_SCRIPT,
      ]);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      handleFailure(`spawn failed: ${message}`);
      return null;
    }
    child = proc;
    stdoutBuffer = "";
    stderrBuffer = "";
    ready = false;

    // Ignore async EPIPE on stdin so proc.on("close") can flush stderr first.
    proc.stdin.on("error", () => {});
    proc.stderr.on("data", (chunk: Buffer | string) => {
      if (child === proc) appendStderr(chunk);
    });
    proc.stdout.on("data", (chunk: Buffer | string) => {
      if (child !== proc) return;
      stdoutBuffer += chunk.toString();
      let newlineIndex = stdoutBuffer.indexOf("\n");
      while (newlineIndex >= 0) {
        if (child !== proc) return;
        const line = stdoutBuffer.slice(0, newlineIndex).trim();
        stdoutBuffer = stdoutBuffer.slice(newlineIndex + 1);
        handleStdoutLine(line);
        newlineIndex = stdoutBuffer.indexOf("\n");
      }
    });
    proc.on("error", (error: Error) => {
      if (child === proc) handleFailure(`spawn error: ${error.message}`);
    });
    proc.on("close", (code: number | null, signal: NodeJS.Signals | null) => {
      if (child === proc) handleFailure(formatExitReason(code, signal));
    });
    return proc;
  };

  // Process startup has its own limit: counting it against the lookup limit killed
  // every cold worker on machines where PowerShell takes longer than that to start.
  const armDeadline = (lookup: QueuedLookup) => {
    if (lookup.timer) clearTimeout(lookup.timer);
    lookup.timer = setTimeout(
      () => {
        if (active === lookup) {
          handleFailure(ready ? "lookup timeout" : "startup timeout");
        }
      },
      ready ? LOOKUP_TIMEOUT_MS : WINDOWS_WORKER_STARTUP_TIMEOUT_MS,
    );
    lookup.timer.unref?.();
  };

  const pumpQueue = () => {
    if (disposed || active || queue.length === 0) return;
    if (Date.now() < startupBlockedUntil) {
      drainQueueWithFalse();
      return;
    }
    const next = queue.shift()!;
    active = next;
    const proc = ensureChild();
    if (!proc) return;
    armDeadline(next);

    try {
      proc.stdin.write(`${next.input.clientPort} ${next.input.serverPort}\n`);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      handleFailure(`stdin write failed: ${message}`);
    }
  };

  return {
    lookup: (input) =>
      new Promise<boolean>((resolve) => {
        if (disposed || Date.now() < startupBlockedUntil) {
          resolve(false);
          return;
        }
        queue.push({ input, resolve, timer: null });
        pumpQueue();
      }),
    dispose: () => {
      if (disposed) return;
      disposed = true;
      drainQueueWithFalse();
      handleFailure("disposed");
    },
  };
}

export function createOsSocketOwnerVerifier(
  deps: OsSocketOwnerVerifierDeps = {},
): SocketOwnerVerifier {
  const platform = deps.platform ?? process.platform;
  const getCurrentUid =
    deps.getCurrentUid ?? (() => (typeof process.getuid === "function" ? process.getuid() : null));
  const readFile = deps.readFile ?? ((filePath, encoding) => nodeReadFile(filePath, encoding));
  const execFile =
    deps.execFile ??
    (async (command, args, options) => {
      const result = await execFileAsync(command, args, {
        encoding: "utf8",
        timeout: options?.timeout ?? LOOKUP_TIMEOUT_MS,
        windowsHide: options?.windowsHide ?? true,
      });
      return { stdout: result.stdout };
    });

  const spawn =
    deps.spawn ??
    ((command, args) => nodeSpawn(command, args, { stdio: "pipe", windowsHide: true }));

  let windowsWorker: WindowsSocketOwnerWorker | null = null;
  const getWindowsWorker = (): WindowsSocketOwnerWorker => {
    if (!windowsWorker) {
      windowsWorker = createPersistentWindowsPowerShellWorker(spawn, deps.log);
    }
    return windowsWorker;
  };

  const verify: SocketOwnerVerifier = async ({
    clientPort,
    serverPort,
  }: SocketOwnerCheckInput): Promise<boolean> => {
    if (!isValidPort(clientPort) || !isValidPort(serverPort)) {
      return false;
    }

    if (platform === "linux") {
      const expectedUid = getCurrentUid();
      if (expectedUid === null) return false;
      try {
        const tcpContent = await readFile("/proc/net/tcp", "utf8");
        const uid = findLinuxLoopbackSocketUid(tcpContent, clientPort, serverPort);
        if (uid !== null) {
          return uid === expectedUid;
        }
        const tcp6Content = await readFile("/proc/net/tcp6", "utf8").catch(() => "");
        const uid6 = findLinuxLoopbackSocketUid(tcp6Content, clientPort, serverPort);
        return uid6 !== null && uid6 === expectedUid;
      } catch {
        return false;
      }
    }

    if (platform === "darwin") {
      const expectedUid = getCurrentUid();
      if (expectedUid === null) return false;
      try {
        const { stdout } = await execFile(
          "/usr/sbin/lsof",
          ["-nP", "-F", "pun", `-iTCP@127.0.0.1:${clientPort}`],
          { timeout: LOOKUP_TIMEOUT_MS },
        );
        const uid = findDarwinLoopbackSocketUid(stdout, clientPort, serverPort);
        return uid !== null && uid === expectedUid;
      } catch {
        return false;
      }
    }

    if (platform === "win32") {
      try {
        return await getWindowsWorker().lookup({ clientPort, serverPort });
      } catch {
        return false;
      }
    }

    return false;
  };

  verify.dispose = () => {
    windowsWorker?.dispose();
    windowsWorker = null;
  };

  return verify;
}
