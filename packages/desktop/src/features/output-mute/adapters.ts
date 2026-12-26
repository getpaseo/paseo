import { execFile } from "node:child_process";

const COMMAND_TIMEOUT_MS = 2_000;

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
  | { status: "unmuted" }
  | { status: "unsupported" };

export interface OutputMuteAdapter {
  readMuted(): Promise<OutputMuteReadResult>;
  setMuted(muted: boolean): Promise<boolean>;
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
        return { status: "unmuted" };
      }
      return { status: "unsupported" };
    },
    async setMuted(muted) {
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

function parseWpctlMuteState(stdout: string): OutputMuteReadResult {
  if (!/^Volume:/i.test(stdout.trim())) {
    return { status: "unsupported" };
  }
  return /\[MUTED\]/i.test(stdout) ? { status: "muted" } : { status: "unmuted" };
}

function parsePactlMuteState(stdout: string): OutputMuteReadResult {
  if (/\byes\b/i.test(stdout)) {
    return { status: "muted" };
  }
  if (/\bno\b/i.test(stdout)) {
    return { status: "unmuted" };
  }
  return { status: "unsupported" };
}

function createLinuxOutputMuteAdapter(runCommand: CommandRunner): OutputMuteAdapter {
  let activeTool: LinuxAudioTool | null = null;

  async function readWithTool(tool: LinuxAudioTool): Promise<OutputMuteReadResult | null> {
    if (tool === "wpctl") {
      const result = await runCommand(
        "wpctl",
        ["get-volume", "@DEFAULT_AUDIO_SINK@"],
        COMMAND_TIMEOUT_MS,
      );
      if (result.notFound || result.exitCode !== 0) {
        return null;
      }
      return parseWpctlMuteState(result.stdout);
    }

    const result = await runCommand(
      "pactl",
      ["get-sink-mute", "@DEFAULT_SINK@"],
      COMMAND_TIMEOUT_MS,
    );
    if (result.notFound || result.exitCode !== 0) {
      return null;
    }
    return parsePactlMuteState(result.stdout);
  }

  async function setWithTool(tool: LinuxAudioTool, muted: boolean): Promise<boolean> {
    const flag = muted ? "1" : "0";
    if (tool === "wpctl") {
      const result = await runCommand(
        "wpctl",
        ["set-mute", "@DEFAULT_AUDIO_SINK@", flag],
        COMMAND_TIMEOUT_MS,
      );
      return !result.notFound && result.exitCode === 0;
    }

    const result = await runCommand(
      "pactl",
      ["set-sink-mute", "@DEFAULT_SINK@", flag],
      COMMAND_TIMEOUT_MS,
    );
    return !result.notFound && result.exitCode === 0;
  }

  return {
    async readMuted() {
      const tools: readonly LinuxAudioTool[] = ["wpctl", "pactl"];
      for (const tool of tools) {
        const parsed = await readWithTool(tool);
        if (parsed !== null) {
          activeTool = tool;
          return parsed;
        }
      }
      activeTool = null;
      return { status: "unsupported" };
    },
    async setMuted(muted) {
      if (activeTool !== null) {
        return setWithTool(activeTool, muted);
      }
      for (const tool of ["wpctl", "pactl"] as const) {
        if (await setWithTool(tool, muted)) {
          activeTool = tool;
          return true;
        }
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
