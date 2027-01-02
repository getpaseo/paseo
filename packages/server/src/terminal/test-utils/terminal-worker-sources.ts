import { chmodSync, mkdirSync, writeFileSync } from "node:fs";
import path from "node:path";
import { resolveNodePtyRuntimePackage } from "../pty/runtime-package/index.js";
import type { WorkerRuntimePackage } from "../terminal-worker-runtime.js";

// A built bundle directory shaped like dist/server/terminal-worker/.
export function makeTerminalWorkerBundle({
  makeDir,
  bundleSource = "export {};\n",
  ghosttyVtWasm = "vt wasm",
}: {
  /** Creates a temporary directory the caller cleans up. */
  makeDir: (prefix: string) => string;
  bundleSource?: string;
  ghosttyVtWasm?: string;
}): string {
  const bundleDirectory = makeDir("tw-bundle-");
  writeFileSync(path.join(bundleDirectory, "terminal-worker.mjs"), bundleSource);
  mkdirSync(path.join(bundleDirectory, "shell-integration", "zsh"), { recursive: true });
  writeFileSync(path.join(bundleDirectory, "shell-integration", "zsh", ".zshenv"), "# zsh\n");
  mkdirSync(path.join(bundleDirectory, "wasm"));
  writeFileSync(path.join(bundleDirectory, "wasm", "ghostty-vt.wasm"), ghosttyVtWasm);
  writeFileSync(path.join(bundleDirectory, "wasm", "ghostty-callbacks.wasm"), "callbacks wasm");
  return bundleDirectory;
}

// A built bundle directory and a node-pty package shaped like the real ones.
export function makeTerminalWorkerSources({
  makeDir,
  bundleSource = "export {};\n",
  ghosttyVtWasm = "vt wasm",
  nodePtyPackageJson = '{"version":"1.2.3"}\n',
}: {
  /** Creates a temporary directory the caller cleans up. */
  makeDir: (prefix: string) => string;
  bundleSource?: string;
  ghosttyVtWasm?: string;
  nodePtyPackageJson?: string;
}): {
  bundleDirectory: string;
  nodePtyDirectory: string;
  packages: WorkerRuntimePackage[];
} {
  const bundleDirectory = makeTerminalWorkerBundle({ makeDir, bundleSource, ghosttyVtWasm });
  const nodePtyDirectory = makeDir("tw-node-pty-");
  writeFileSync(path.join(nodePtyDirectory, "package.json"), nodePtyPackageJson);
  mkdirSync(path.join(nodePtyDirectory, "lib"));
  writeFileSync(path.join(nodePtyDirectory, "lib", "index.js"), "module.exports = {};\n");
  const native = path.join(nodePtyDirectory, "prebuilds", `${process.platform}-${process.arch}`);
  mkdirSync(native, { recursive: true });
  writeFileSync(path.join(native, "pty.node"), "native");
  writeFileSync(path.join(native, "spawn-helper"), "#!/bin/sh\n", { mode: 0o755 });
  chmodSync(path.join(native, "spawn-helper"), 0o755);
  // Another platform's build is not copied.
  mkdirSync(path.join(nodePtyDirectory, "prebuilds", "other-platform"));
  const packages = [resolveNodePtyRuntimePackage({ directory: nodePtyDirectory })];
  return { bundleDirectory, nodePtyDirectory, packages };
}
