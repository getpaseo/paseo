import { execFile } from "node:child_process";

const COMMAND_TIMEOUT_MS = 2_000;
const MACOS_DEFAULT_DEVICE_ID = "default";
const WPCTL_DEFAULT_SINK = "@DEFAULT_AUDIO_SINK@";
const PACTL_DEFAULT_SINK = "@DEFAULT_SINK@";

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
  | { status: "unmuted"; deviceId: string }
  | { status: "unsupported" };

export interface OutputMuteAdapter {
  readMuted(): Promise<OutputMuteReadResult>;
  setMuted(deviceId: string, muted: boolean): Promise<boolean>;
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
        return { status: "unmuted", deviceId: MACOS_DEFAULT_DEVICE_ID };
      }
      return { status: "unsupported" };
    },
    async setMuted(_deviceId, muted) {
      const result = await runCommand(
        "osascript",
        ["-e", `set volume output muted ${muted ? "true" : "false"}`],
        COMMAND_TIMEOUT_MS,
      );
      return result.exitCode === 0 && !result.notFound;
    },
  };
}

type LinuxAudioTool = "wpctl" | "pactl";

function parseWpctlSinkId(stdout: string): string | null {
  const match = /^id\s+(\d+)\b/m.exec(stdout);
  return match?.[1] ?? null;
}

function parseWpctlMuteState(stdout: string, deviceId: string): OutputMuteReadResult {
  if (!/^Volume:/i.test(stdout.trim())) {
    return { status: "unsupported" };
  }
  return /\[MUTED\]/i.test(stdout) ? { status: "muted" } : { status: "unmuted", deviceId };
}

function parsePactlMuteState(stdout: string, deviceId: string): OutputMuteReadResult {
  if (/\byes\b/i.test(stdout)) {
    return { status: "muted" };
  }
  if (/\bno\b/i.test(stdout)) {
    return { status: "unmuted", deviceId };
  }
  return { status: "unsupported" };
}

function createLinuxOutputMuteAdapter(runCommand: CommandRunner): OutputMuteAdapter {
  let activeTool: LinuxAudioTool | null = null;

  async function resolveWpctlTarget(): Promise<string> {
    const inspect = await runCommand("wpctl", ["inspect", WPCTL_DEFAULT_SINK], COMMAND_TIMEOUT_MS);
    if (!inspect.notFound && inspect.exitCode === 0) {
      const id = parseWpctlSinkId(inspect.stdout);
      if (id !== null) {
        return id;
      }
    }
    return WPCTL_DEFAULT_SINK;
  }

  async function resolvePactlTarget(): Promise<string> {
    const defaultSink = await runCommand("pactl", ["get-default-sink"], COMMAND_TIMEOUT_MS);
    if (!defaultSink.notFound && defaultSink.exitCode === 0) {
      const sinkName = defaultSink.stdout.trim();
      if (sinkName.length > 0) {
        return sinkName;
      }
    }
    return PACTL_DEFAULT_SINK;
  }

  async function readWithTool(tool: LinuxAudioTool): Promise<OutputMuteReadResult | null> {
    if (tool === "wpctl") {
      const target = await resolveWpctlTarget();
      const result = await runCommand("wpctl", ["get-volume", target], COMMAND_TIMEOUT_MS);
      if (result.notFound || result.exitCode !== 0) {
        return null;
      }
      return parseWpctlMuteState(result.stdout, target);
    }

    const target = await resolvePactlTarget();
    const result = await runCommand("pactl", ["get-sink-mute", target], COMMAND_TIMEOUT_MS);
    if (result.notFound || result.exitCode !== 0) {
      return null;
    }
    return parsePactlMuteState(result.stdout, target);
  }

  async function setWithTool(
    tool: LinuxAudioTool,
    deviceId: string,
    muted: boolean,
  ): Promise<boolean> {
    const flag = muted ? "1" : "0";
    if (tool === "wpctl") {
      const result = await runCommand("wpctl", ["set-mute", deviceId, flag], COMMAND_TIMEOUT_MS);
      return !result.notFound && result.exitCode === 0;
    }

    const result = await runCommand("pactl", ["set-sink-mute", deviceId, flag], COMMAND_TIMEOUT_MS);
    return !result.notFound && result.exitCode === 0;
  }

  return {
    async readMuted() {
      const tools: readonly LinuxAudioTool[] = ["wpctl", "pactl"];
      for (const tool of tools) {
        const parsed = await readWithTool(tool);
        if (parsed !== null) {
          activeTool = parsed.status === "unsupported" ? null : tool;
          return parsed;
        }
      }
      activeTool = null;
      return { status: "unsupported" };
    },
    async setMuted(deviceId, muted) {
      if (activeTool === null) {
        return false;
      }
      return setWithTool(activeTool, deviceId, muted);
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
