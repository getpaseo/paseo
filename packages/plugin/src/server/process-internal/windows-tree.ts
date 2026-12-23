import type { ChildProcess } from "node:child_process";
import { win32 as win32Path } from "node:path";
import type {
  ProcessBackendExecFileOptions,
  ProcessBackendExecFileResult,
} from "./process-backend.js";

const WINDOWS_TREE_WAIT_TIMEOUT_MS = 4_500;
const WINDOWS_TREE_EXEC_TIMEOUT_MS = 5_000;

interface WindowsChildBirth {
  readonly pid: number;
  readonly spawnedAtMs: number;
  exitedAtMs?: number;
  terminated?: boolean;
}

type ExecFn = (
  command: string,
  args: string[],
  options?: Pick<ProcessBackendExecFileOptions, "shell" | "timeout">,
) => Promise<ProcessBackendExecFileResult>;

const windowsChildBirths = new WeakMap<object, WindowsChildBirth>();

export function windowsPowerShellPath(env: NodeJS.ProcessEnv = process.env): string {
  return win32Path.join(
    env.SystemRoot ?? env.SYSTEMROOT ?? "C:\\Windows",
    "System32",
    "WindowsPowerShell",
    "v1.0",
    "powershell.exe",
  );
}

/** Records launch/exit timestamps for Windows children spawned by `spawnProcess`. */
export function trackWindowsChild(
  child: ChildProcess,
  platform: NodeJS.Platform = process.platform,
): void {
  if (platform !== "win32" || child.pid === undefined) return;
  const birth: WindowsChildBirth = { pid: child.pid, spawnedAtMs: Date.now() };
  windowsChildBirths.set(child, birth);
  child.once("exit", () => {
    birth.exitedAtMs = Date.now();
  });
}

function getWindowsChildBirth(child: Pick<ChildProcess, "pid">): WindowsChildBirth | undefined {
  const birth = windowsChildBirths.get(child);
  if (!birth || birth.pid !== child.pid) return undefined;
  return birth;
}

interface TerminateWindowsTreeOptions {
  rootMode: "live" | "exited";
  spawnedAtMs?: number;
  exitedAtMs?: number;
}

function encodeWindowsTreeTerminateScript(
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
  const script = `$ProgressPreference = "SilentlyContinue"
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

function Add-ChildIfQualified($ch, $minCd, $maxCd, $queue) {
  if ($seen.ContainsKey($ch.Id)) { return $false }
  $chCd = Convert-CreationDate $ch.CdRaw
  if ($null -eq $chCd) { return $false }
  if ($null -ne $minCd -and $chCd -lt $minCd) { return $false }
  if ($null -ne $maxCd -and $chCd -gt $maxCd) { return $false }
  $seen[$ch.Id] = $chCd
  $queue.Enqueue([pscustomobject]@{ Id = $ch.Id; Cd = $chCd })
  return $true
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
          # uv_spawn completes CreateProcessW synchronously before Node records spawnedAtMs,
          # so the original root's CreationDate is <= spawnedAtMs (+50ms clock tick slack).
          $matchesBirth = ($SpawnedAtMs -lt 0) -or ($rootMs -ge ($SpawnedAtMs - 1000) -and $rootMs -le ($SpawnedAtMs + 50))
          if ($matchesBirth) {
            $seen[$RootPid] = $rootCd
            $queue.Enqueue([pscustomobject]@{ Id = $RootPid; Cd = $rootCd })
            $foundAny = $true
          }
        }
      }
      if (-not $seen.ContainsKey($RootPid) -and $SpawnedAtMs -ge 0 -and $byParent.ContainsKey($RootPid)) {
        $minCd = $epoch.AddMilliseconds($SpawnedAtMs - 500)
        $maxCd = if ($ExitedAtMs -ge 0) {
          $epoch.AddMilliseconds($ExitedAtMs + 50)
        } else {
          [DateTime]::UtcNow.AddMilliseconds(50)
        }
        # Always cap orphan discovery strictly before any replacement process occupying RootPid.
        if ($byId.ContainsKey($RootPid)) {
          $recycledCd = Convert-CreationDate $byId[$RootPid].CdRaw
          $recycledCap = if ($null -ne $recycledCd) { $recycledCd.AddTicks(-1) } else { $epoch.AddMilliseconds($SpawnedAtMs + 50) }
          if ($recycledCap -lt $maxCd) { $maxCd = $recycledCap }
        }
        foreach ($ch in $byParent[$RootPid]) {
          if (Add-ChildIfQualified $ch $minCd $maxCd $queue) {
            $foundAny = $true
          }
        }
      }
    } else {
      foreach ($parentId in @($seen.Keys)) {
        $parentCd = $seen[$parentId]
        if (-not $byParent.ContainsKey($parentId)) { continue }
        foreach ($ch in $byParent[$parentId]) {
          [void](Add-ChildIfQualified $ch $parentCd $null $queue)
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
          [void](Add-ChildIfQualified $ch $cur.Cd $null $queue)
        }
      }
    }

    $passProcs = New-Object System.Collections.Generic.List[System.Diagnostics.Process]
    foreach ($t in $targets) {
      $p = $null
      try {
        $p = [System.Diagnostics.Process]::GetProcessById($t.Id)
      } catch [System.ArgumentException] {
        # Confirmed exited between snapshot and OpenProcess.
        continue
      }
      try {
        $startTime = $p.StartTime.ToUniversalTime()
      } catch [System.InvalidOperationException] {
        $hasExited = $p.HasExited
        $p.Dispose()
        if ($hasExited) { continue }
        throw
      } catch {
        $p.Dispose()
        throw
      }
      # DMTF CreationDate truncates FILETIME (100ns ticks) to 1us (10 ticks); allow <= 10 ticks
      # for sub-microsecond rounding so a recycled PID cannot match the snapshot record.
      $diffTicks = [Math]::Abs($startTime.Ticks - $t.Cd.Ticks)
      if ($diffTicks -le 10) {
        $procs.Add($p)
        $passProcs.Add($p)
      } else {
        $p.Dispose()
      }
    }

    foreach ($p in $passProcs) {
      try {
        if (-not $p.HasExited) { $p.Kill() }
      } catch [System.InvalidOperationException] {
        if (-not $p.HasExited) { throw }
      } catch [System.ComponentModel.Win32Exception] {
        if (-not $p.HasExited) { throw }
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
  return Buffer.from(script, "utf16le").toString("base64");
}

function hasChildExited(child: Pick<ChildProcess, "exitCode" | "signalCode">): boolean {
  return child.exitCode !== null || child.signalCode !== null;
}

function classifyWindowsTreeError(error: unknown): "gone" | "retry" | "throw" {
  if (!(error instanceof Error)) return "throw";
  if ("killed" in error && error.killed === true) return "throw";
  if ("code" in error && error.code === 128) return "gone";
  if ("code" in error && error.code === 1) return "retry";
  return "throw";
}

/** Force-stops a Windows process tree and waits until opened descendant handles are signaled. */
export async function terminateWindowsChild(
  child: Pick<ChildProcess, "pid" | "exitCode" | "signalCode">,
  exec: ExecFn,
): Promise<void> {
  const birth = getWindowsChildBirth(child);
  const pid = child.pid;
  if (pid === undefined || birth?.terminated) return;
  if (hasChildExited(child) && !birth) return;

  const command = windowsPowerShellPath();
  for (let attempt = 0; attempt < 3; attempt++) {
    // Re-read exit state before each retry so a wrapper that exited during an earlier attempt
    // switches to orphan-only mode instead of retrying a live kill against a potentially reused PID.
    const hasExited = hasChildExited(child);
    if (hasExited && !birth) return;
    const encoded = encodeWindowsTreeTerminateScript(pid, {
      rootMode: hasExited ? "exited" : "live",
      spawnedAtMs: birth?.spawnedAtMs,
      exitedAtMs: birth?.exitedAtMs,
    });
    try {
      await exec(command, ["-NoProfile", "-NonInteractive", "-EncodedCommand", encoded], {
        shell: false,
        timeout: WINDOWS_TREE_EXEC_TIMEOUT_MS,
      });
      if (birth) birth.terminated = true;
      return;
    } catch (error) {
      const outcome = classifyWindowsTreeError(error);
      if (outcome === "gone") {
        if (birth) birth.terminated = true;
        return;
      }
      // Retry transient enumeration races (exit code 1) rather than returning with descendants alive.
      if (outcome !== "retry" || attempt === 2) throw error;
    }
  }
}
