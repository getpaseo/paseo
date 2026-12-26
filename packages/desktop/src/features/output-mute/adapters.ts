import { execFile } from "node:child_process";
import path from "node:path";

const COMMAND_TIMEOUT_MS = 2_000;
const WPCTL_DEFAULT_SINK = "@DEFAULT_AUDIO_SINK@";
const PACTL_DEFAULT_SINK = "@DEFAULT_SINK@";
const WINDOWS_HELPER_FILENAME = "paseo-output-mute.exe";

const MACOS_MUTE_IF_UNMUTED_ARGS = [
  "-e",
  "if output muted of (get volume settings) is false then",
  "-e",
  "set volume output muted true",
  "-e",
  'return "muted"',
  "-e",
  "end if",
] as const;

export type OutputMuteRestore = () => Promise<void>;

export interface OutputMutePlatform {
  /** Mutes default output only if currently unmuted; returns a bound restore callback or null. */
  muteIfUnmuted(): Promise<OutputMuteRestore | null>;
}

export type OutputMuteLogger = (message: string, details?: unknown) => void;

export interface CommandResult {
  ok: boolean;
  stdout: string;
  stderr: string;
  errorCode?: string;
}

export interface CommandOptions {
  readonly timeoutMs: number;
  readonly env: NodeJS.ProcessEnv;
}

export type CommandRunner = (
  command: string,
  args: readonly string[],
  options: CommandOptions,
) => Promise<CommandResult>;

const NOOP_PLATFORM: OutputMutePlatform = {
  muteIfUnmuted: async () => null,
};

function defaultWarn(message: string, details?: unknown): void {
  console.warn(message, details);
}

function buildCommandOptions(): CommandOptions {
  return {
    timeoutMs: COMMAND_TIMEOUT_MS,
    env: { ...process.env, LC_ALL: "C" },
  };
}

function runOsCommand(
  command: string,
  args: readonly string[],
  options: CommandOptions,
): Promise<CommandResult> {
  return new Promise((resolve) => {
    execFile(
      command,
      [...args],
      { timeout: options.timeoutMs, env: options.env, windowsHide: true, encoding: "utf8" },
      (error, stdout, stderr) => {
        if (!error) {
          resolve({ ok: true, stdout: stdout ?? "", stderr: stderr ?? "" });
          return;
        }
        const nodeError = error as NodeJS.ErrnoException;
        resolve({
          ok: false,
          stdout: stdout ?? "",
          stderr: stderr || nodeError.message,
          errorCode: nodeError.code,
        });
      },
    );
  });
}

function createMacOsOutputMutePlatform(
  runCommand: CommandRunner,
  warn: OutputMuteLogger,
): OutputMutePlatform {
  return {
    async muteIfUnmuted() {
      const result = await runCommand(
        "osascript",
        MACOS_MUTE_IF_UNMUTED_ARGS,
        buildCommandOptions(),
      );
      if (!result.ok) {
        warn("[output-mute] failed to mute audio output via osascript", result.stderr);
        return null;
      }
      if (result.stdout.trim() !== "muted") {
        return null;
      }
      // osascript has no per-device mute API; restore targets the current default output.
      return async () => {
        const unmuted = await runCommand(
          "osascript",
          ["-e", "set volume output muted false"],
          buildCommandOptions(),
        );
        if (!unmuted.ok) {
          throw new Error(
            `osascript restore failed: ${unmuted.stderr || "command exited non-zero"}`,
          );
        }
      };
    },
  };
}

function parseWpctlSinkId(stdout: string): string | null {
  const match = /^id\s+(\d+)\b/m.exec(stdout);
  return match?.[1] ?? null;
}

function parseWpctlNodeName(stdout: string): string | null {
  const match = /^\s*\*?\s*node\.name\s*=\s*"([^"]+)"/m.exec(stdout);
  return match?.[1] ?? null;
}

type WpctlOutcome =
  | { kind: "unavailable" }
  | { kind: "handled"; restore: OutputMuteRestore | null };

function createLinuxOutputMutePlatform(
  runCommand: CommandRunner,
  warn: OutputMuteLogger,
): OutputMutePlatform {
  async function tryMuteWithWpctl(): Promise<WpctlOutcome> {
    const inspect = await runCommand(
      "wpctl",
      ["inspect", WPCTL_DEFAULT_SINK],
      buildCommandOptions(),
    );
    if (!inspect.ok) {
      return { kind: "unavailable" };
    }
    const sinkId = parseWpctlSinkId(inspect.stdout);
    const nodeName = parseWpctlNodeName(inspect.stdout);
    if (sinkId === null || nodeName === null) {
      return { kind: "unavailable" };
    }

    const volume = await runCommand("wpctl", ["get-volume", sinkId], buildCommandOptions());
    if (!volume.ok || !/^Volume:/i.test(volume.stdout.trim())) {
      return { kind: "unavailable" };
    }
    if (/\[MUTED\]/i.test(volume.stdout)) {
      return { kind: "handled", restore: null };
    }

    const muted = await runCommand("wpctl", ["set-mute", sinkId, "1"], buildCommandOptions());
    if (!muted.ok) {
      warn("[output-mute] failed to mute audio output via wpctl", {
        sinkId,
        stderr: muted.stderr,
      });
      return { kind: "handled", restore: null };
    }
    return {
      kind: "handled",
      restore: async () => {
        const current = await runCommand("wpctl", ["inspect", sinkId], buildCommandOptions());
        if (!current.ok) {
          warn("[output-mute] skipping wpctl unmute because sink could not be inspected", {
            sinkId,
            nodeName,
            stderr: current.stderr,
          });
          return;
        }
        const currentNodeName = parseWpctlNodeName(current.stdout);
        if (currentNodeName !== nodeName) {
          warn("[output-mute] skipping wpctl unmute because sink identity changed", {
            sinkId,
            expectedNodeName: nodeName,
            actualNodeName: currentNodeName,
          });
          return;
        }
        const unmuted = await runCommand("wpctl", ["set-mute", sinkId, "0"], buildCommandOptions());
        if (!unmuted.ok) {
          throw new Error(
            `wpctl set-mute ${sinkId} 0 failed: ${unmuted.stderr || "command exited non-zero"}`,
          );
        }
      },
    };
  }

  async function tryMuteWithPactl(): Promise<OutputMuteRestore | null> {
    const defaultSink = await runCommand("pactl", ["get-default-sink"], buildCommandOptions());
    if (!defaultSink.ok) {
      return null;
    }
    const sinkName = defaultSink.stdout.trim();
    if (sinkName.length === 0 || sinkName === PACTL_DEFAULT_SINK) {
      return null;
    }

    const state = await runCommand("pactl", ["get-sink-mute", sinkName], buildCommandOptions());
    if (!state.ok) {
      return null;
    }
    const match = /^Mute:\s*(yes|no)\b/im.exec(state.stdout);
    if (!match || match[1].toLowerCase() !== "no") {
      return null;
    }

    const muted = await runCommand(
      "pactl",
      ["set-sink-mute", sinkName, "1"],
      buildCommandOptions(),
    );
    if (!muted.ok) {
      warn("[output-mute] failed to mute audio output via pactl", {
        sinkName,
        stderr: muted.stderr,
      });
      return null;
    }
    return async () => {
      const unmuted = await runCommand(
        "pactl",
        ["set-sink-mute", sinkName, "0"],
        buildCommandOptions(),
      );
      if (!unmuted.ok) {
        throw new Error(
          `pactl set-sink-mute ${sinkName} 0 failed: ${unmuted.stderr || "command exited non-zero"}`,
        );
      }
    };
  }

  return {
    async muteIfUnmuted() {
      const wpctl = await tryMuteWithWpctl();
      if (wpctl.kind === "handled") {
        return wpctl.restore;
      }
      return tryMuteWithPactl();
    },
  };
}

export interface OutputMuteAppLayout {
  readonly isPackaged: boolean;
  readonly resourcesPath: string;
  readonly packageRoot: string;
  readonly arch: string;
}

export function resolveWindowsOutputMuteHelperPath(layout: OutputMuteAppLayout): string {
  if (layout.isPackaged) {
    return path.join(layout.resourcesPath, "bin", WINDOWS_HELPER_FILENAME);
  }
  return path.join(
    layout.packageRoot,
    "native",
    "output-mute",
    "dist",
    `win32-${layout.arch}`,
    WINDOWS_HELPER_FILENAME,
  );
}

function createWindowsOutputMutePlatform(
  runCommand: CommandRunner,
  warn: OutputMuteLogger,
  helperPath: string,
): OutputMutePlatform {
  let missingHelperWarned = false;

  function warnMissingHelperOnce(): void {
    if (missingHelperWarned) {
      return;
    }
    missingHelperWarned = true;
    warn("[output-mute] Windows output-mute helper not found; skipping mute", {
      helperPath,
    });
  }

  return {
    async muteIfUnmuted() {
      const result = await runCommand(helperPath, ["mute"], buildCommandOptions());
      if (!result.ok) {
        if (result.errorCode === "ENOENT") {
          warnMissingHelperOnce();
        } else {
          warn("[output-mute] failed to mute audio output via Windows helper", result.stderr);
        }
        return null;
      }
      const deviceId = result.stdout.trim();
      if (deviceId.length === 0) {
        return null;
      }
      return async () => {
        const unmuted = await runCommand(helperPath, ["unmute", deviceId], buildCommandOptions());
        if (!unmuted.ok) {
          throw new Error(
            `Windows output-mute restore failed: ${unmuted.stderr || "command exited non-zero"}`,
          );
        }
      };
    },
  };
}

export function createSystemOutputMutePlatform(options: {
  platform: NodeJS.Platform;
  layout?: OutputMuteAppLayout;
  runCommand?: CommandRunner;
  warn?: OutputMuteLogger;
}): OutputMutePlatform {
  const runCommand = options.runCommand ?? runOsCommand;
  const warn = options.warn ?? defaultWarn;
  switch (options.platform) {
    case "darwin":
      return createMacOsOutputMutePlatform(runCommand, warn);
    case "linux":
      return createLinuxOutputMutePlatform(runCommand, warn);
    case "win32": {
      if (!options.layout) {
        throw new Error("createSystemOutputMutePlatform requires layout on win32");
      }
      return createWindowsOutputMutePlatform(
        runCommand,
        warn,
        resolveWindowsOutputMuteHelperPath(options.layout),
      );
    }
    default:
      return NOOP_PLATFORM;
  }
}
