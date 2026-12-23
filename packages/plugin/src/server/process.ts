import {
  ChildProcess,
  execFile,
  spawn,
  type ChildProcessWithoutNullStreams,
  type SpawnOptions,
} from "node:child_process";
import os from "node:os";
import { extname, win32 as win32Path } from "node:path";
import { PassThrough } from "node:stream";
import { promisify } from "node:util";
import { getProcessSpawnBackend } from "./process-internal/process-backend.js";
import {
  findWindowsCommand,
  isWindowsCommandScript,
  windowsCommandLine,
  windowsCommandShell,
} from "./process-internal/windows-command.js";
import type { PluginLaunchWrap } from "./lifecycle.js";
const execFileAsync = promisify(execFile);
export interface ExecCommandOptions {
  env?: NodeJS.ProcessEnv;
  cwd?: string;
  encoding?: BufferEncoding;
  killSignal?: NodeJS.Signals;
  timeout?: number;
  maxBuffer?: number;
  /**
   * `true` runs the command through cmd.exe on Windows, quoted for it. A shell named here other
   * than cmd.exe gets the command and arguments as given, on every platform; quote for it.
   */
  shell?: boolean | string;
  signal?: AbortSignal;
}
interface ExecCommandResult {
  stdout: string;
  stderr: string;
}

export interface SpawnInvocation {
  command: string;
  args: string[];
  shell: boolean | string;
  /** The args are one cmd.exe line that Node must pass as given. */
  windowsVerbatimArguments?: boolean;
}

function namesCmd(shell: boolean | string | undefined): boolean {
  return (
    shell === true || (typeof shell === "string" && /^(?:.*[\\/])?cmd(?:\.exe)?$/iu.test(shell))
  );
}

const WINDOWS_NO_DEFAULT_CWD_IN_EXE_PATH = "NoDefaultCurrentDirectoryInExePath";
const DEFAULT_WINDOWS_PATHEXT = ".COM;.EXE;.BAT;.CMD";
const MAX_WINDOWS_COMMAND_CACHE_ENTRIES = 128;
const WINDOWS_TREE_WAIT_TIMEOUT_MS = 4_500;
const WINDOWS_TREE_EXEC_TIMEOUT_MS = 5_000;

interface WindowsChildBirth {
  readonly pid: number;
  readonly spawnedAtMs: number;
  exitedAtMs?: number;
  terminated?: boolean;
}

const windowsChildBirths = new WeakMap<ChildProcess, WindowsChildBirth>();

// Real cmd.exe internal commands that have no standalone executable on PATH.
const CMD_SHELL_BUILTINS = new Set([
  "assoc",
  "break",
  "call",
  "cd",
  "chdir",
  "cls",
  "color",
  "copy",
  "date",
  "del",
  "dir",
  "echo",
  "echo.",
  "endlocal",
  "erase",
  "exit",
  "for",
  "ftype",
  "goto",
  "if",
  "md",
  "mkdir",
  "mklink",
  "move",
  "path",
  "pause",
  "popd",
  "prompt",
  "pushd",
  "rd",
  "rem",
  "ren",
  "rename",
  "rmdir",
  "set",
  "setlocal",
  "shift",
  "start",
  "time",
  "title",
  "type",
  "ver",
  "verify",
  "vol",
]);

const windowsCommandCache = new Map<string, string>();

class MissingCommandError extends Error implements NodeJS.ErrnoException {
  readonly code = "ENOENT";
  readonly errno = -os.constants.errno.ENOENT;
  readonly syscall: string;
  readonly path: string;

  constructor(command: string) {
    super(`spawn ${command} ENOENT`);
    this.syscall = `spawn ${command}`;
    this.path = command;
  }
}

function readPathCacheEnv(env: NodeJS.ProcessEnv): { path: string; pathext: string } | undefined {
  let pathValue: string | undefined;
  let pathCount = 0;
  let pathextValue: string | undefined;
  let pathextCount = 0;
  for (const key of Object.keys(env)) {
    const lower = key.toLowerCase();
    if (lower === "path") {
      pathValue = env[key];
      pathCount++;
    } else if (lower === "pathext") {
      pathextValue = env[key];
      pathextCount++;
    }
  }
  if (pathCount > 1 || pathextCount > 1) return undefined;
  return {
    path: pathValue ?? "",
    pathext: pathextValue || DEFAULT_WINDOWS_PATHEXT,
  };
}

function findCachedWindowsCommand(
  command: string,
  env: NodeJS.ProcessEnv,
): { path: string | undefined; cacheKey?: string } {
  const cacheEnv = readPathCacheEnv(env);
  if (
    !cacheEnv ||
    command.includes("\0") ||
    cacheEnv.path.includes("\0") ||
    cacheEnv.pathext.includes("\0")
  ) {
    return { path: findWindowsCommand(command, env) };
  }
  const cacheKey = `${command}\0${cacheEnv.path}\0${cacheEnv.pathext}`;
  const cached = windowsCommandCache.get(cacheKey);
  if (cached !== undefined) {
    windowsCommandCache.delete(cacheKey);
    windowsCommandCache.set(cacheKey, cached);
    return { path: cached, cacheKey };
  }
  const found = findWindowsCommand(command, env);
  if (found !== undefined) {
    if (windowsCommandCache.size >= MAX_WINDOWS_COMMAND_CACHE_ENTRIES) {
      const oldestKey = windowsCommandCache.keys().next().value;
      if (oldestKey !== undefined) windowsCommandCache.delete(oldestKey);
    }
    windowsCommandCache.set(cacheKey, found);
    return { path: found, cacheKey };
  }
  return { path: undefined };
}

function createStdioPipe(stdio: SpawnOptions["stdio"], index: number): PassThrough | null {
  if (stdio === undefined || stdio === "pipe") return new PassThrough();
  if (!Array.isArray(stdio)) return null;
  const entry = stdio[index];
  return entry === undefined || entry === "pipe" ? new PassThrough() : null;
}

function createMissingCommandChildProcess(
  error: MissingCommandError,
  stdioOption: SpawnOptions["stdio"],
): ChildProcess {
  const child = new ChildProcess();
  const stdin = createStdioPipe(stdioOption, 0);
  const stdout = createStdioPipe(stdioOption, 1);
  const stderr = createStdioPipe(stdioOption, 2);
  child.stdin = stdin;
  child.stdout = stdout;
  child.stderr = stderr;
  Object.defineProperty(child, "stdio", {
    value: [stdin, stdout, stderr, null, null],
    configurable: true,
    writable: true,
  });
  process.nextTick(() => {
    stdin?.destroy();
    stdout?.push(null);
    stderr?.push(null);
    child.emit("error", error);
    child.emit("close", error.errno, null);
  });
  return child;
}

export function withWindowsChildEnv(
  env: NodeJS.ProcessEnv | undefined,
  platform: NodeJS.Platform = process.platform,
): NodeJS.ProcessEnv | undefined {
  if (platform !== "win32") return env;
  const base = env ?? process.env;
  const hasKey = Object.keys(base).some(
    (key) =>
      key.toLowerCase() === WINDOWS_NO_DEFAULT_CWD_IN_EXE_PATH.toLowerCase() &&
      base[key] !== undefined,
  );
  if (hasKey) return env;
  return { ...base, [WINDOWS_NO_DEFAULT_CWD_IN_EXE_PATH]: "1" };
}

function resolveSpawnInvocationWithCacheKey(
  command: string,
  args: readonly string[],
  requestedShell: boolean | string | undefined,
  platform: NodeJS.Platform = process.platform,
  env: NodeJS.ProcessEnv = process.env,
): { invocation: SpawnInvocation; cacheKey?: string } {
  if (platform !== "win32") {
    return { invocation: { command, args: [...args], shell: requestedShell ?? false } };
  }
  if (typeof requestedShell === "string" && !namesCmd(requestedShell)) {
    return { invocation: { command, args: [...args], shell: requestedShell } };
  }
  const hasPathSeparator = /[\\/]/u.test(command);
  const bareName = !hasPathSeparator && !extname(command);
  const isBuiltinName = !hasPathSeparator && CMD_SHELL_BUILTINS.has(command.toLowerCase());
  const lookup = bareName ? findCachedWindowsCommand(command, env) : { path: undefined };
  const found = lookup.path;
  if ((bareName || isBuiltinName) && !found) {
    if (requestedShell === false || !isBuiltinName) {
      throw new MissingCommandError(command);
    }
    return {
      invocation: {
        command: typeof requestedShell === "string" ? requestedShell : windowsCommandShell(env),
        args: ["/d", "/s", "/c", windowsCommandLine(command, args, { commandScript: false })],
        shell: false,
        windowsVerbatimArguments: true,
      },
    };
  }
  const target = found ?? command;
  const commandScript = isWindowsCommandScript(target, platform);
  if (!commandScript && !namesCmd(requestedShell)) {
    return {
      invocation: { command: target, args: [...args], shell: false },
      cacheKey: lookup.cacheKey,
    };
  }
  // A cmd.exe the caller names runs the line; otherwise the child's ComSpec does.
  return {
    invocation: {
      command: typeof requestedShell === "string" ? requestedShell : windowsCommandShell(env),
      args: ["/d", "/s", "/c", windowsCommandLine(target, args, { commandScript })],
      shell: false,
      windowsVerbatimArguments: true,
    },
    cacheKey: lookup.cacheKey,
  };
}

/**
 * How `spawnProcess` and `execCommand` start `command` on `platform`.
 *
 * On Windows a bare name is always resolved on `PATH` regardless of `shell`, so `CreateProcess`
 * never searches child `cwd` first. A program then starts directly. A `.cmd` or `.bat` script,
 * an allowlisted `cmd.exe` builtin (when `shell !== false`), or a `shell: true` launch runs as
 * `cmd.exe /d /s /c "..."`, quoted by `windowsCommandLine`. An unfound bare name that is not an
 * allowlisted `cmd.exe` builtin throws an `ENOENT` error instead of falling back to `cmd.exe` or
 * letting libuv search `cwd`. A shell the caller names other than `cmd.exe` gets the command and
 * arguments as given.
 */
export function resolveSpawnInvocation(
  command: string,
  args: readonly string[],
  requestedShell: boolean | string | undefined,
  platform: NodeJS.Platform = process.platform,
  env: NodeJS.ProcessEnv = process.env,
): SpawnInvocation {
  return resolveSpawnInvocationWithCacheKey(command, args, requestedShell, platform, env)
    .invocation;
}

export interface SpawnProcessOptions extends SpawnOptions {
  /**
   * Start `[...wrap, command, ...args]`: the wrap's executable runs the command. `shell` is then
   * ignored; the wrap's executable runs through cmd.exe only when it is a `.cmd` or `.bat` file.
   */
  wrap?: PluginLaunchWrap;
}

/** Launch a CLI with Windows command-script handling and argv quoting. The caller owns env. */
export function spawnProcess(
  command: string,
  args: string[],
  options: SpawnProcessOptions & { stdio: "pipe" },
): ChildProcessWithoutNullStreams;
export function spawnProcess(
  command: string,
  args: string[],
  options?: SpawnProcessOptions,
): ChildProcess;
export function spawnProcess(
  command: string,
  args: string[],
  options?: SpawnProcessOptions,
): ChildProcess {
  const { wrap, ...spawnOptions } = options ?? {};
  const env = options?.env ?? process.env;
  let resolved: { invocation: SpawnInvocation; cacheKey?: string };
  try {
    resolved = wrap
      ? resolveSpawnInvocationWithCacheKey(
          wrap[0],
          [...wrap.slice(1), command, ...args],
          false,
          undefined,
          env,
        )
      : resolveSpawnInvocationWithCacheKey(command, args, spawnOptions.shell, undefined, env);
  } catch (error) {
    if (error instanceof MissingCommandError) {
      return createMissingCommandChildProcess(error, spawnOptions.stdio);
    }
    throw error;
  }

  const { invocation, cacheKey } = resolved;
  const backend = getProcessSpawnBackend();
  const effectiveSpawnOptions: SpawnOptions = {
    ...spawnOptions,
    env: withWindowsChildEnv(options?.env),
    shell: invocation.shell,
    // Paseo's own cmd.exe line is verbatim; a direct launch keeps the caller's choice.
    windowsVerbatimArguments:
      invocation.windowsVerbatimArguments ?? spawnOptions.windowsVerbatimArguments,
    signal: options?.signal,
    windowsHide: true,
  };
  const child = backend
    ? backend.spawn(invocation.command, invocation.args, effectiveSpawnOptions)
    : spawn(invocation.command, invocation.args, effectiveSpawnOptions);
  if (process.platform === "win32" && child.pid !== undefined) {
    const birth: WindowsChildBirth = { pid: child.pid, spawnedAtMs: Date.now() };
    windowsChildBirths.set(child, birth);
    child.once("exit", () => {
      birth.exitedAtMs = Date.now();
    });
  }
  if (cacheKey !== undefined) {
    // Evict stale cache entries if spawning the cached path fails without touching an "error" listener.
    child.once("close", (code) => {
      if (child.pid === undefined && code !== 0) {
        windowsCommandCache.delete(cacheKey);
      }
    });
  }
  return child;
}

export async function execCommand(
  command: string,
  args: string[],
  options?: ExecCommandOptions,
): Promise<ExecCommandResult> {
  const env = options?.env ?? process.env;
  const childEnv = withWindowsChildEnv(options?.env);
  const backend = getProcessSpawnBackend();
  const runInvocation = (invocation: SpawnInvocation): Promise<ExecCommandResult> => {
    const execOptions = {
      cwd: options?.cwd,
      env: childEnv,
      encoding: options?.encoding ?? "utf8",
      signal: options?.signal,
      killSignal: options?.killSignal,
      timeout: options?.timeout,
      maxBuffer: options?.maxBuffer,
      shell: invocation.shell,
      windowsVerbatimArguments: invocation.windowsVerbatimArguments,
      windowsHide: true,
    };
    if (backend) {
      return backend.execFile(invocation.command, invocation.args, execOptions);
    }
    return execFileAsync(
      invocation.command,
      invocation.args,
      execOptions,
    ) as Promise<ExecCommandResult>;
  };

  const { invocation, cacheKey } = resolveSpawnInvocationWithCacheKey(
    command,
    args,
    options?.shell,
    undefined,
    env,
  );

  try {
    return await runInvocation(invocation);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException | null)?.code;
    if (code === "ENOENT" && cacheKey !== undefined) {
      windowsCommandCache.delete(cacheKey);
      const { invocation: retryInvocation } = resolveSpawnInvocationWithCacheKey(
        command,
        args,
        options?.shell,
        undefined,
        env,
      );
      if (retryInvocation.command !== invocation.command) {
        return await runInvocation(retryInvocation);
      }
    }
    throw error;
  }
}

/** Force-stop a CLI, including descendants behind Windows command-script launchers. */
export async function terminateProcess(
  child: ChildProcess,
  signal: NodeJS.Signals = "SIGKILL",
): Promise<void> {
  return terminateProcessWith(child, signal);
}

export async function terminateProcessWith(
  child: Pick<ChildProcess, "pid" | "exitCode" | "signalCode" | "kill">,
  signal: NodeJS.Signals = "SIGKILL",
  deps: { platform?: NodeJS.Platform; exec?: typeof execCommand } = {},
): Promise<void> {
  const birth = windowsChildBirths.get(child as ChildProcess);
  const hasExited = child.exitCode !== null || child.signalCode !== null;
  if (hasExited && !birth) return;
  if ((deps.platform ?? process.platform) !== "win32") {
    if (!hasExited) child.kill(signal);
    return;
  }
  if (child.pid === undefined || birth?.terminated) return;
  const matchedBirth = birth && birth.pid === child.pid ? birth : undefined;
  await terminateWindowsTree(child.pid, deps.exec ?? execCommand, {
    rootMode: hasExited ? "exited" : "live",
    spawnedAtMs: matchedBirth?.spawnedAtMs,
    exitedAtMs: matchedBirth?.exitedAtMs,
  });
  if (matchedBirth) matchedBirth.terminated = true;
}

interface TerminateWindowsTreeOptions {
  rootMode: "live" | "exited";
  spawnedAtMs?: number;
  exitedAtMs?: number;
}

function windowsPowerShellPath(env: NodeJS.ProcessEnv = process.env): string {
  return win32Path.join(
    env.SystemRoot ?? env.SYSTEMROOT ?? "C:\\Windows",
    "System32",
    "WindowsPowerShell",
    "v1.0",
    "powershell.exe",
  );
}

function buildWindowsTreeTerminateScript(
  pid: number,
  options: TerminateWindowsTreeOptions,
): string {
  const spawnedAtMs =
    options.spawnedAtMs !== undefined && Number.isFinite(options.spawnedAtMs)
      ? Math.trunc(options.spawnedAtMs)
      : -1;
  const exitedAtMs =
    options.exitedAtMs !== undefined && Number.isFinite(options.exitedAtMs)
      ? Math.trunc(options.exitedAtMs)
      : -1;
  return `$ProgressPreference = "SilentlyContinue"
$RootPid = ${Math.trunc(pid)}
$TimeoutMs = ${WINDOWS_TREE_WAIT_TIMEOUT_MS}
$RootMode = "${options.rootMode}"
$SpawnedAtMs = ${spawnedAtMs}
$ExitedAtMs = ${exitedAtMs}
$ErrorActionPreference = "Stop"
$deadline = [DateTime]::UtcNow.AddMilliseconds($TimeoutMs)
$epoch = New-Object DateTime(1970, 1, 1, 0, 0, 0, [DateTimeKind]::Utc)
$searcher = New-Object System.Management.ManagementObjectSearcher("SELECT ProcessId,ParentProcessId,CreationDate FROM Win32_Process")
$procs = New-Object System.Collections.Generic.List[System.Diagnostics.Process]
$seen = @{}
$foundAny = $false
$maxPasses = 3

function Convert-CreationDate([string]$raw) {
  if ([string]::IsNullOrEmpty($raw)) { return $null }
  try {
    return [System.Management.ManagementDateTimeConverter]::ToDateTime($raw).ToUniversalTime()
  } catch {
    return $null
  }
}

function Get-Snapshot {
  $byId = @{}
  $byParent = @{}
  $items = $searcher.Get()
  try {
    foreach ($item in $items) {
      $idObj = $item["ProcessId"]
      $ppidObj = $item["ParentProcessId"]
      $cdRaw = $item["CreationDate"]
      if ($null -eq $idObj -or $null -eq $ppidObj -or $null -eq $cdRaw) { continue }
      $id = [int]$idObj
      $ppid = [int]$ppidObj
      $rec = [pscustomobject]@{ Id = $id; Ppid = $ppid; CdRaw = [string]$cdRaw }
      $byId[$id] = $rec
      $list = $byParent[$ppid]
      if ($null -eq $list) {
        $list = New-Object System.Collections.Generic.List[object]
        $byParent[$ppid] = $list
      }
      $list.Add($rec)
    }
  } finally {
    $items.Dispose()
  }
  return @{ ById = $byId; ByParent = $byParent }
}

try {
  for ($pass = 0; $pass -lt $maxPasses; $pass++) {
    if ([DateTime]::UtcNow -ge $deadline) {
      [Console]::Error.WriteLine("Timed out terminating process tree for PID $RootPid")
      exit 2
    }
    $snap = Get-Snapshot
    $byId = $snap.ById
    $byParent = $snap.ByParent
    $queue = New-Object System.Collections.Generic.Queue[object]

    if ($pass -eq 0) {
      if ($RootMode -eq "live" -and $byId.ContainsKey($RootPid)) {
        $root = $byId[$RootPid]
        $rootCd = Convert-CreationDate $root.CdRaw
        if ($null -ne $rootCd) {
          $rootMs = ($rootCd - $epoch).TotalMilliseconds
          $matchesBirth = ($SpawnedAtMs -lt 0) -or ($rootMs -ge ($SpawnedAtMs - 1000) -and $rootMs -le ([DateTime]::UtcNow - $epoch).TotalMilliseconds + 1000)
          if ($matchesBirth) {
            $seen[$RootPid] = $rootCd
            $queue.Enqueue([pscustomobject]@{ Id = $RootPid; Cd = $rootCd })
            $foundAny = $true
          }
        }
      }
      if (-not $seen.ContainsKey($RootPid) -and $SpawnedAtMs -ge 0 -and $byParent.ContainsKey($RootPid)) {
        $minCd = $epoch.AddMilliseconds($SpawnedAtMs - 500)
        $maxCd = if ($ExitedAtMs -ge 0) { $epoch.AddMilliseconds($ExitedAtMs + 50) } else { [DateTime]::UtcNow.AddMilliseconds(50) }
        foreach ($ch in $byParent[$RootPid]) {
          if ($seen.ContainsKey($ch.Id)) { continue }
          $chCd = Convert-CreationDate $ch.CdRaw
          if ($null -ne $chCd -and $chCd -ge $minCd -and $chCd -le $maxCd) {
            $seen[$ch.Id] = $chCd
            $queue.Enqueue([pscustomobject]@{ Id = $ch.Id; Cd = $chCd })
            $foundAny = $true
          }
        }
      }
    } else {
      foreach ($parentId in @($seen.Keys)) {
        $parentCd = $seen[$parentId]
        if (-not $byParent.ContainsKey($parentId)) { continue }
        foreach ($ch in $byParent[$parentId]) {
          if ($seen.ContainsKey($ch.Id)) { continue }
          $chCd = Convert-CreationDate $ch.CdRaw
          if ($null -ne $chCd -and $chCd -ge $parentCd) {
            $seen[$ch.Id] = $chCd
            $queue.Enqueue([pscustomobject]@{ Id = $ch.Id; Cd = $chCd })
          }
        }
      }
    }

    if ($queue.Count -eq 0) { break }

    $targets = New-Object System.Collections.Generic.List[object]
    while ($queue.Count -gt 0) {
      $cur = $queue.Dequeue()
      $targets.Add($cur)
      if ($byParent.ContainsKey($cur.Id)) {
        foreach ($ch in $byParent[$cur.Id]) {
          if ($seen.ContainsKey($ch.Id)) { continue }
          $chCd = Convert-CreationDate $ch.CdRaw
          if ($null -ne $chCd -and $chCd -ge $cur.Cd) {
            $seen[$ch.Id] = $chCd
            $queue.Enqueue([pscustomobject]@{ Id = $ch.Id; Cd = $chCd })
          }
        }
      }
    }

    $passProcs = New-Object System.Collections.Generic.List[System.Diagnostics.Process]
    foreach ($t in $targets) {
      try {
        $p = [System.Diagnostics.Process]::GetProcessById($t.Id)
        try {
          $diffMs = [Math]::Abs(($p.StartTime.ToUniversalTime() - $t.Cd).TotalMilliseconds)
          if ($diffMs -le 1000) {
            $procs.Add($p)
            $passProcs.Add($p)
          } else {
            $p.Dispose()
          }
        } catch {
          $p.Dispose()
        }
      } catch {
        # Exited between snapshot and OpenProcess
      }
    }

    foreach ($p in $passProcs) {
      try {
        if (-not $p.HasExited) { $p.Kill() }
      } catch {
        # Already exited
      }
    }
  }

  if (-not $foundAny) { exit 128 }

  # Wait on the opened process handles (WaitForSingleObject) rather than GetExitCodeProcess /
  # process.kill(pid, 0) / HasExited, which report exited before the kernel closes cwd/file handles.
  foreach ($p in $procs) {
    $rem = [int][Math]::Max(0, ($deadline - [DateTime]::UtcNow).TotalMilliseconds)
    if (-not $p.WaitForExit($rem)) {
      [Console]::Error.WriteLine("Timed out waiting for PID $($p.Id) to finish exiting")
      exit 2
    }
  }
  exit 0
} finally {
  foreach ($p in $procs) { $p.Dispose() }
  $searcher.Dispose()
}`;
}

async function terminateWindowsTree(
  pid: number,
  exec: typeof execCommand,
  options: TerminateWindowsTreeOptions = { rootMode: "live" },
): Promise<void> {
  const command = windowsPowerShellPath();
  const encoded = Buffer.from(buildWindowsTreeTerminateScript(pid, options), "utf16le").toString(
    "base64",
  );
  const args = ["-NoProfile", "-NonInteractive", "-EncodedCommand", encoded];
  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      await exec(command, args, {
        shell: false,
        timeout: WINDOWS_TREE_EXEC_TIMEOUT_MS,
      });
      return;
    } catch (error) {
      if (error instanceof Error && "killed" in error && error.killed === true) throw error;
      if (error instanceof Error && "code" in error && error.code === 128) return;
      // Retry transient enumeration races (exit code 1) rather than returning with descendants alive.
      if (!(error instanceof Error && "code" in error && error.code === 1) || attempt === 2)
        throw error;
    }
  }
}
