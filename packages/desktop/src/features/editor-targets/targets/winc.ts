import type { EditorTarget, EditorTargetLaunchInput, EditorTargetRuntime } from "../target.js";

function commands(runtime: EditorTargetRuntime): string[] {
  const candidates = ["winc"];
  // The macOS `winc` shell command is a symlink to the bundle executable, and installing it is optional.
  if (runtime.platform === "darwin") {
    candidates.push("/Applications/Winc.app/Contents/MacOS/winc");
    if (runtime.env.HOME) {
      candidates.push(`${runtime.env.HOME}/Applications/Winc.app/Contents/MacOS/winc`);
    }
  }
  if (runtime.platform === "win32") {
    if (runtime.env.LOCALAPPDATA) {
      candidates.push(`${runtime.env.LOCALAPPDATA}/Programs/winc/winc.exe`);
    }
    if (runtime.env.ProgramFiles) {
      candidates.push(`${runtime.env.ProgramFiles}/winc/winc.exe`);
    }
  }
  return candidates;
}

function location(input: EditorTargetLaunchInput): string {
  if (!input.line) return input.filePath!;
  return input.column
    ? `${input.filePath}:${input.line}:${input.column}`
    : `${input.filePath}:${input.line}`;
}

export const wincTarget: EditorTarget = {
  id: "winc",
  async describe() {
    return {
      id: this.id,
      label: "Winc",
      kind: "editor",
      icon: { kind: "symbol", name: "terminal" },
    };
  },
  async isInstalled(runtime) {
    return runtime.resolveCommand(commands(runtime)) !== null;
  },
  async launch(input, runtime) {
    const command = runtime.resolveCommand(commands(runtime));
    if (!command) throw new Error("Winc is not installed");
    await runtime.spawnDetached({
      command,
      args: input.filePath ? [input.workspacePath, location(input)] : [input.workspacePath],
    });
  },
};
