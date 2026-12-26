import { execFile } from "node:child_process";

const COMMAND_TIMEOUT_MS = 2_000;
const WPCTL_DEFAULT_SINK = "@DEFAULT_AUDIO_SINK@";
const PACTL_DEFAULT_SINK = "@DEFAULT_SINK@";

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

export interface CommandResult {
  exitCode: number;
  stdout: string;
  stderr: string;
  notFound?: boolean;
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
          resolve({ exitCode: 0, stdout: stdout ?? "", stderr: stderr ?? "" });
          return;
        }
        const nodeError = error as NodeJS.ErrnoException;
        if (nodeError.code === "ENOENT") {
          resolve({ exitCode: -1, stdout: "", stderr: "", notFound: true });
          return;
        }
        resolve({
          exitCode: typeof nodeError.code === "number" ? nodeError.code : 1,
          stdout: stdout ?? "",
          stderr: stderr ?? nodeError.message,
        });
      },
    );
  });
}

function createMacOsOutputMutePlatform(runCommand: CommandRunner): OutputMutePlatform {
  return {
    async muteIfUnmuted() {
      const result = await runCommand(
        "osascript",
        MACOS_MUTE_IF_UNMUTED_ARGS,
        buildCommandOptions(),
      );
      if (result.notFound || result.exitCode !== 0 || result.stdout.trim() !== "muted") {
        return null;
      }
      // osascript has no per-device mute API; restore targets the current default output.
      return async () => {
        await runCommand(
          "osascript",
          ["-e", "set volume output muted false"],
          buildCommandOptions(),
        );
      };
    },
  };
}

function parseWpctlSinkId(stdout: string): string | null {
  const match = /^id\s+(\d+)\b/m.exec(stdout);
  return match?.[1] ?? null;
}

type WpctlOutcome =
  | { kind: "unavailable" }
  | { kind: "handled"; restore: OutputMuteRestore | null };

function createLinuxOutputMutePlatform(runCommand: CommandRunner): OutputMutePlatform {
  async function tryMuteWithWpctl(): Promise<WpctlOutcome> {
    const inspect = await runCommand(
      "wpctl",
      ["inspect", WPCTL_DEFAULT_SINK],
      buildCommandOptions(),
    );
    if (inspect.notFound || inspect.exitCode !== 0) {
      return { kind: "unavailable" };
    }
    const sinkId = parseWpctlSinkId(inspect.stdout);
    if (sinkId === null) {
      return { kind: "unavailable" };
    }

    const volume = await runCommand("wpctl", ["get-volume", sinkId], buildCommandOptions());
    if (volume.notFound || volume.exitCode !== 0 || !/^Volume:/i.test(volume.stdout.trim())) {
      return { kind: "unavailable" };
    }
    if (/\[MUTED\]/i.test(volume.stdout)) {
      return { kind: "handled", restore: null };
    }

    const muted = await runCommand("wpctl", ["set-mute", sinkId, "1"], buildCommandOptions());
    if (muted.notFound || muted.exitCode !== 0) {
      return { kind: "handled", restore: null };
    }
    return {
      kind: "handled",
      restore: async () => {
        await runCommand("wpctl", ["set-mute", sinkId, "0"], buildCommandOptions());
      },
    };
  }

  async function tryMuteWithPactl(): Promise<OutputMuteRestore | null> {
    const defaultSink = await runCommand("pactl", ["get-default-sink"], buildCommandOptions());
    if (defaultSink.notFound || defaultSink.exitCode !== 0) {
      return null;
    }
    const sinkName = defaultSink.stdout.trim();
    if (sinkName.length === 0 || sinkName === PACTL_DEFAULT_SINK) {
      return null;
    }

    const state = await runCommand("pactl", ["get-sink-mute", sinkName], buildCommandOptions());
    if (state.notFound || state.exitCode !== 0) {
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
    if (muted.notFound || muted.exitCode !== 0) {
      return null;
    }
    return async () => {
      await runCommand("pactl", ["set-sink-mute", sinkName, "0"], buildCommandOptions());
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

export function createSystemOutputMutePlatform(options: {
  platform: NodeJS.Platform;
  runCommand?: CommandRunner;
}): OutputMutePlatform {
  const runCommand = options.runCommand ?? runOsCommand;
  switch (options.platform) {
    case "darwin":
      return createMacOsOutputMutePlatform(runCommand);
    case "linux":
      return createLinuxOutputMutePlatform(runCommand);
    default:
      return NOOP_PLATFORM;
  }
}
