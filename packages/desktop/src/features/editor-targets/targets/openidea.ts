import type { EditorTarget, EditorTargetLaunchInput, EditorTargetRuntime } from "../target.js";

function commands(runtime: EditorTargetRuntime): string[] {
  const candidates = ["openidea"];
  if (runtime.platform === "darwin") {
    candidates.push("/Applications/OpenIDEA.app/Contents/Resources/bin/openidea");
    if (runtime.env.HOME) {
      candidates.push(
        `${runtime.env.HOME}/Applications/OpenIDEA.app/Contents/Resources/bin/openidea`,
      );
    }
  }
  return candidates;
}

function launchArgs(input: EditorTargetLaunchInput): string[] {
  if (!input.filePath) return [input.workspacePath];
  const args = [input.workspacePath];
  if (input.line) args.push("--line", String(input.line));
  if (input.column) args.push("--column", String(input.column));
  args.push(input.filePath);
  return args;
}

export const openideaTarget: EditorTarget = {
  id: "openidea",
  async describe(runtime) {
    return {
      id: this.id,
      label: "OpenIDEA",
      kind: "editor",
      icon: await runtime.loadIcon("openidea.png"),
    };
  },
  async isInstalled(runtime) {
    return runtime.resolveCommand(commands(runtime)) !== null;
  },
  async launch(input, runtime) {
    const command = runtime.resolveCommand(commands(runtime));
    if (!command) throw new Error("OpenIDEA is not installed");
    await runtime.spawnDetached({ command, args: launchArgs(input) });
  },
};
