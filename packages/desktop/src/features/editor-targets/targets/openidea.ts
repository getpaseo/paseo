import type { EditorTarget, EditorTargetRuntime } from "../target.js";

function resolveLauncher(runtime: EditorTargetRuntime): string | null {
  const cli = runtime.resolveCommand(["openidea"]);
  if (cli) return cli;
  const bundle = runtime.getMacApplicationBundle("OpenIDEA");
  if (!bundle) return null;
  const launcher = `${bundle}/Contents/Resources/bin/openidea`;
  return runtime.pathExists(launcher) ? launcher : null;
}

export const openIdeaTarget: EditorTarget = {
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
    return resolveLauncher(runtime) !== null;
  },
  async launch(input, runtime) {
    const command = resolveLauncher(runtime);
    if (!command) throw new Error("OpenIDEA is not installed");
    const args = [input.workspacePath];
    if (input.filePath) {
      // OpenIDEA applies position flags to the next path.
      if (input.line) args.push("--line", String(input.line));
      if (input.column) args.push("--column", String(input.column));
      args.push(input.filePath);
    }
    await runtime.spawnDetached({ command, args });
  },
};
