import { execFile } from "node:child_process";

const COMMAND_TIMEOUT_MS = 2_000;
const WPCTL_DEFAULT_SINK = "@DEFAULT_AUDIO_SINK@";
const PACTL_DEFAULT_SINK = "@DEFAULT_SINK@";

export type OutputMuteBackend = "osascript" | "wpctl" | "pactl";

export interface OutputMuteTarget {
  readonly backend: OutputMuteBackend;
  readonly deviceId: string;
}

export interface CommandResult {
  exitCode: number;
  stdout: string;
  stderr: string;
  notFound?: boolean;
}

export type CommandRunner = (
  command: string,
  args: readonly string[],
  timeoutMs: number,
) => Promise<CommandResult>;

export type OutputMuteReadResult =
  | { status: "muted" }
  | { status: "unmuted"; target: OutputMuteTarget }
  | { status: "unsupported" };

export interface OutputMuteAdapter {
  readMuted(): Promise<OutputMuteReadResult>;
  setMuted(target: OutputMuteTarget, muted: boolean): Promise<boolean>;
}

const NOOP_ADAPTER: OutputMuteAdapter = {
  readMuted: async () => ({ status: "unsupported" }),
  setMuted: async () => false,
};

function runOsCommand(
  command: string,
  args: readonly string[],
  timeoutMs: number,
): Promise<CommandResult> {
  return new Promise((resolve) => {
    execFile(
      command,
      [...args],
      { timeout: timeoutMs, windowsHide: true, encoding: "utf8" },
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

function createMacOsOutputMuteAdapter(runCommand: CommandRunner): OutputMuteAdapter {
  return {
    async readMuted() {
      const result = await runCommand(
        "osascript",
        ["-e", "output muted of (get volume settings)"],
        COMMAND_TIMEOUT_MS,
      );
      if (result.exitCode !== 0 || result.notFound) {
        return { status: "unsupported" };
      }
      const value = result.stdout.trim().toLowerCase();
      if (value === "true") {
        return { status: "muted" };
      }
      if (value === "false") {
        // osascript has no per-device mute API; it always targets the current default output.
        return { status: "unmuted", target: { backend: "osascript", deviceId: "default" } };
      }
      return { status: "unsupported" };
    },
    async setMuted(target, muted) {
      if (target.backend !== "osascript") {
        return false;
      }
      const result = await runCommand(
        "osascript",
        ["-e", `set volume output muted ${muted ? "true" : "false"}`],
        COMMAND_TIMEOUT_MS,
      );
      return result.exitCode === 0 && !result.notFound;
    },
  };
}

function parseWpctlSinkId(stdout: string): string | null {
  const match = /^id\s+(\d+)\b/m.exec(stdout);
  return match?.[1] ?? null;
}

function parseWpctlMuteState(stdout: string, deviceId: string): OutputMuteReadResult {
  if (!/^Volume:/i.test(stdout.trim())) {
    return { status: "unsupported" };
  }
  return /\[MUTED\]/i.test(stdout)
    ? { status: "muted" }
    : { status: "unmuted", target: { backend: "wpctl", deviceId } };
}

function parsePactlMuteState(stdout: string, deviceId: string): OutputMuteReadResult {
  if (/\byes\b/i.test(stdout)) {
    return { status: "muted" };
  }
  if (/\bno\b/i.test(stdout)) {
    return { status: "unmuted", target: { backend: "pactl", deviceId } };
  }
  return { status: "unsupported" };
}

function createLinuxOutputMuteAdapter(runCommand: CommandRunner): OutputMuteAdapter {
  async function resolveWpctlTarget(): Promise<string | null> {
    const inspect = await runCommand("wpctl", ["inspect", WPCTL_DEFAULT_SINK], COMMAND_TIMEOUT_MS);
    if (inspect.notFound || inspect.exitCode !== 0) {
      return null;
    }
    return parseWpctlSinkId(inspect.stdout);
  }

  async function resolvePactlTarget(): Promise<string | null> {
    const defaultSink = await runCommand("pactl", ["get-default-sink"], COMMAND_TIMEOUT_MS);
    if (defaultSink.notFound || defaultSink.exitCode !== 0) {
      return null;
    }
    const sinkName = defaultSink.stdout.trim();
    if (sinkName.length === 0 || sinkName === PACTL_DEFAULT_SINK) {
      return null;
    }
    return sinkName;
  }

  async function readWithWpctl(): Promise<OutputMuteReadResult | null> {
    const deviceId = await resolveWpctlTarget();
    if (deviceId === null) {
      return null;
    }
    const result = await runCommand("wpctl", ["get-volume", deviceId], COMMAND_TIMEOUT_MS);
    if (result.notFound || result.exitCode !== 0) {
      return null;
    }
    return parseWpctlMuteState(result.stdout, deviceId);
  }

  async function readWithPactl(): Promise<OutputMuteReadResult | null> {
    const deviceId = await resolvePactlTarget();
    if (deviceId === null) {
      return null;
    }
    const result = await runCommand("pactl", ["get-sink-mute", deviceId], COMMAND_TIMEOUT_MS);
    if (result.notFound || result.exitCode !== 0) {
      return null;
    }
    return parsePactlMuteState(result.stdout, deviceId);
  }

  return {
    async readMuted() {
      const wpctl = await readWithWpctl();
      if (wpctl !== null) {
        return wpctl;
      }
      const pactl = await readWithPactl();
      if (pactl !== null) {
        return pactl;
      }
      return { status: "unsupported" };
    },
    async setMuted(target, muted) {
      const flag = muted ? "1" : "0";
      if (target.backend === "wpctl") {
        const result = await runCommand(
          "wpctl",
          ["set-mute", target.deviceId, flag],
          COMMAND_TIMEOUT_MS,
        );
        return !result.notFound && result.exitCode === 0;
      }
      if (target.backend === "pactl") {
        const result = await runCommand(
          "pactl",
          ["set-sink-mute", target.deviceId, flag],
          COMMAND_TIMEOUT_MS,
        );
        return !result.notFound && result.exitCode === 0;
      }
      return false;
    },
  };
}

export function createSystemOutputMuteAdapter(options: {
  platform: NodeJS.Platform;
  runCommand?: CommandRunner;
}): OutputMuteAdapter {
  const runCommand = options.runCommand ?? runOsCommand;
  switch (options.platform) {
    case "darwin":
      return createMacOsOutputMuteAdapter(runCommand);
    case "linux":
      return createLinuxOutputMuteAdapter(runCommand);
    default:
      return NOOP_ADAPTER;
  }
}
